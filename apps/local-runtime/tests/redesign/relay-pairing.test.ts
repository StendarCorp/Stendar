import { createECDH, randomBytes } from 'node:crypto';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import type { ProviderHttpRequest } from '@stendar/control/resources';
import { Effect, type Clock } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ExchangeQuoteSchema } from '@stendar/feature-exchange';
import {
  PHONE_STOP_ID_BYTES,
  PAIRING_LINK_MAXIMUM_LENGTH,
  PhoneStopIdSchema,
  RELAY_URL_MAXIMUM_LENGTH,
  parsePairingLink,
} from '@stendar/paired-phone-protocol';
import {
  StaticKey,
  createPairingResponder,
  initiatePairingHandshake,
  offerCode,
  type ChannelBinding,
} from '@stendar/relay-channel';
import { RELAY_REFUSAL_CLOSE_CODES } from '@stendar/relay-protocol';
import { pairLatePhone } from '../fixtures/redesign/late-phone.js';
import type { ExchangeLifecycleInput } from '../../src/exchange-lifecycle/assembly.js';
import { testExecutionBinding } from './exchange-lifecycle-binding.js';
import {
  M3_AGENT_SCOPES,
  issueAgent,
  planAndPropose,
  venueBindingId,
  type Human,
} from './exchange-lifecycle-flow.js';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  decideControlChange,
  invokeOperation,
  loginHuman,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type CompositionLayout,
  type DaemonEndpoints,
  type InProcessDaemon,
} from './composition-harness.js';
import { newPhoneAuthenticator } from './passkey-phone.js';
import {
  connectPairedPhone,
  joinOpenPairingMailbox,
  tryPairingMailbox,
  pairPhone,
  pairingCodeOf,
  recordTcpConnections,
  relayWait,
  startTestRelay,
  stopRelayHarness,
  type PairingPhone,
  type TestRelay,
} from './paired-phone-harness.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(async () => {
  await cleanupCompositionHarness();
  await stopRelayHarness();
});

const notOpen = RELAY_REFUSAL_CLOSE_CODES.MAILBOX_NOT_OPEN;

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

const randomField = (length: number): string => base64url(randomBytes(length));

const forgedLinkSession = async (): Promise<{ readonly phone: ChannelBinding }> => {
  const middlemanKey = await StaticKey.generate();
  const pairingSecret = randomBytes(32);
  const responder = createPairingResponder({ pairingSecret, staticKey: middlemanKey });
  const started = await initiatePairingHandshake({
    pairingSecret,
    responderKey: middlemanKey.publicKey,
    staticKey: await StaticKey.generate(),
  });
  const responded = await responder.readInitiation(started.frame);
  if (responded.kind !== 'awaiting-completion') throw new Error(responded.reason);
  const phoneSide = await started.readResponse(responded.frame);
  if (phoneSide.kind !== 'established') throw new Error(phoneSide.reason);
  return { phone: phoneSide.session.binding };
};

const newStopId = () =>
  PhoneStopIdSchema.parse(randomBytes(PHONE_STOP_ID_BYTES).toString('base64url'));

const verificationVenue: ExchangeLifecycleInput = {
  lineagePosture: 'verification_fixture',
  executionBindings: [
    {
      effectType: 'exchange',
      bindingId: venueBindingId,
      executionPosture: 'verification_fixture',
      configurationDigest: null,
      acquire: () =>
        Effect.succeed({
          binding: {
            ...testExecutionBinding({
              bindingId: venueBindingId,
              executionPosture: 'verification_fixture',
            }),
            quote: (_access, request) =>
              Effect.sync(() => ({
                kind: 'quote' as const,
                quote: ExchangeQuoteSchema.parse({
                  instrumentId: request.instrumentId,
                  bid: '1.01',
                  ask: '1.03',
                  observedAt: new Date().toISOString(),
                  sourceSequence: 7,
                }),
              })),
          },
          close: () => Effect.void,
        }),
    },
  ],
};

const controlledTime = () => {
  const startWall = Date.now();
  const startMonotonic = Math.round(performance.now());
  let elapsed = 0;
  const clock = Effect.runSync(Effect.scoped(TestClock.make()));
  return {
    controlledTime: {
      readings: {
        wallClockNow: () => startWall + elapsed,
        monotonicNow: () => startMonotonic + elapsed,
      },
      clock: clock satisfies Clock.Clock,
    },
    advance: async (milliseconds: number) => {
      elapsed += milliseconds;
      await Effect.runPromise(clock.adjust(milliseconds));
    },
  };
};

let requestCounter = 0;

const invoke = async (
  daemon: DaemonEndpoints,
  human: Human,
  operationId: string,
  input: unknown = {},
): Promise<Readonly<Record<string, unknown>>> => {
  requestCounter += 1;
  const result = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    operationId,
    input,
    `relay-${String(requestCounter)}`,
  );
  const output = recordOf(recordOf(result)?.output);
  if (output === undefined) throw new Error(`${operationId} answered ${JSON.stringify(result)}`);
  return output;
};

const enableRelay = (daemon: DaemonEndpoints, human: Human, relay: TestRelay) =>
  invoke(daemon, human, 'relay.enable', { relay: { kind: 'user-operated', url: relay.url } });

const startPairing = async (daemon: DaemonEndpoints, human: Human, name = 'Ada phone') => {
  const started = await invoke(daemon, human, 'relay.pairing.start', { name });
  expect(started).toMatchObject({ kind: 'started' });
  return { pairingId: textField(started, 'pairingId'), link: textField(started, 'link') };
};

const readPairing = (daemon: DaemonEndpoints, human: Human, pairingId: string) =>
  invoke(daemon, human, 'relay.pairing.read', { pairingId });

const awaitPairingState = async (
  daemon: DaemonEndpoints,
  human: Human,
  pairingId: string,
  kind: string,
) => {
  let read: Readonly<Record<string, unknown>> = {};
  await vi.waitFor(async () => {
    read = await readPairing(daemon, human, pairingId);
    expect(read.kind).toBe(kind);
  }, relayWait);
  return read;
};

const pairedPhoneChannels = async (daemon: DaemonEndpoints, human: Human) => {
  const read = await invoke(daemon, human, 'messaging.channels.read');
  const channels: readonly unknown[] = Array.isArray(read.channels) ? read.channels : [];
  return channels.filter((channel) => recordOf(channel)?.channelKind === 'paired-phone');
};

const pairedOrFail = (phone: Awaited<ReturnType<typeof pairPhone>>): PairingPhone => {
  if ('kind' in phone) throw new Error('the pairing handshake failed');
  return phone;
};

const completePairing = async (
  daemon: DaemonEndpoints,
  human: Human,
  relay: TestRelay,
  name = 'Ada phone',
) => {
  const { pairingId, link } = await startPairing(daemon, human, name);
  const phone = pairedOrFail(await pairPhone(link));
  const awaiting = await awaitPairingState(daemon, human, pairingId, 'awaiting_code');
  await phone.enterCode(textField(awaiting, 'code'));
  const assignment = await phone.nextMessage();
  if (!('type' in assignment) || assignment.type !== 'mailbox-assignment') {
    throw new Error(`expected the mailbox assignment, got ${JSON.stringify(assignment)}`);
  }
  const connectOnce = () =>
    connectPairedPhone({
      relayUrl: relay.url,
      staticKey: phone.staticKey,
      responderKey: phone.code.responderKey,
      deviceToken: assignment.deviceToken,
      runtimeTokenHash: assignment.runtimeTokenHash,
    });
  const connect = () =>
    vi.waitFor(async () => {
      const connected = await connectOnce();
      if ('kind' in connected) throw new Error('the relay refused the paired phone');
      return connected;
    }, relayWait);
  const first = await connect();
  const confirmed = await awaitPairingState(daemon, human, pairingId, 'paired');
  first.socket.close();
  return {
    pairingId,
    link,
    phone,
    assignment,
    channelId: textField(confirmed, 'channelId'),
    connect,
    connectOnce,
  };
};

const startDaemon = (
  layout: CompositionLayout = temporaryLayout(),
  options: Partial<Parameters<typeof startInProcessDaemon>[0]> = {},
): Promise<InProcessDaemon> => startInProcessDaemon({ layout, ...options });

describe('the relay connection', () => {
  it('opens no connection before relay enable, and connects only to the configured relay after', async () => {
    const relay = await startTestRelay();
    const recorder = recordTcpConnections();
    try {
      const daemon = await startDaemon();
      const human = await authenticateHuman(daemon);

      await expect(invoke(daemon, human, 'relay.status.read')).resolves.toEqual({
        kind: 'status',
        relay: { state: 'disabled' },
        phones: [],
      });
      await expect(
        invoke(daemon, human, 'relay.pairing.start', { name: 'Ada phone' }),
      ).resolves.toEqual({ kind: 'relay_disabled' });
      expect(recorder.connections()).toEqual([]);

      await expect(enableRelay(daemon, human, relay)).resolves.toEqual({
        kind: 'enabled',
        relay: { kind: 'user-operated', url: relay.url },
      });
      await expect(invoke(daemon, human, 'relay.status.read')).resolves.toMatchObject({
        relay: { state: 'enabled', connection: 'idle', admission: 'none', lastRefusal: null },
      });
      await startPairing(daemon, human);
      await vi.waitFor(async () => {
        await expect(invoke(daemon, human, 'relay.status.read')).resolves.toMatchObject({
          relay: { state: 'enabled', connection: 'connected' },
        });
      }, relayWait);

      expect(recorder.connections().length).toBeGreaterThan(0);
      expect(
        recorder
          .connections()
          .filter(({ address, port }) => address !== '127.0.0.1' || port !== relay.port),
      ).toEqual([]);

      await expect(invoke(daemon, human, 'relay.disable')).resolves.toEqual({ kind: 'disabled' });
      await expect(invoke(daemon, human, 'relay.status.read')).resolves.toMatchObject({
        relay: { state: 'disabled' },
      });
    } finally {
      recorder.stop();
    }
  }, 120_000);

  it('refuses a relay address that is not wss: outside loopback', async () => {
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);

    const refused = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'relay.enable',
      { relay: { kind: 'user-operated', url: 'ws://relay.example.test/relay' } },
      'relay-plain',
    );

    expect(refused).toMatchObject({ kind: 'invocation-rejected', code: 'INPUT_INVALID' });
  }, 120_000);

  it('refuses a relay address that the pairing link would carry as secret-looking text, and stays off', async () => {
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);

    await expect(
      invoke(daemon, human, 'relay.enable', {
        relay: {
          kind: 'user-operated',
          url: 'wss://relay.example.test/0123456789abcdef0123/relay',
        },
      }),
    ).resolves.toEqual({ kind: 'relay_url_invalid' });
    await expect(invoke(daemon, human, 'relay.status.read')).resolves.toMatchObject({
      relay: { state: 'disabled' },
    });
  }, 120_000);

  it('turns the Stendar-operated relay on at wss://relay.stendar.com/relay and connects only there', async () => {
    const urls: string[] = [];
    const daemon = await startDaemon(temporaryLayout(), {
      relayTransport: {
        connect: (url) => {
          urls.push(url);
          return { sendText: () => false, sendBinary: () => false, close: () => {} };
        },
      },
    });
    const human = await authenticateHuman(daemon);

    await expect(
      invoke(daemon, human, 'relay.enable', { relay: { kind: 'stendar-operated' } }),
    ).resolves.toEqual({
      kind: 'enabled',
      relay: { kind: 'stendar-operated', url: 'wss://relay.stendar.com/relay' },
    });
    await startPairing(daemon, human);

    await vi.waitFor(() => {
      expect(urls).toEqual(['wss://relay.stendar.com/relay']);
    }, relayWait);
    await expect(invoke(daemon, human, 'relay.status.read')).resolves.toMatchObject({
      relay: {
        state: 'enabled',
        endpoint: { kind: 'stendar-operated', url: 'wss://relay.stendar.com/relay' },
        connection: 'connecting',
        admission: 'none',
        lastRefusal: null,
      },
    });
  }, 120_000);
});

describe('pairing a phone', () => {
  it('shows the code when the phone joins more than a second after polling starts', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const { pairingId, link } = await startPairing(daemon, human);
    await expect(readPairing(daemon, human, pairingId)).resolves.toMatchObject({ kind: 'waiting' });

    const [state, phone] = await Promise.allSettled([
      awaitPairingState(daemon, human, pairingId, 'awaiting_code'),
      pairLatePhone(link),
    ]);
    if (phone.status === 'rejected') throw phone.reason;
    pairedOrFail(phone.value);
    if (state.status === 'rejected') throw state.reason;
    expect(state.value).toMatchObject({
      code: matching.stringMatching(/^[0-9]{6}$/u),
      attemptsLeft: 3,
    });
  }, 120_000);

  it('completes only after the phone proves the code the terminal shows, confirms itself to the phone, then serves the phone on its own mailbox under the name the pairing started with', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const { pairingId, link } = await startPairing(daemon, human);

    const phone = pairedOrFail(await pairPhone(link));
    const awaiting = await awaitPairingState(daemon, human, pairingId, 'awaiting_code');

    expect(awaiting).toMatchObject({
      code: matching.stringMatching(/^[0-9]{6}$/u),
      attemptsLeft: 3,
    });
    await expect(pairedPhoneChannels(daemon, human)).resolves.toEqual([]);

    await phone.enterCode(textField(awaiting, 'code'));
    const assignment = await phone.nextMessage();
    expect(assignment).toMatchObject({ version: 1, type: 'mailbox-assignment' });
    await expect(phone.daemonConfirmed(assignment)).resolves.toBe(true);

    if (!('type' in assignment) || assignment.type !== 'mailbox-assignment') return;
    const permanent = await vi.waitFor(async () => {
      const connected = await connectPairedPhone({
        relayUrl: relay.url,
        staticKey: phone.staticKey,
        responderKey: phone.code.responderKey,
        deviceToken: assignment.deviceToken,
        runtimeTokenHash: assignment.runtimeTokenHash,
      });
      if ('kind' in connected) throw new Error('the relay refused the paired phone');
      return connected;
    }, relayWait);
    const confirmed = await awaitPairingState(daemon, human, pairingId, 'paired');
    await expect(pairedPhoneChannels(daemon, human)).resolves.toEqual([
      matching.objectContaining({
        channelId: confirmed.channelId,
        state: 'active',
        name: 'Ada phone',
        decisionSettings: { kind: 'notify' },
        passkeyRegistered: false,
      }),
    ]);
    await expect(
      permanent.request({ version: 1, type: 'list-recent-decisions', requestId: 'r1' }),
    ).resolves.toEqual({ version: 1, type: 'recent-decisions', requestId: 'r1', decisions: [] });
    await vi.waitFor(async () => {
      await expect(invoke(daemon, human, 'relay.status.read')).resolves.toMatchObject({
        phones: [
          { channelId: confirmed.channelId, connected: true, lastContactAt: matching.any(String) },
        ],
      });
    }, relayWait);
  }, 120_000);

  it('refuses each wrong code with the tries left, ends the pairing at the third, stores no phone and closes the pairing mailbox', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const { pairingId, link } = await startPairing(daemon, human);
    const phone = pairedOrFail(await pairPhone(link));
    const awaiting = await awaitPairingState(daemon, human, pairingId, 'awaiting_code');
    const code = textField(awaiting, 'code');
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');

    for (const attemptsLeft of [2, 1]) {
      await phone.enterCode(wrong);
      await expect(phone.nextMessage()).resolves.toEqual({
        version: 1,
        type: 'terminal-code-refused',
        attemptsLeft,
      });
      await expect(readPairing(daemon, human, pairingId)).resolves.toMatchObject({
        kind: 'awaiting_code',
        code,
        attemptsLeft,
      });
    }
    await phone.enterCode(wrong);
    await expect(phone.nextMessage()).resolves.toEqual({
      version: 1,
      type: 'terminal-code-refused',
      attemptsLeft: 0,
    });

    await expect(readPairing(daemon, human, pairingId)).resolves.toEqual({
      kind: 'ended',
      pairingId,
      reason: 'wrong_code',
    });
    await expect(phone.socket.notices()).resolves.toEqual({ type: 'peer', peer: 'offline' });
    await expect(pairedPhoneChannels(daemon, human)).resolves.toEqual([]);
    await vi.waitFor(async () => {
      await expect(tryPairingMailbox(pairingCodeOf(link))).resolves.toEqual({
        kind: 'refused',
        closeCode: notOpen,
      });
    }, relayWait);
  }, 120_000);

  it.each([
    {
      why: 'the code itself',
      send: (code: string) => [JSON.stringify({ version: 1, type: 'terminal-code', code })],
    },
    {
      why: 'a confirmation before its share',
      send: () => [JSON.stringify({ version: 1, type: 'code-confirmation', tag: randomField(64) })],
    },
    {
      why: 'a second share in one try',
      send: () => [
        JSON.stringify({ version: 1, type: 'code-share', share: randomField(32) }),
        JSON.stringify({ version: 1, type: 'code-share', share: randomField(32) }),
      ],
    },
  ])(
    'ends the pairing and stores no phone when the phone sends $why',
    async ({ send }) => {
      const relay = await startTestRelay();
      const daemon = await startDaemon();
      const human = await authenticateHuman(daemon);
      await enableRelay(daemon, human, relay);
      const { pairingId, link } = await startPairing(daemon, human);
      const phone = pairedOrFail(await pairPhone(link));
      const awaiting = await awaitPairingState(daemon, human, pairingId, 'awaiting_code');

      for (const text of send(textField(awaiting, 'code'))) await phone.sendSealed(text);

      await awaitPairingState(daemon, human, pairingId, 'ended');
      await expect(readPairing(daemon, human, pairingId)).resolves.toMatchObject({
        reason: 'failed',
      });
      await expect(pairedPhoneChannels(daemon, human)).resolves.toEqual([]);
    },
    120_000,
  );

  it('refuses a middleman that relays the proof of a phone that opened a forged link, ends the pairing at the third try and stores no phone', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const { pairingId, link } = await startPairing(daemon, human);
    const middleman = pairedOrFail(await pairPhone(link));
    const awaiting = await awaitPairingState(daemon, human, pairingId, 'awaiting_code');
    const code = textField(awaiting, 'code');
    const forged = await forgedLinkSession();
    const relayedTexts: string[] = [];
    const relayed = async (text: string) => {
      relayedTexts.push(text);
      await middleman.sendSealed(text);
    };

    for (const attemptsLeft of [2, 1, 0]) {
      const offer = await offerCode({ code, binding: forged.phone });
      await relayed(
        JSON.stringify({ version: 1, type: 'code-share', share: base64url(offer.share) }),
      );
      const answer = await middleman.nextMessage();
      if (!('type' in answer) || answer.type !== 'code-answer') {
        throw new Error(`expected the daemon's share, got ${JSON.stringify(answer)}`);
      }
      const confirmation = await offer.confirm(answer.share);
      if (confirmation.kind !== 'confirmation') throw new Error('the daemon sent an invalid share');
      await relayed(
        JSON.stringify({
          version: 1,
          type: 'code-confirmation',
          tag: base64url(confirmation.tag),
        }),
      );
      await expect(middleman.nextMessage()).resolves.toEqual({
        version: 1,
        type: 'terminal-code-refused',
        attemptsLeft,
      });
    }

    await expect(readPairing(daemon, human, pairingId)).resolves.toEqual({
      kind: 'ended',
      pairingId,
      reason: 'wrong_code',
    });
    await expect(pairedPhoneChannels(daemon, human)).resolves.toEqual([]);
    expect(relayedTexts.filter((text) => text.includes(code))).toEqual([]);
  }, 120_000);

  it('stores no phone and closes the pairing mailbox when the person cancels before the phone sends the code', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const { pairingId, link } = await startPairing(daemon, human);
    const phone = pairedOrFail(await pairPhone(link));
    await awaitPairingState(daemon, human, pairingId, 'awaiting_code');

    await expect(invoke(daemon, human, 'relay.pairing.cancel', { pairingId })).resolves.toEqual({
      kind: 'cancelled',
    });

    await expect(phone.socket.notices()).resolves.toEqual({ type: 'peer', peer: 'offline' });
    await phone.sendSealed(
      JSON.stringify({ version: 1, type: 'code-share', share: randomField(32) }),
    );
    await expect(readPairing(daemon, human, pairingId)).resolves.toEqual({
      kind: 'ended',
      pairingId,
      reason: 'cancelled',
    });
    await expect(pairedPhoneChannels(daemon, human)).resolves.toEqual([]);
  }, 120_000);

  it('opens a pairing at the longest relay address that relay enable accepts, with a link that carries that address', async () => {
    const prefix = 'wss://relay.example.test/';
    const url = `${prefix}${'p'.repeat(RELAY_URL_MAXIMUM_LENGTH - prefix.length - 1)}/`;
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await expect(
      invoke(daemon, human, 'relay.enable', { relay: { kind: 'user-operated', url } }),
    ).resolves.toMatchObject({ kind: 'enabled' });

    const { link } = await startPairing(daemon, human);

    expect(link).toHaveLength(PAIRING_LINK_MAXIMUM_LENGTH);
    expect(parsePairingLink(link)).toMatchObject({ kind: 'pairing-code', code: { relayUrl: url } });
  }, 120_000);

  it('refuses a pairing code after its ten minutes, even when no phone came', async () => {
    const relay = await startTestRelay();
    const time = controlledTime();
    const daemon = await startDaemon(temporaryLayout(), { controlledTime: time.controlledTime });
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const { pairingId, link } = await startPairing(daemon, human);

    await time.advance(600_001);
    const later = await loginHuman(daemon, human.humanId);

    await expect(readPairing(daemon, later, pairingId)).resolves.toEqual({
      kind: 'ended',
      pairingId,
      reason: 'expired',
    });
    await vi.waitFor(async () => {
      await expect(tryPairingMailbox(pairingCodeOf(link))).resolves.toEqual({
        kind: 'refused',
        closeCode: notOpen,
      });
    }, relayWait);
  }, 120_000);

  it('refuses a pairing code a second time, after one phone paired with it', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const paired = await completePairing(daemon, human, relay);

    await expect(tryPairingMailbox(pairingCodeOf(paired.link))).resolves.toEqual({
      kind: 'refused',
      closeCode: notOpen,
    });
  }, 120_000);

  it('ends the pairing at the first failed handshake, so a code tried with the wrong secret no longer works', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const { pairingId, link } = await startPairing(daemon, human);

    await expect(pairPhone(link, { pairingSecret: new Uint8Array(32).fill(7) })).resolves.toEqual({
      kind: 'handshake-failed',
    });

    await awaitPairingState(daemon, human, pairingId, 'ended');
    await expect(readPairing(daemon, human, pairingId)).resolves.toMatchObject({
      reason: 'failed',
    });
    await vi.waitFor(async () => {
      await expect(tryPairingMailbox(pairingCodeOf(link))).resolves.toEqual({
        kind: 'refused',
        closeCode: notOpen,
      });
    }, relayWait);
  }, 120_000);

  it('refuses the old code after the daemon restarts during an open pairing', async () => {
    const relay = await startTestRelay();
    const layout = temporaryLayout();
    const first = await startDaemon(layout);
    const human = await authenticateHuman(first);
    await enableRelay(first, human, relay);
    const { pairingId, link } = await startPairing(first, human);
    await joinOpenPairingMailbox(pairingCodeOf(link));

    await expect(readPairing(first, human, pairingId)).resolves.toMatchObject({ kind: 'waiting' });
    await first.stop();
    const second = await startDaemon(layout);
    await vi.waitFor(() => {
      expect(second.logLines().some((line) => line.includes('relay links started'))).toBe(true);
    }, relayWait);

    await expect(tryPairingMailbox(pairingCodeOf(link))).resolves.toEqual({
      kind: 'refused',
      closeCode: notOpen,
    });
  }, 120_000);
});

describe('notifications on a paired phone', () => {
  it("turns notifications on and off over the relay, and pushes to the subscription's endpoint only while they are on", async () => {
    const relay = await startTestRelay();
    const pushes: ProviderHttpRequest[] = [];
    const daemon = await startDaemon(temporaryLayout(), {
      ...verificationVenue,
      messagingTransport: {
        send: (request) =>
          Effect.sync(() => {
            pushes.push(request);
            return { status: 201, headers: {}, body: '' };
          }),
      },
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    await enableRelay(daemon, human, relay);
    const paired = await completePairing(daemon, human, relay);
    const phone = await paired.connect();
    const subscription = {
      endpoint: 'https://web.push.apple.com/QGuNh8aSdzi7_phone',
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
      auth: randomField(16),
    };

    const before = await phone.request({ version: 1, type: 'read-notifications', requestId: 'n1' });
    const turnedOn = await phone.request({
      version: 1,
      type: 'turn-on-notifications',
      requestId: 'n2',
      subscription,
    });
    await planAndPropose(daemon, agent.credentialSecret, 'phone-push-on');
    await vi.waitFor(() => {
      expect(pushes).toHaveLength(1);
    }, relayWait);
    const turnedOff = await phone.request({
      version: 1,
      type: 'turn-off-notifications',
      requestId: 'n3',
    });
    await planAndPropose(daemon, agent.credentialSecret, 'phone-push-off');
    const again = await phone.request({
      version: 1,
      type: 'turn-on-notifications',
      requestId: 'n5',
      subscription: { ...subscription, endpoint: 'https://web.push.apple.com/QGuNh8aSdzi7_again' },
    });
    await planAndPropose(daemon, agent.credentialSecret, 'phone-push-again');
    await vi.waitFor(() => {
      expect(pushes).toHaveLength(2);
    }, relayWait);
    const refused = await phone.request(
      JSON.stringify({
        version: 1,
        type: 'turn-on-notifications',
        requestId: 'n4',
        subscription: { ...subscription, endpoint: 'https://push.example.test/phone' },
      }),
    );

    expect(before).toEqual({
      version: 1,
      type: 'notifications',
      requestId: 'n1',
      enabled: false,
      applicationServerKey: matching.any(Uint8Array),
    });
    expect('applicationServerKey' in before && before.applicationServerKey).toHaveLength(65);
    expect(turnedOn).toMatchObject({ type: 'notifications', requestId: 'n2', enabled: true });
    expect(turnedOff).toMatchObject({ type: 'notifications', requestId: 'n3', enabled: false });
    expect(again).toMatchObject({ type: 'notifications', requestId: 'n5', enabled: true });
    expect(refused).toEqual({
      version: 1,
      type: 'error',
      requestId: 'n4',
      code: 'invalid-request',
    });
    expect(pushes.map((push) => [push.destination, push.path])).toEqual([
      [{ kind: 'web_push', host: 'web.push.apple.com' }, '/QGuNh8aSdzi7_phone'],
      [{ kind: 'web_push', host: 'web.push.apple.com' }, '/QGuNh8aSdzi7_again'],
    ]);
  }, 120_000);
});

describe('a paired phone', () => {
  it('cannot connect once revoked, and the revoke closes its connection at once', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const paired = await completePairing(daemon, human, relay);
    const connected = await paired.connect();

    await expect(
      invoke(daemon, human, 'relay.device.revoke', { channelId: paired.channelId }),
    ).resolves.toMatchObject({ kind: 'changed', channelId: paired.channelId });

    await expect(connected.socket.notices()).resolves.toEqual({ type: 'peer', peer: 'offline' });
    await expect(paired.connectOnce()).resolves.toEqual({ kind: 'refused', closeCode: notOpen });
    await expect(pairedPhoneChannels(daemon, human)).resolves.toEqual([]);
    await expect(
      invoke(daemon, human, 'messaging.channels.read', { channelId: paired.channelId }),
    ).resolves.toMatchObject({
      channels: [{ state: 'disconnected', end: { kind: 'revoked' } }],
    });
  }, 120_000);

  it("in mode notify reads the person's waiting proposals, their terms and recent decisions, and decides nothing", async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon(temporaryLayout(), verificationVenue);
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    const proposal = await planAndPropose(daemon, agent.credentialSecret, 'phone-read');
    await enableRelay(daemon, human, relay);
    const paired = await completePairing(daemon, human, relay);
    const phone = await paired.connect();

    const waiting = await phone.request({
      version: 1,
      type: 'list-waiting-proposals',
      requestId: 'w1',
    });
    expect(waiting).toMatchObject({
      type: 'waiting-proposals',
      requestId: 'w1',
      proposals: [{ actionId: proposal.actionId, effectType: 'exchange' }],
    });
    const material = await phone.request({
      version: 1,
      type: 'read-decision-material',
      requestId: 'm1',
      actionId: proposal.actionId,
    });
    expect(material).toMatchObject({
      type: 'decision-material',
      requestId: 'm1',
      actionId: proposal.actionId,
      material: { revision: 'decision-material.v1', lines: matching.any(Array) },
      outcomes: [],
    });
    await expect(
      phone.request({
        version: 1,
        type: 'read-decision-material',
        requestId: 'm2',
        actionId: `act_${'0'.repeat(32)}`,
      }),
    ).resolves.toEqual({ version: 1, type: 'error', requestId: 'm2', code: 'not-found' });

    for (const [requestId, type] of [
      ['d1', 'approve'],
      ['d2', 'change-decision-settings'],
    ] as const) {
      await expect(
        phone.request(JSON.stringify({ version: 1, type, requestId, actionId: proposal.actionId })),
      ).resolves.toEqual({ version: 1, type: 'error', requestId, code: 'unsupported-request' });
    }
    await expect(
      phone.request({
        version: 1,
        type: 'begin-decision',
        requestId: 'd3',
        actionId: proposal.actionId,
        outcome: 'approve',
      }),
    ).resolves.toEqual({ version: 1, type: 'error', requestId: 'd3', code: 'passkey-missing' });
    await expect(
      invoke(daemon, human, 'authority.proposal-assignments.list'),
    ).resolves.toMatchObject({ proposals: [{ actionId: proposal.actionId }] });
  }, 120_000);

  it('registers the passkey its page made, once and on the origin of the relay page only', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const paired = await completePairing(daemon, human, relay);
    const phone = await paired.connect();
    const authenticator = await newPhoneAuthenticator();
    const pageOrigin = new URL(relay.url.replace('ws:', 'http:')).origin;
    const relyingPartyId = new URL(pageOrigin).hostname;

    const begun = await phone.request({
      version: 1,
      type: 'begin-passkey-registration',
      requestId: 'c1',
    });
    expect(begun).toMatchObject({
      type: 'passkey-registration-challenge',
      requestId: 'c1',
      relyingPartyId,
      algorithm: -7,
    });
    if (!('challenge' in begun) || begun.type !== 'passkey-registration-challenge') {
      throw new Error('expected the registration challenge');
    }
    const registration = (origin: string) =>
      authenticator.registration({ challenge: begun.challenge, origin, relyingPartyId });

    await expect(
      phone.request({
        version: 1,
        type: 'register-passkey',
        requestId: 'p1',
        challengeId: begun.challengeId,
        ...(await registration('https://phishing.example.test')),
      }),
    ).resolves.toEqual({
      version: 1,
      type: 'error',
      requestId: 'p1',
      code: 'assertion-rejected',
    });
    await expect(
      phone.request({
        version: 1,
        type: 'register-passkey',
        requestId: 'p2',
        challengeId: begun.challengeId,
        ...(await registration(pageOrigin)),
      }),
    ).resolves.toEqual({ version: 1, type: 'passkey-registered', requestId: 'p2' });
    await expect(
      phone.request({ version: 1, type: 'begin-passkey-registration', requestId: 'c2' }),
    ).resolves.toEqual({
      version: 1,
      type: 'error',
      requestId: 'c2',
      code: 'passkey-already-registered',
    });
    await expect(pairedPhoneChannels(daemon, human)).resolves.toEqual([
      matching.objectContaining({ passkeyRegistered: true }),
    ]);
  }, 120_000);

  it('stops everything on the phone key alone, with no passkey and settings that offer no decision', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon(temporaryLayout(), verificationVenue);
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    await planAndPropose(daemon, agent.credentialSecret, 'phone-stop');
    await enableRelay(daemon, human, relay);
    const paired = await completePairing(daemon, human, relay);
    const phone = await paired.connect();

    await expect(
      phone.request({ version: 1, type: 'emergency-stop', requestId: 's1', stopId: newStopId() }),
    ).resolves.toEqual({
      version: 1,
      type: 'stopped',
      requestId: 's1',
      cancelled: 1,
    });

    await expect(
      phone.request({ version: 1, type: 'emergency-stop', requestId: 's2', stopId: newStopId() }),
    ).resolves.toEqual({ version: 1, type: 'stopped', requestId: 's2', cancelled: 0 });
    await expect(
      invoke(daemon, human, 'authority.proposal-assignments.list'),
    ).resolves.toMatchObject({ proposals: [] });
    await expect(invoke(daemon, human, 'authority.emergency.list')).resolves.toMatchObject({
      restrictions: [{ scope: { kind: 'global' } }],
    });
  }, 120_000);

  it('answers a stop ID it already took as already stopped, and cancels nothing more', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon(temporaryLayout(), verificationVenue);
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    await planAndPropose(daemon, agent.credentialSecret, 'phone-stop-twice');
    await enableRelay(daemon, human, relay);
    const paired = await completePairing(daemon, human, relay);
    const phone = await paired.connect();
    const stopId = newStopId();

    await expect(
      phone.request({ version: 1, type: 'emergency-stop', requestId: 's1', stopId }),
    ).resolves.toEqual({ version: 1, type: 'stopped', requestId: 's1', cancelled: 1 });
    await expect(
      phone.request({ version: 1, type: 'emergency-stop', requestId: 's2', stopId }),
    ).resolves.toEqual({ version: 1, type: 'already-stopped', requestId: 's2' });
  }, 120_000);

  it('leaves one stopped scope after several stops, which one resume lifts', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon(temporaryLayout(), verificationVenue);
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    await enableRelay(daemon, human, relay);
    const paired = await completePairing(daemon, human, relay);
    const phone = await paired.connect();
    const created = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.control-change.create',
      {
        idempotencyKey: 'grant-resume',
        callerRequestId: 'grant-resume',
        proposal: {
          kind: 'grant_emergency_authority',
          capability: 'resume',
          scope: { kind: 'global' },
        },
      },
      'grant-resume',
      { idempotencyKey: 'grant-resume', requestId: 'grant-resume' },
    );
    await decideControlChange(daemon, human, created, 'accepted', 'grant-resume');
    const stops = [newStopId(), newStopId(), newStopId()];

    for (const stopId of stops) {
      await expect(
        phone.request({ version: 1, type: 'emergency-stop', requestId: stopId, stopId }),
      ).resolves.toMatchObject({ type: 'stopped' });
    }

    await expect(invoke(daemon, human, 'authority.emergency.list')).resolves.toMatchObject({
      restrictions: [{ scope: { kind: 'global' } }],
    });
    const stoppedParts = async () => {
      const { parts } = z
        .object({ parts: z.array(z.object({ kind: z.string(), state: z.string() }).loose()) })
        .parse(await invoke(daemon, human, 'doctor.read'));
      return parts.filter(({ kind, state }) => kind === 'emergency_stop' && state === 'stopped');
    };
    await expect(stoppedParts()).resolves.toHaveLength(1);

    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'authority.emergency.resume',
        { idempotencyKey: 'lift', callerRequestId: 'lift', scope: { kind: 'global' } },
        'lift',
        { idempotencyKey: 'lift', requestId: 'lift' },
      ),
    ).resolves.toMatchObject({ output: { kind: 'resumed' } });

    await expect(invoke(daemon, human, 'authority.emergency.list')).resolves.toMatchObject({
      restrictions: [],
    });
    await expect(stoppedParts()).resolves.toEqual([]);
    for (const stopId of stops) {
      await expect(
        phone.request({ version: 1, type: 'emergency-stop', requestId: stopId, stopId }),
      ).resolves.toEqual({ version: 1, type: 'error', requestId: stopId, code: 'stale' });
    }
    await planAndPropose(daemon, agent.credentialSecret, 'after-resume');
    await expect(
      invoke(daemon, human, 'authority.proposal-assignments.list'),
    ).resolves.toMatchObject({ proposals: [matching.objectContaining({})] });
  }, 120_000);

  it('keeps its record when the relay is turned off, and is served again when it is turned back on', async () => {
    const relay = await startTestRelay();
    const daemon = await startDaemon();
    const human = await authenticateHuman(daemon);
    await enableRelay(daemon, human, relay);
    const paired = await completePairing(daemon, human, relay);

    await invoke(daemon, human, 'relay.disable');
    await vi.waitFor(async () => {
      await expect(paired.connectOnce()).resolves.toEqual({ kind: 'refused', closeCode: notOpen });
    }, relayWait);
    await expect(pairedPhoneChannels(daemon, human)).resolves.toHaveLength(1);

    await enableRelay(daemon, human, relay);
    const phone = await paired.connect();
    await expect(
      phone.request({ version: 1, type: 'list-recent-decisions', requestId: 'again' }),
    ).resolves.toMatchObject({ type: 'recent-decisions', requestId: 'again' });
  }, 120_000);
});

describe('a phone stop that is cut off while it cancels', () => {
  const actionRow = z.object({
    state: z.string(),
    endings: z.number(),
  });

  const readProduct = <A>(
    layout: CompositionLayout,
    read: (database: Database.Database) => A,
  ): A => {
    const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      return read(database);
    } finally {
      database.close();
    }
  };

  const readActions = (layout: CompositionLayout) =>
    readProduct(layout, (database) =>
      z
        .array(actionRow)
        .parse(
          database
            .prepare(
              "WITH ended AS (SELECT json_extract(evidence_json, '$.actionId') AS action_id, COUNT(*) AS endings FROM stendar_audit_records WHERE event_type = 'action.execution.ended' GROUP BY 1) SELECT state, coalesce(ended.endings, 0) AS endings FROM stendar_actions_records LEFT JOIN ended ON ended.action_id = stendar_actions_records.id",
            )
            .all(),
        ),
    );

  interface CutOff {
    readonly daemon: DaemonEndpoints;
    readonly human: Human;
    readonly layout: CompositionLayout;
    readonly channelId: string;
  }

  const waitingActions = 6_000;

  const repeatWaitingAction = (layout: CompositionLayout) => {
    const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
      fileMustExist: true,
    });
    try {
      const columnsOf = (table: string, ...own: readonly string[]) =>
        database
          .prepare('SELECT name FROM pragma_table_info(?)')
          .pluck()
          .all(table)
          .filter((name) => !own.includes(String(name)))
          .join(', ');
      const plan = columnsOf('stendar_actions_plans', 'id');
      const action = columnsOf('stendar_actions_records', 'id', 'plan_id');
      database
        .prepare(
          `WITH RECURSIVE copies (number) AS (SELECT 2 UNION ALL SELECT number + 1 FROM copies WHERE number < ?) INSERT INTO stendar_actions_plans (id, ${plan}) SELECT 'pln_' || lower(hex(randomblob(16))), ${plan} FROM stendar_actions_plans CROSS JOIN copies`,
        )
        .run(waitingActions);
      database.exec(
        `INSERT INTO stendar_actions_records (id, plan_id, ${action}) SELECT 'act_' || lower(hex(randomblob(16))), copy.id, ${action
          .split(', ')
          .map((name) => `original.${name}`)
          .join(
            ', ',
          )} FROM stendar_actions_records AS original JOIN stendar_actions_plans AS copy ON copy.id <> original.plan_id`,
      );
    } finally {
      database.close();
    }
  };

  const waitingCount = (layout: CompositionLayout) =>
    readProduct(layout, (database) =>
      Number(
        database
          .prepare("SELECT COUNT(*) FROM stendar_actions_records WHERE state = 'awaiting_approval'")
          .pluck()
          .get(),
      ),
    );

  const startWithWaitingWork = async () => {
    const relay = await startTestRelay();
    const layout = temporaryLayout();
    const daemon = await startDaemon(layout, verificationVenue);
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    await planAndPropose(daemon, agent.credentialSecret, 'cut-off');
    repeatWaitingAction(layout);
    await enableRelay(daemon, human, relay);
    const paired = await completePairing(daemon, human, relay);
    const phone = await paired.connect();
    const stopId = newStopId();
    const answer = phone
      .request({ version: 1, type: 'emergency-stop', requestId: 'cut-off', stopId })
      .catch(() => null);
    await vi.waitFor(
      () => {
        expect(waitingCount(layout)).toBeLessThan(waitingActions);
      },
      { timeout: 30_000, interval: 1 },
    );
    return { layout, daemon, human, paired, stopId, answer };
  };

  const expectWholeEndings = (layout: CompositionLayout) => {
    expect(
      readActions(layout).filter(
        ({ state, endings }) => endings !== (state === 'cancelled' ? 1 : 0),
      ),
    ).toEqual([]);
  };

  it.each([
    {
      how: 'the phone is removed',
      cutOff: ({ daemon, human, channelId }: CutOff) =>
        invoke(daemon, human, 'relay.device.revoke', { channelId }),
    },
    {
      how: 'the phone is removed and its key cannot be deleted',
      cutOff: ({ daemon, human, layout, channelId }: CutOff) => {
        writeFileSync(path.join(layout.stateDirectory, 'protected-secrets.enc.json'), 'unreadable');
        return invoke(daemon, human, 'relay.device.revoke', { channelId });
      },
    },
    {
      how: 'the relay is turned off',
      cutOff: ({ daemon, human }: CutOff) => invoke(daemon, human, 'relay.disable'),
    },
  ])(
    'finishes cancelling when $how',
    async ({ cutOff }) => {
      const { layout, daemon, human, paired } = await startWithWaitingWork();

      await cutOff({ daemon, human, layout, channelId: paired.channelId });
      expect(waitingCount(layout)).toBeGreaterThan(0);

      await vi.waitFor(
        () => {
          expect(waitingCount(layout)).toBe(0);
        },
        { timeout: 60_000, interval: 100 },
      );
      expectWholeEndings(layout);
      await expect(invoke(daemon, human, 'authority.emergency.list')).resolves.toMatchObject({
        restrictions: [{ scope: { kind: 'global' } }],
      });
    },
    180_000,
  );

  it('leaves whole actions waiting when the daemon stops, and ends them by itself once it runs again', async () => {
    const { layout, daemon, human, paired, stopId } = await startWithWaitingWork();

    await daemon.stop();
    const left = waitingCount(layout);
    expect(left).toBeGreaterThan(0);
    expectWholeEndings(layout);

    const restarted = await startDaemon(layout, verificationVenue);
    await loginHuman(restarted, human.humanId);
    const phone = await paired.connect();
    const send = (id: ReturnType<typeof newStopId>) =>
      phone.request({ version: 1, type: 'emergency-stop', requestId: id, stopId: id });

    await expect(send(stopId)).resolves.toEqual({
      version: 1,
      type: 'already-stopped',
      requestId: stopId,
    });
    await vi.waitFor(
      () => {
        expect(waitingCount(layout)).toBe(0);
      },
      { timeout: 60_000, interval: 200 },
    );
    await expect(send(newStopId())).resolves.toMatchObject({ type: 'stopped', cancelled: 0 });
    expectWholeEndings(layout);
  }, 180_000);
});
