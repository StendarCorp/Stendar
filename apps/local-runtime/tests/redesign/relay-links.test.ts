import { ownerGrant } from '../../../../control/tests/support/owner-decision.js';
import { Buffer } from 'node:buffer';
import { Deferred, Effect, Fiber } from 'effect';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  MessagingChannelIdSchema,
  PairedPhoneDeviceTokenHashSchema,
  PairedPhoneKeySchema,
  PairedPhoneNameSchema,
  RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS,
  RelayCredentialHandleSchema,
  RelayUrlSchema,
  type PairedPhoneChannel,
  type RelaySettings,
} from '@stendar/control/authority/messaging';
import { PhoneStopIdSchema } from '@stendar/control/contracts/paired-phone';
import type { ActivePairedPhoneLink } from '@stendar/control/coordination/paired-phone';
import { humanId } from '@stendar/control/identity';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  encodePairingProof,
  encodePhoneMessage,
  PAIRED_PHONE_PROTOCOL_VERSION,
  pairedPhonePrologue,
  parsePairingLink,
  parseRuntimeMessage,
  type PairingProof,
  type RecentDecision,
  type RuntimeMessage,
} from '@stendar/paired-phone-protocol';
import {
  MAX_FRAME_BYTES,
  StaticKey,
  initiateHandshake,
  initiatePairingHandshake,
  offerCode,
  x25519PublicKey,
} from '@stendar/relay-channel';
import {
  RelayTokenSchema,
  createRelayToken,
  deriveMailboxId,
  hashRelayToken,
} from '@stendar/relay-protocol';
import type {
  RelaySocket,
  RelaySocketEvents,
  RelayTransport,
} from '../../src/adapters/relay-websocket.js';
import { matching } from '../../../../tests/matchers.js';
import {
  PHONE_INITIATIONS_PER_MINUTE,
  PHONE_REQUESTS_PER_MINUTE,
  RELAY_LINK_QUEUE_DEPTH,
  RELAY_RECONNECT_CAP_MILLISECONDS,
  RELAY_TEXT_MAXIMUM_LENGTH,
  makeRelayLinks,
  relayReconnectDelay,
  type PairedPhoneLinkPrograms,
  type RelayLinksDependencies,
} from '../../src/composition/relay-links.js';

const owner = humanId('human-1');
const relayUrl = RelayUrlSchema.parse('wss://relay.example.test/relay');
const enabled: RelaySettings = {
  state: 'enabled',
  endpoint: { kind: 'user-operated', url: relayUrl },
  admissionHandle: null,
  version: 1,
};
const disabled: RelaySettings = { state: 'disabled', version: 2 };

const phone: ActivePairedPhoneLink = {
  channelId: MessagingChannelIdSchema.parse(`mch_${'a'.repeat(32)}`),
  humanId: owner,
  phoneKey: PairedPhoneKeySchema.parse(`${'A'.repeat(42)}A`),
  deviceTokenHash: PairedPhoneDeviceTokenHashSchema.parse(`${'b'.repeat(42)}A`),
  relayCredentialHandle: RelayCredentialHandleSchema.parse(`rcr_${'c'.repeat(32)}`),
  push: null,
};

const storedPhone = (channelId = phone.channelId): PairedPhoneChannel => ({
  kind: 'paired-phone',
  channelId,
  humanId: owner,
  version: 1,
  createdAt: '2026-11-23T12:00:00.000Z',
  updatedAt: '2026-11-23T12:00:00.000Z',
  name: PairedPhoneNameSchema.parse('Ada phone'),
  lastContactAt: null,
  status: {
    state: 'active',
    settings: { kind: 'notify' },
    link: {
      phoneKey: phone.phoneKey,
      deviceTokenHash: phone.deviceTokenHash,
      relayCredentialHandle: phone.relayCredentialHandle,
    },
    passkey: null,
    push: null,
  },
});

const unused = () => Effect.die(new Error('not used by this test'));

const programsWith = (
  settings: { current: RelaySettings },
  overrides: Partial<PairedPhoneLinkPrograms> = {},
): PairedPhoneLinkPrograms => ({
  readRelaySettings: () => Effect.sync(() => settings.current),
  readRelayAdmission: () => Effect.succeed({ kind: 'none' }),
  listActiveLinks: () => Effect.succeed([phone]),
  readRuntimeToken: () => Effect.succeed('A'.repeat(43)),
  enableRelay: unused,
  disableRelay: () =>
    Effect.sync(() => {
      settings.current = disabled;
      return { kind: 'disabled', version: 2 } as const;
    }),
  recordPairingAudit: () => Effect.void,
  listOpenPhones: () => Effect.succeed([]),
  countOpenPhones: () => Effect.succeed(0),
  storePairedPhone: () => Effect.succeed({ kind: 'paired', channel: storedPhone() }),
  renamePhone: unused,
  revokePhone: () => Effect.succeed({ kind: 'changed', channel: storedPhone() }),
  recordContact: () => Effect.void,
  readActiveLink: () => Effect.succeed(phone),
  recoverAtStartup: unused,
  listWaitingProposals: unused,
  readDecisionMaterial: unused,
  listRecentDecisions: unused,
  readNotifications: unused,
  setNotifications: unused,
  dropRefusedPush: unused,
  beginPasskeyRegistration: unused,
  registerPasskey: unused,
  beginDecision: unused,
  decide: unused,
  stopFromPhone: unused,
  ...overrides,
});

interface FakeConnection {
  readonly url: string;
  readonly events: RelaySocketEvents;
  readonly texts: string[];
  readonly frames: Uint8Array[];
  closed: boolean;
  refuseSends: boolean;
}

const fakeTransport = () => {
  const connections: FakeConnection[] = [];
  const transport: RelayTransport = {
    connect: (url, events): RelaySocket => {
      const connection: FakeConnection = {
        url,
        events,
        texts: [],
        frames: [],
        closed: false,
        refuseSends: false,
      };
      connections.push(connection);
      return {
        sendText: (text) => {
          if (connection.closed) return false;
          connection.texts.push(text);
          return true;
        },
        sendBinary: (bytes) => {
          if (connection.closed || connection.refuseSends) return false;
          connection.frames.push(bytes);
          return true;
        },
        close: () => {
          if (connection.closed) return;
          connection.closed = true;
          queueMicrotask(() => {
            events.onClose(1_000);
          });
        },
      };
    },
  };
  return { transport, connections };
};

const relayCloses = (connection: FakeConnection | undefined, code = 1_006): void => {
  if (connection === undefined) throw new Error('no such connection');
  connection.closed = true;
  connection.events.onClose(code);
};

interface ManualWait {
  readonly milliseconds: number;
  readonly wake: () => void;
  interrupted: boolean;
}

const manualSleep = () => {
  const waits: ManualWait[] = [];
  const sleep = (milliseconds: number) =>
    Effect.callback<void>((resume) => {
      const wait: ManualWait = {
        milliseconds,
        wake: () => {
          resume(Effect.void);
        },
        interrupted: false,
      };
      waits.push(wait);
      return Effect.sync(() => {
        wait.interrupted = true;
      });
    });
  return { waits, sleep };
};

const linksWith = (
  options: {
    readonly settings?: RelaySettings;
    readonly random?: () => number;
    readonly programs?: Partial<PairedPhoneLinkPrograms>;
    readonly dependencies?: Partial<RelayLinksDependencies>;
    readonly staticKey?: StaticKey;
  } = {},
) => {
  const settings = { current: options.settings ?? enabled };
  const { transport, connections } = fakeTransport();
  const timers = manualSleep();
  const clock = { now: 0 };
  const warnings: string[] = [];
  const links = makeRelayLinks({
    programs: programsWith(settings, options.programs),
    transport,
    loadStaticKey: () =>
      Effect.promise(async () => (options.staticKey ?? (await StaticKey.generate())).privateKey),
    loadPushServerKey: unused,
    now: () => clock.now,
    monotonicNow: () => clock.now,
    sleep: timers.sleep,
    logWarning: (message) => {
      warnings.push(message);
    },
    random: options.random ?? (() => 0.5),
    ...options.dependencies,
  });
  const supervised = Effect.runFork(
    Effect.scoped(links.supervise.pipe(Effect.andThen(Effect.never))),
  );
  return { links, connections, timers, clock, warnings, settings, supervised };
};

const connectionAt = (connections: readonly FakeConnection[], index: number) =>
  vi.waitFor(() => {
    const connection = connections[index];
    if (connection === undefined) throw new Error(`no connection ${String(index)} yet`);
    return connection;
  });

const waitAt = (waits: readonly ManualWait[], index: number) =>
  vi.waitFor(() => {
    const wait = waits[index];
    if (wait === undefined) throw new Error(`no wait ${String(index)} yet`);
    return wait;
  });

const registered = (connection: FakeConnection, peer: 'online' | 'offline' = 'offline'): void => {
  connection.events.onText(JSON.stringify({ type: 'registered', peer }));
};

describe('relay reconnect backoff', () => {
  it('draws each delay from zero up to a doubling bound that stops at one minute', () => {
    expect(
      [0, 1, 2, 3, 5, 6, 10, 40].map((attempt) => relayReconnectDelay(attempt, () => 1)),
    ).toEqual([1_000, 2_000, 4_000, 8_000, 32_000, 60_000, 60_000, 60_000]);
    expect(relayReconnectDelay(4, () => 0)).toBe(0);
    expect(relayReconnectDelay(4, () => 0.5)).toBe(8_000);
    expect(relayReconnectDelay(9, () => 0.25)).toBe(RELAY_RECONNECT_CAP_MILLISECONDS / 4);
  });

  it('opens nothing while the relay is off', async () => {
    const { connections, supervised } = linksWith({ settings: disabled });

    await vi.waitFor(() => {
      expect(supervised.pollUnsafe()).toBeUndefined();
    });
    await Effect.runPromise(Fiber.interrupt(supervised));

    expect(connections).toEqual([]);
  });

  it('reconnects with a growing jittered delay, and starts over only after a link stayed registered for thirty seconds', async () => {
    const { connections, timers, clock, supervised } = linksWith();

    relayCloses(await connectionAt(connections, 0));
    (await waitAt(timers.waits, 0)).wake();
    relayCloses(await connectionAt(connections, 1));
    (await waitAt(timers.waits, 1)).wake();
    const briefly = await connectionAt(connections, 2);
    registered(briefly);
    clock.now = 10_000;
    relayCloses(briefly);
    (await waitAt(timers.waits, 2)).wake();
    const steady = await connectionAt(connections, 3);
    registered(steady);
    clock.now = 45_000;
    relayCloses(steady);
    await waitAt(timers.waits, 3);

    expect(timers.waits.map((wait) => wait.milliseconds)).toEqual([500, 1_000, 2_000, 500]);
    expect(new Set(connections.map((connection) => connection.url))).toEqual(
      new Set([`${relayUrl}?r=7`]),
    );
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('reconnects with backoff, and warns why without the stored token, when a link could not build its registration', async () => {
    const malformedToken = 'malformed-stored-token';
    const storedTokens = [malformedToken, 'A'.repeat(43)];
    const { connections, timers, warnings, supervised } = linksWith({
      programs: { readRuntimeToken: () => Effect.sync(() => storedTokens.shift() ?? '') },
    });

    await vi.waitFor(() => {
      expect(timers.waits.map((wait) => wait.milliseconds)).toEqual([500]);
    });
    expect(connections).toEqual([]);
    expect(warnings).toEqual([matching.stringContaining('ZodError')]);
    expect(warnings.join()).not.toContain(malformedToken);

    (await waitAt(timers.waits, 0)).wake();
    const recovered = await connectionAt(connections, 0);
    recovered.events.onOpen();
    await vi.waitFor(() => {
      expect(recovered.texts).toHaveLength(1);
    });
    await Effect.runPromise(Fiber.interrupt(supervised));
  });
});

describe('the mailbox a link connects for', () => {
  it('reads the stored token before it opens each connection, and carries the routing key of the mailbox it then registers', async () => {
    const steps: string[] = [];
    const fake = fakeTransport();
    const { timers, supervised } = linksWith({
      programs: {
        readRuntimeToken: () =>
          Effect.sync(() => {
            steps.push('token read');
            return 'A'.repeat(43);
          }),
      },
      dependencies: {
        transport: {
          connect: (url, events) => {
            steps.push(`connected to ${url}`);
            return fake.transport.connect(url, events);
          },
        },
      },
    });

    const first = await connectionAt(fake.connections, 0);
    first.events.onOpen();
    await vi.waitFor(() => {
      expect(first.texts).toHaveLength(1);
    });
    relayCloses(first);
    (await waitAt(timers.waits, 0)).wake();
    const again = await connectionAt(fake.connections, 1);
    again.events.onOpen();
    await vi.waitFor(() => {
      expect(again.texts).toHaveLength(1);
    });
    await Effect.runPromise(Fiber.interrupt(supervised));

    expect(steps).toEqual([
      'token read',
      `connected to ${relayUrl}?r=7`,
      'token read',
      `connected to ${relayUrl}?r=7`,
    ]);
    expect(again.texts).toEqual(first.texts);
  });

  it('opens no connection when the link is closed while its token is being read', async () => {
    const gate = Deferred.makeUnsafe<void>();
    let reading = false;
    const { links, connections, supervised } = linksWith({
      programs: {
        readRuntimeToken: () =>
          Effect.suspend(() => {
            reading = true;
            return Effect.as(Deferred.await(gate), 'A'.repeat(43));
          }),
      },
    });
    await vi.waitFor(() => {
      expect(reading).toBe(true);
    });

    await expect(Effect.runPromise(links.disable({ humanId: owner }))).resolves.toEqual({
      kind: 'disabled',
    });
    Deferred.doneUnsafe(gate, Effect.void);
    await Effect.runPromise(Fiber.interrupt(supervised));

    expect(connections).toEqual([]);
  });
});

describe('the daemon-owned relay links fiber', () => {
  it('leaves no pending reconnect and no open connection once it is interrupted', async () => {
    const { connections, timers, supervised } = linksWith();
    relayCloses(await connectionAt(connections, 0));
    const pending = await waitAt(timers.waits, 0);

    await Effect.runPromise(Fiber.interrupt(supervised));

    expect(pending.interrupted).toBe(true);
    expect(connections.every((connection) => connection.closed)).toBe(true);
    expect(connections).toHaveLength(1);
  });

  it('closes a connection that is up when it is interrupted', async () => {
    const { connections, timers, supervised } = linksWith();
    const connection = await connectionAt(connections, 0);
    registered(connection);

    await Effect.runPromise(Fiber.interrupt(supervised));

    expect(connection.closed).toBe(true);
    expect(timers.waits).toEqual([]);
  });

  it('opens no phone link after a disable that waited for a start reading the active phones', async () => {
    const gate = Deferred.makeUnsafe<void>();
    let listing = false;
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () =>
          Effect.suspend(() => {
            listing = true;
            return Effect.as(Deferred.await(gate), [phone]);
          }),
      },
    });
    await vi.waitFor(() => {
      expect(listing).toBe(true);
    });

    const disabling = Effect.runPromise(links.disable({ humanId: owner }));
    Deferred.doneUnsafe(gate, Effect.void);

    await expect(disabling).resolves.toEqual({ kind: 'disabled' });
    await vi.waitFor(() => {
      expect(connections.every((connection) => connection.closed)).toBe(true);
    });
    expect(supervised.pollUnsafe()).toBeUndefined();
    await Effect.runPromise(Fiber.interrupt(supervised));
  });
});

describe('what the relay sends a link', () => {
  it.each([
    [
      'a binary message larger than a relay channel frame',
      (connection: FakeConnection) => {
        connection.events.onBinary(new Uint8Array(MAX_FRAME_BYTES + 1));
      },
    ],
    [
      'a notice longer than four KiB',
      (connection: FakeConnection) => {
        connection.events.onText('x'.repeat(RELAY_TEXT_MAXIMUM_LENGTH + 1));
      },
    ],
    [
      'more messages than the link queues while it reads a frame',
      (connection: FakeConnection) => {
        connection.events.onOpen();
        registered(connection, 'online');
        for (let index = 0; index <= RELAY_LINK_QUEUE_DEPTH + 1; index += 1) {
          connection.events.onBinary(Uint8Array.of(1, 1, 0, 0));
        }
      },
    ],
  ])('closes the connection on %s', async (_name, send) => {
    const { connections, warnings, supervised } = linksWith();
    const connection = await connectionAt(connections, 0);

    send(connection);

    await vi.waitFor(() => {
      expect(connection.closed).toBe(true);
    });
    expect(warnings.some((warning) => warning.includes('connection closes'))).toBe(true);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('logs the code of a refusal and shows the last one in the relay status', async () => {
    const { links, connections, warnings, clock, supervised } = linksWith();
    const connection = await connectionAt(connections, 0);
    clock.now = Date.parse('2026-11-23T12:00:30.000Z');

    connection.events.onText(JSON.stringify({ type: 'error', code: 'ADMISSION_REFUSED' }));

    await vi.waitFor(async () => {
      await expect(Effect.runPromise(links.status({ humanId: owner }))).resolves.toMatchObject({
        relay: {
          state: 'enabled',
          admission: 'none',
          lastRefusal: { code: 'ADMISSION_REFUSED', at: '2026-11-23T12:00:30.000Z' },
        },
      });
    });
    expect(warnings).toContain('the relay refused a phone link with ADMISSION_REFUSED');
    relayCloses(connection, 4_003);
    await vi.waitFor(async () => {
      await expect(Effect.runPromise(links.status({ humanId: owner }))).resolves.toMatchObject({
        relay: { lastRefusal: { code: 'MAILBOX_NOT_OPEN' } },
      });
    });
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('does not connect, and says why, when the relay admission secret is missing from custody', async () => {
    const { connections, timers, warnings, supervised } = linksWith({
      programs: { readRelayAdmission: () => Effect.succeed({ kind: 'missing' }) },
    });

    await waitAt(timers.waits, 0);
    expect(connections).toEqual([]);
    expect(warnings).toContain(
      'the relay admission secret is missing from custody; run stendar relay enable',
    );
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('does not connect, and says why, when the stored relay admission secret is not a valid admission', async () => {
    const { connections, timers, warnings, supervised } = linksWith({
      programs: { readRelayAdmission: () => Effect.succeed({ kind: 'held', value: '' }) },
    });

    await waitAt(timers.waits, 0);
    expect(connections).toEqual([]);
    expect(warnings).toContain(
      'the relay admission secret in custody is not a valid admission; run stendar relay enable',
    );
    await Effect.runPromise(Fiber.interrupt(supervised));
  });
});

const pairToCode = async (
  links: ReturnType<typeof linksWith>['links'],
  connections: readonly FakeConnection[],
  grant = ownerGrant('human-1', 'relay.pairing.start'),
) => {
  const started = await Effect.runPromise(
    links.startPairing({
      grant,
      humanId: owner,
      name: PairedPhoneNameSchema.parse('Ada phone'),
    }),
  );
  if (started.kind !== 'started') throw new Error(`the pairing did not start: ${started.kind}`);
  const code = parsePairingLink(started.link);
  if (code.kind !== 'pairing-code') throw new Error('the link holds no pairing code');
  const connection = await vi.waitFor(() => {
    const last = connections.at(-1);
    if (last === undefined) throw new Error('no pairing connection yet');
    return last;
  });
  connection.events.onOpen();
  registered(connection, 'online');
  const awaiting = await initiatePairingHandshake({
    pairingSecret: code.code.pairingSecret,
    staticKey: await StaticKey.generate(),
    responderKey: x25519PublicKey(code.code.responderKey),
  });
  connection.events.onBinary(awaiting.frame);
  const response = await vi.waitFor(() => {
    const frame = connection.frames[0];
    if (frame === undefined) throw new Error('no handshake response yet');
    return frame;
  });
  const established = await awaiting.readResponse(response);
  if (established.kind !== 'established') throw new Error('the phone side did not establish');
  connection.events.onBinary(established.frame);
  const { pairingId } = started;
  const read = () => Effect.runPromise(links.readPairing({ humanId: owner, pairingId }));
  const shown = await vi.waitFor(async () => {
    const view = await read();
    if (view.kind !== 'awaiting_code') throw new Error(`the pairing is ${view.kind}`);
    return view;
  });
  const { session } = established;
  const received: unknown[] = [];
  let openedFrames = 1;
  let answersTaken = 0;
  const readNew = async (): Promise<void> => {
    for (let frame = connection.frames[openedFrames]; frame !== undefined; ) {
      openedFrames += 1;
      const opened = await session.open(frame);
      if (opened.kind !== 'opened')
        throw new Error('the daemon sent a frame the phone cannot open');
      const parsed = parseRuntimeMessage(new TextDecoder().decode(opened.plaintext));
      received.push(parsed.kind === 'message' ? parsed.message : parsed);
      frame = connection.frames[openedFrames];
    }
  };
  const sendProof = async (proof: PairingProof): Promise<void> => {
    const sealed = await session.seal(new TextEncoder().encode(encodePairingProof(proof)));
    if (sealed.kind !== 'sealed') throw new Error('the phone session closed');
    connection.events.onBinary(sealed.frame);
  };
  const enter = async (
    entered: string,
    options: { readonly beforeConfirming?: () => void | Promise<void> } = {},
  ): Promise<void> => {
    const offer = await offerCode({ code: entered, binding: session.binding });
    await sendProof({
      version: PAIRED_PHONE_PROTOCOL_VERSION,
      type: 'code-share',
      share: offer.share,
    });
    const answer = await vi.waitFor(async () => {
      await readNew();
      const next = received.filter(isCodeAnswer)[answersTaken];
      if (next !== undefined) return next;
      if (connection.closed) return null;
      throw new Error('no code answer yet');
    });
    if (answer === null) return;
    answersTaken += 1;
    const confirmation = await offer.confirm(answer.share);
    if (confirmation.kind !== 'confirmation') throw new Error('the daemon sent an invalid share');
    await options.beforeConfirming?.();
    await sendProof({
      version: PAIRED_PHONE_PROTOCOL_VERSION,
      type: 'code-confirmation',
      tag: confirmation.tag,
    });
  };
  const replies = async (): Promise<readonly unknown[]> => {
    await readNew();
    return received.filter((message) => !isCodeAnswer(message));
  };
  return { pairingId, connection, code: shown.code, read, enter, replies };
};

const isCodeAnswer = (
  message: unknown,
): message is Extract<RuntimeMessage, { readonly type: 'code-answer' }> =>
  typeof message === 'object' &&
  message !== null &&
  'type' in message &&
  message.type === 'code-answer' &&
  'share' in message &&
  message.share instanceof Uint8Array;

const wrongCode = (code: string, offset: number): string =>
  String((Number(code) + offset) % 1_000_000).padStart(6, '0');

const refusal = (attemptsLeft: number) => ({
  version: PAIRED_PHONE_PROTOCOL_VERSION,
  type: 'terminal-code-refused',
  attemptsLeft,
});

describe('entering the terminal code on the phone', () => {
  it('stores a phone only when one of the first three codes the phone sends is the code the terminal shows, and refuses every wrong code with the tries left', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.option(fc.integer({ min: 1, max: 999_999 }), { nil: undefined }), {
          minLength: 1,
          maxLength: 5,
        }),
        async (entries) => {
          let stored = 0;
          const { links, connections, supervised } = linksWith({
            programs: {
              listActiveLinks: () => Effect.succeed([]),
              storePairedPhone: () =>
                Effect.sync(() => {
                  stored += 1;
                  return { kind: 'too_many_phones' } as const;
                }),
            },
          });
          try {
            const pairing = await pairToCode(links, connections);
            for (const offset of entries) {
              const before = await pairing.read();
              if (before.kind !== 'awaiting_code') break;
              const repliesBefore = (await pairing.replies()).length;
              await pairing.enter(
                offset === undefined ? pairing.code : wrongCode(pairing.code, offset),
              );
              await vi.waitFor(async () => {
                const after = await pairing.read();
                const answered = (await pairing.replies()).length > repliesBefore;
                expect(after.kind !== 'awaiting_code' || answered).toBe(true);
              });
            }
            const right = entries.indexOf(undefined);
            const wrongBeforeRight = right === -1 ? entries.length : right;
            const refused = Math.min(wrongBeforeRight, 3);
            const end = await pairing.read();

            expect(await pairing.replies()).toEqual(
              [2, 1, 0].slice(0, refused).map((attemptsLeft) => refusal(attemptsLeft)),
            );
            if (right !== -1 && right < 3) {
              expect(stored).toBe(1);
              expect(end).toMatchObject({ kind: 'ended', reason: 'too_many_phones' });
            } else {
              expect(stored).toBe(0);
              expect(end).toMatchObject(
                refused === 3
                  ? { kind: 'ended', reason: 'wrong_code' }
                  : { kind: 'awaiting_code', attemptsLeft: 3 - refused },
              );
            }
          } finally {
            await Effect.runPromise(Fiber.interrupt(supervised));
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it('audits a pairing that three wrong codes ended, once, and closes the pairing mailbox', async () => {
    const audits: string[] = [];
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        recordPairingAudit: ({ event }) =>
          Effect.sync(() => {
            audits.push(event);
          }),
      },
    });
    const pairing = await pairToCode(links, connections);
    audits.length = 0;

    for (const attemptsLeft of [2, 1, 0]) {
      await pairing.enter(wrongCode(pairing.code, 7));
      await vi.waitFor(() => {
        expect(pairing.connection.frames).toHaveLength(7 - 2 * attemptsLeft);
      });
    }

    await vi.waitFor(async () => {
      await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended', reason: 'wrong_code' });
    });
    expect(audits).toEqual(['wrong_code']);
    expect(pairing.connection.closed).toBe(true);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('shows the terminal the tries it showed before while the phone proves a code, so a right code never reads as a wrong one', async () => {
    const { links, connections, supervised } = linksWith({
      programs: { listActiveLinks: () => Effect.succeed([]) },
    });
    const pairing = await pairToCode(links, connections);
    const whileProving: unknown[] = [];

    await pairing.enter(pairing.code, {
      beforeConfirming: async () => {
        whileProving.push(await pairing.read());
      },
    });

    expect(whileProving).toEqual([
      matching.objectContaining({ kind: 'awaiting_code', attemptsLeft: 3 }),
    ]);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('stores the phone with the very decision the pairing started with, so the store rechecks the authority the pairing was admitted on', async () => {
    const decision = ownerGrant('human-1', 'relay.pairing.start');
    const stores: unknown[] = [];
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        storePairedPhone: (input) =>
          Effect.sync(() => {
            stores.push(input.grant);
            return { kind: 'paired', channel: storedPhone() } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections, decision);

    await pairing.enter(pairing.code);

    await vi.waitFor(() => {
      expect(stores).toHaveLength(1);
    });
    expect(stores[0]).toBe(decision);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('stores the phone for the right code when the terminal kept reading the pairing, however long ago the pairing started', async () => {
    let stored = 0;
    const { links, connections, clock, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        storePairedPhone: () =>
          Effect.sync(() => {
            stored += 1;
            return { kind: 'paired', channel: storedPhone() } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections);

    for (let read = 0; read < 3; read += 1) {
      clock.now += RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS - 1;
      await pairing.read();
    }
    clock.now += RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS - 1;
    await pairing.enter(pairing.code);

    await vi.waitFor(() => {
      expect(stored).toBe(1);
    });
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('ends the pairing as cancelled, audits it and stores no phone when the right code arrives after the terminal stopped reading the pairing', async () => {
    const audits: string[] = [];
    let stored = 0;
    const { links, connections, clock, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        recordPairingAudit: ({ event }) =>
          Effect.sync(() => {
            audits.push(event);
          }),
        storePairedPhone: () =>
          Effect.sync(() => {
            stored += 1;
            return { kind: 'paired', channel: storedPhone() } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections);
    audits.length = 0;

    clock.now += RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS + 1;
    await pairing.enter(pairing.code);

    await vi.waitFor(() => {
      expect(pairing.connection.closed).toBe(true);
    });
    await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended', reason: 'cancelled' });
    expect({ audits, stored }).toEqual({ audits: ['cancelled'], stored: 0 });
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('keeps a pairing cancelled and revokes the phone when the terminal cancels while Stendar stores the phone', async () => {
    const storing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const revoked: string[] = [];
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        storePairedPhone: () =>
          Effect.promise(async () => {
            storing.resolve();
            await release.promise;
            return { kind: 'paired', channel: storedPhone() } as const;
          }),
        revokePhone: ({ channelId }) =>
          Effect.sync(() => {
            revoked.push(channelId);
            return { kind: 'changed', channel: storedPhone(channelId) } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections);

    await pairing.enter(pairing.code);
    await storing.promise;
    const cancelled = await Effect.runPromise(
      links.cancelPairing({ humanId: owner, pairingId: pairing.pairingId }),
    );
    release.resolve();

    await vi.waitFor(() => {
      expect(revoked).toEqual([storedPhone().channelId]);
    });
    expect(cancelled).toEqual({ kind: 'cancelled' });
    await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended', reason: 'cancelled' });
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('ends the pairing and stores nothing when the phone sends a frame that is not a code entry', async () => {
    let stored = 0;
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        storePairedPhone: () =>
          Effect.sync(() => {
            stored += 1;
            return { kind: 'paired', channel: storedPhone() } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections);

    pairing.connection.events.onBinary(new Uint8Array(64).fill(9));

    await vi.waitFor(async () => {
      await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended', reason: 'failed' });
    });
    expect(stored).toBe(0);
    expect(pairing.connection.closed).toBe(true);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('revokes the stored phone and ends the pairing when the mailbox assignment cannot be sent', async () => {
    const revoked: string[] = [];
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        revokePhone: ({ channelId }) =>
          Effect.sync(() => {
            revoked.push(channelId);
            return { kind: 'changed', channel: storedPhone(channelId) } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections);

    await pairing.enter(pairing.code, {
      beforeConfirming: () => {
        pairing.connection.refuseSends = true;
      },
    });

    await vi.waitFor(async () => {
      await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended', reason: 'failed' });
    });
    expect(revoked).toEqual([phone.channelId]);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('shows the pairing as finishing until the revoke of a stored phone settles, then ends it as phone_kept when the revoke failed', async () => {
    const revoking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let revokes = 0;
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        revokePhone: () =>
          Effect.promise(async () => {
            revokes += 1;
            revoking.resolve();
            await release.promise;
          }).pipe(
            Effect.andThen(Effect.fail(new StorageTransactionError({ kind: 'operation-failed' }))),
          ),
      },
    });
    const pairing = await pairToCode(links, connections);

    await pairing.enter(pairing.code, {
      beforeConfirming: () => {
        pairing.connection.refuseSends = true;
      },
    });
    await revoking.promise;
    const whileRevoking = await pairing.read();
    release.resolve();

    expect(whileRevoking).toMatchObject({ kind: 'finishing' });
    await vi.waitFor(async () => {
      await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended', reason: 'phone_kept' });
    });
    expect(revokes).toBe(1);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('keeps a pairing whose phone Stendar is storing readable while later pairings replace it, and ends it once the store settles', async () => {
    const storing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        storePairedPhone: () =>
          Effect.promise(async () => {
            storing.resolve();
            await release.promise;
            return { kind: 'paired', channel: storedPhone() } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections);

    await pairing.enter(pairing.code);
    await storing.promise;
    for (let started = 0; started < 17; started += 1) {
      const next = await Effect.runPromise(
        links.startPairing({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: owner,
          name: PairedPhoneNameSchema.parse('Ada phone'),
        }),
      );
      expect(next.kind).toBe('started');
    }
    const whileStoring = await pairing.read();
    release.resolve();

    expect(whileStoring).toMatchObject({ kind: 'finishing' });
    await vi.waitFor(async () => {
      await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended' });
    });
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('shows the pairing as finishing while the phone is stored, even after the phone left the relay', async () => {
    const storing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const revoked: string[] = [];
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        storePairedPhone: () =>
          Effect.promise(async () => {
            storing.resolve();
            await release.promise;
            return { kind: 'paired', channel: storedPhone() } as const;
          }),
        revokePhone: ({ channelId }) =>
          Effect.sync(() => {
            revoked.push(channelId);
            return { kind: 'changed', channel: storedPhone(channelId) } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections);

    await pairing.enter(pairing.code);
    await storing.promise;
    pairing.connection.events.onClose(1000);
    const whileStoring = await pairing.read();
    release.resolve();

    expect(whileStoring).toMatchObject({ kind: 'finishing' });
    await vi.waitFor(async () => {
      await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended', reason: 'failed' });
    });
    expect(revoked).toEqual([storedPhone().channelId]);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('measures how long the terminal stopped reading on the monotonic clock, so a wall clock set back does not keep the pairing taking codes', async () => {
    const elapsed = { now: 0 };
    let stored = 0;
    const { links, connections, clock, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        storePairedPhone: () =>
          Effect.sync(() => {
            stored += 1;
            return { kind: 'paired', channel: storedPhone() } as const;
          }),
      },
      dependencies: { monotonicNow: () => elapsed.now },
    });
    const pairing = await pairToCode(links, connections);

    clock.now -= 60_000;
    elapsed.now += RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS + 1;
    await pairing.enter(pairing.code);

    await vi.waitFor(() => {
      expect(pairing.connection.closed).toBe(true);
    });
    expect(stored).toBe(0);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('revokes the stored phone when Stendar stops after the phone is stored', async () => {
    const revoked: string[] = [];
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        revokePhone: ({ channelId }) =>
          Effect.sync(() => {
            revoked.push(channelId);
            return { kind: 'changed', channel: storedPhone(channelId) } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections);
    await pairing.enter(pairing.code);
    await vi.waitFor(() => {
      expect(pairing.connection.frames).toHaveLength(3);
    });

    await Effect.runPromise(Fiber.interrupt(supervised));

    await vi.waitFor(() => {
      expect(revoked).toEqual([phone.channelId]);
    });
  });

  it('revokes the stored phone and ends the pairing when the phone never opens its permanent mailbox', async () => {
    const revoked: string[] = [];
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        revokePhone: ({ channelId }) =>
          Effect.sync(() => {
            revoked.push(channelId);
            return { kind: 'changed', channel: storedPhone(channelId) } as const;
          }),
      },
      dependencies: { confirmHandshakeMilliseconds: 50 },
    });
    const pairing = await pairToCode(links, connections);

    await pairing.enter(pairing.code);

    await vi.waitFor(async () => {
      await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended', reason: 'failed' });
    });
    expect(pairing.connection.frames).toHaveLength(3);
    expect(revoked).toEqual([phone.channelId]);
    expect(connections.every((connection) => connection.closed)).toBe(true);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('revokes the stored phone and ends the pairing when the storage fails after the phone is stored', async () => {
    const revoked: string[] = [];
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        readActiveLink: () =>
          Effect.fail(new StorageTransactionError({ kind: 'operation-failed' })),
        revokePhone: ({ channelId }) =>
          Effect.sync(() => {
            revoked.push(channelId);
            return { kind: 'changed', channel: storedPhone(channelId) } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections);

    await pairing.enter(pairing.code);

    await vi.waitFor(async () => {
      await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended', reason: 'failed' });
    });
    expect(revoked).toEqual([phone.channelId]);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('ends a pairing whose phone left the pairing mailbox before it sent the code, and stores nothing', async () => {
    let stored = 0;
    const { links, connections, supervised } = linksWith({
      programs: {
        listActiveLinks: () => Effect.succeed([]),
        storePairedPhone: () =>
          Effect.sync(() => {
            stored += 1;
            return { kind: 'paired', channel: storedPhone() } as const;
          }),
      },
    });
    const pairing = await pairToCode(links, connections);

    pairing.connection.events.onText(JSON.stringify({ type: 'peer', peer: 'offline' }));

    await vi.waitFor(async () => {
      await expect(pairing.read()).resolves.toMatchObject({ kind: 'ended' });
    });
    await pairing.enter(pairing.code);
    expect(stored).toBe(0);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });
});

describe('a paired phone session', () => {
  const establish = async (options: {
    readonly contacts: string[];
    readonly recentDecisions?: readonly RecentDecision[];
    readonly proposal?: Partial<
      Pick<
        PairedPhoneLinkPrograms,
        'readDecisionMaterial' | 'beginDecision' | 'decide' | 'stopFromPhone'
      >
    >;
  }) => {
    const daemonKey = await StaticKey.generate();
    const phoneKey = await StaticKey.generate();
    const runtimeToken = RelayTokenSchema.parse(createRelayToken());
    const active: ActivePairedPhoneLink = {
      ...phone,
      phoneKey: PairedPhoneKeySchema.parse(Buffer.from(phoneKey.publicKey).toString('base64url')),
    };
    const harness = linksWith({
      staticKey: daemonKey,
      programs: {
        listActiveLinks: () => Effect.succeed([active]),
        readRuntimeToken: () => Effect.succeed(runtimeToken),
        listRecentDecisions: () =>
          Effect.succeed({ kind: 'read', value: [...(options.recentDecisions ?? [])] }),
        ...options.proposal,
        recordContact: ({ contactedAt }) =>
          Effect.sync(() => {
            options.contacts.push(contactedAt);
          }),
      },
    });
    const connection = await connectionAt(harness.connections, 0);
    connection.events.onOpen();
    await vi.waitFor(() => {
      expect(connection.texts).toHaveLength(1);
    });
    registered(connection, 'online');
    const mailboxId = await deriveMailboxId({
      runtimeTokenHash: await hashRelayToken(runtimeToken),
      deviceTokenHash: active.deviceTokenHash,
    });
    const awaiting = await initiateHandshake({
      prologue: pairedPhonePrologue(mailboxId),
      staticKey: phoneKey,
      responderKey: daemonKey.publicKey,
    });
    connection.events.onBinary(awaiting.frame);
    const response = await vi.waitFor(() => {
      const frame = connection.frames[0];
      if (frame === undefined) throw new Error('no handshake response yet');
      return frame;
    });
    const established = await awaiting.readResponse(response);
    if (established.kind !== 'established') throw new Error('the pinned handshake failed');
    connection.events.onBinary(established.frame);
    const send = async (message: Parameters<typeof encodePhoneMessage>[0]) => {
      const sealed = await established.session.seal(
        new TextEncoder().encode(encodePhoneMessage(message)),
      );
      if (sealed.kind !== 'sealed') throw new Error('the phone session closed');
      connection.events.onBinary(sealed.frame);
    };
    const request = (requestId: string) =>
      send({ version: 1, type: 'list-recent-decisions', requestId });
    const initiate = async () => {
      const next = await initiateHandshake({
        prologue: pairedPhonePrologue(mailboxId),
        staticKey: phoneKey,
        responderKey: daemonKey.publicKey,
      });
      connection.events.onBinary(next.frame);
    };
    const answerAt = async (index: number) => {
      const frame = await vi.waitFor(() => {
        const sent = connection.frames[index];
        if (sent === undefined) throw new Error('no answer yet');
        return sent;
      });
      const opened = await established.session.open(frame);
      if (opened.kind !== 'opened') throw new Error('the answer did not open');
      return parseRuntimeMessage(new TextDecoder().decode(opened.plaintext));
    };
    return { ...harness, connection, send, request, initiate, answerAt };
  };

  it('writes the last contact of a phone at most once a minute', async () => {
    const contacts: string[] = [];
    const { connection, request, clock, supervised } = await establish({ contacts });
    await vi.waitFor(() => {
      expect(contacts).toHaveLength(1);
    });

    clock.now = 30_000;
    await request('r1');
    await vi.waitFor(() => {
      expect(connection.frames).toHaveLength(2);
    });
    clock.now = 61_000;
    await request('r2');
    await vi.waitFor(() => {
      expect(connection.frames).toHaveLength(3);
    });

    expect(contacts).toEqual([new Date(0).toISOString(), new Date(61_000).toISOString()]);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('answers at most six handshakes in a minute on one phone mailbox, and ignores the others', async () => {
    const { connection, initiate, clock, supervised } = await establish({ contacts: [] });

    for (let index = 1; index < PHONE_INITIATIONS_PER_MINUTE; index += 1) {
      await initiate();
      await vi.waitFor(() => {
        expect(connection.frames).toHaveLength(index + 1);
      });
    }
    await initiate();
    clock.now = 60_000;
    await initiate();

    await vi.waitFor(() => {
      expect(connection.frames).toHaveLength(PHONE_INITIATIONS_PER_MINUTE + 1);
    });
    expect(connection.closed).toBe(false);
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('answers unavailable, and says which answer, when an answer does not fit the protocol', async () => {
    const unfit: RecentDecision = {
      actionId: `act_${'0'.repeat(32)}`,
      outcome: 'approved_once',
      decidedAt: 'yesterday',
      title: null,
    };
    const { request, answerAt, warnings, supervised } = await establish({
      contacts: [],
      recentDecisions: [unfit],
    });

    await request('r1');

    await expect(answerAt(1)).resolves.toEqual({
      kind: 'message',
      message: { version: 1, type: 'error', requestId: 'r1', code: 'unavailable' },
    });
    expect(warnings).toContain('a paired phone answer did not fit the protocol (recent-decisions)');
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it('tells the phone that an emergency stop holds the proposal, when it asks to decide, when it decides and when it opens the proposal', async () => {
    const stopped = () => Effect.succeed({ kind: 'emergency_stop' } as const);
    const { send, answerAt, supervised } = await establish({
      contacts: [],
      proposal: {
        beginDecision: stopped,
        decide: stopped,
        readDecisionMaterial: () => Effect.succeed({ kind: 'emergency-stop' }),
      },
    });

    await send({
      version: 1,
      type: 'begin-decision',
      requestId: 'r1',
      actionId: `act_${'0'.repeat(32)}`,
      outcome: 'approve',
    });
    await send({
      version: 1,
      type: 'decide',
      requestId: 'r2',
      challengeId: `ppc_${'0'.repeat(32)}`,
    });
    await send({
      version: 1,
      type: 'read-decision-material',
      requestId: 'r3',
      actionId: `act_${'0'.repeat(32)}`,
    });

    for (const [index, requestId] of ['r1', 'r2', 'r3'].entries()) {
      expect(await answerAt(index + 1)).toEqual({
        kind: 'message',
        message: { version: 1, type: 'error', requestId, code: 'emergency-stop' },
      });
    }
    await Effect.runPromise(Fiber.interrupt(supervised));
  });

  it.each([
    { coversUnlistedActions: false, cancelled: 2 },
    { coversUnlistedActions: true, cancelled: null },
  ])(
    'tells the phone $cancelled as the number of cancelled actions when work left over is $coversUnlistedActions',
    async ({ coversUnlistedActions, cancelled }) => {
      const { send, answerAt, supervised } = await establish({
        contacts: [],
        proposal: {
          stopFromPhone: () =>
            Effect.succeed({
              kind: 'stopped',
              cancelledActionIds: [`act_${'0'.repeat(32)}`, `act_${'1'.repeat(32)}`],
              coversUnlistedActions,
            }),
        },
      });

      await send({
        version: 1,
        type: 'emergency-stop',
        requestId: 'r1',
        stopId: PhoneStopIdSchema.parse('A'.repeat(43)),
      });

      expect(await answerAt(1)).toEqual({
        kind: 'message',
        message: { version: 1, type: 'stopped', requestId: 'r1', cancelled },
      });
      await Effect.runPromise(Fiber.interrupt(supervised));
    },
  );

  it.each([
    { name: 'did not record it', stopped: { kind: 'nothing_recorded' }, code: 'nothing-recorded' },
    { name: 'has the relay off', stopped: { kind: 'relay_disabled' }, code: 'nothing-recorded' },
    { name: 'no longer knows the phone', stopped: { kind: 'not_found' }, code: 'not-found' },
    { name: 'took it before a resume', stopped: { kind: 'stale' }, code: 'stale' },
    {
      name: 'cannot say whether it recorded it',
      stopped: new StorageTransactionError({ kind: 'operation-failed', stored: 'unknown' }),
      code: 'unavailable',
    },
  ] as const)(
    'answers a stop with the code $code when Stendar $name',
    async ({ stopped, code }) => {
      const { send, answerAt, supervised } = await establish({
        contacts: [],
        proposal: {
          stopFromPhone: () =>
            stopped instanceof StorageTransactionError
              ? Effect.fail(stopped)
              : Effect.succeed(stopped),
        },
      });

      await send({
        version: 1,
        type: 'emergency-stop',
        requestId: 'r1',
        stopId: PhoneStopIdSchema.parse('A'.repeat(43)),
      });

      expect(await answerAt(1)).toEqual({
        kind: 'message',
        message: { version: 1, type: 'error', requestId: 'r1', code },
      });
      await Effect.runPromise(Fiber.interrupt(supervised));
    },
  );

  it('closes the connection of a session that sends more requests in a minute than it may', async () => {
    const { connection, request, warnings, supervised } = await establish({ contacts: [] });

    for (let index = 0; index < PHONE_REQUESTS_PER_MINUTE; index += 1) {
      await request(`r${String(index)}`);
      await vi.waitFor(() => {
        expect(connection.frames).toHaveLength(index + 2);
      });
    }
    expect(connection.closed).toBe(false);
    await request('one-too-many');

    await vi.waitFor(() => {
      expect(connection.closed).toBe(true);
    });
    expect(connection.frames).toHaveLength(PHONE_REQUESTS_PER_MINUTE + 1);
    expect(warnings).toContain(
      'a paired phone sent more requests than a session allows; the relay phone connection closes',
    );
    await Effect.runPromise(Fiber.interrupt(supervised));
  });
});
