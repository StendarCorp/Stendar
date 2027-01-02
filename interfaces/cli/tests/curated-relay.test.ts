import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { Command } from 'commander';
import { Effect } from 'effect';
import { decodeQR } from 'qr/decode.js';
import { describe, expect, it } from 'vitest';
import {
  MessagingChannelIdSchema,
  MessagingDecisionSettingsSchema,
  RELAY_PAIRING_CONFIRM_HANDSHAKE_MILLISECONDS,
  type MessagingDecisionSettings,
} from '@stendar/control/authority/messaging';
import { PAIRING_LINK_MAXIMUM_LENGTH } from '@stendar/control/contracts';
import { Secret } from '@stendar/control/resources';
import type { ConsentOutcome } from '../src/integration/consent-prompt.js';
import { registerCuratedCommands } from '../src/integration/curated.js';
import type { MessagingConsentStep } from '../src/integration/curated-messaging.js';
import {
  registerRelayCommands,
  runRelayCommand,
  type RelayCommand,
  type RelayRuntime,
} from '../src/integration/curated-relay.js';
import type { CuratedBinder, CuratedConnection } from '../src/integration/curated-support.js';
import type { PageFileRead } from '../src/integration/phone-page-check.js';
import type { ExpectedPhonePage } from '../src/integration/release-stamp.js';
import { failureEnvelope } from './failure-envelope.js';
import { lostAnswers, lostAnswerStatement, outcomeUnknownAt } from './outcome-unknown.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const channelId = MessagingChannelIdSchema.parse(`mch_${'a'.repeat(32)}`);
const pairingId = `rpr_${'b'.repeat(32)}`;
const link = `https://relay.example.test/#${'Ab0_-c9Z'.repeat(28)}`;
const expiresAt = '2026-11-23T12:10:00.000Z';
const startedAt = Date.parse('2026-11-23T12:00:00.000Z');
const sharedSecret = 'relay-shared-secret-value';

const capture = () => {
  let value = '';
  return {
    stream: new Writable({
      write(chunk, _encoding, done) {
        value += String(chunk);
        done();
      },
    }),
    value: () => value,
  };
};

interface Call {
  readonly operationId: string;
  readonly input: unknown;
}

const relayWorld = (options: {
  readonly answers?: Readonly<Record<string, unknown>>;
  readonly pairingReads?: readonly unknown[];
  readonly answer?: ConsentOutcome;
  readonly interactive?: boolean;
  readonly terminalColumns?: number | undefined;
  readonly admissionRead?: 'secret' | 'rejected';
  readonly expectedPhonePage?: ExpectedPhonePage;
  readonly servedPage?: Readonly<Record<string, PageFileRead>>;
}) => {
  const calls: Call[] = [];
  const fetched: string[] = [];
  const events: string[] = [];
  const questions: string[] = [];
  const challenges: {
    readonly operation: string;
    readonly materialVersions: Readonly<Record<string, number>>;
  }[] = [];
  const admissionReads: { readonly fd: number | undefined; readonly kind: string }[] = [];
  const stdout = capture();
  const stderr = capture();
  const reads = [...(options.pairingReads ?? [])];
  let now = startedAt;
  const connection: CuratedConnection = {
    session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
    lastRequestId: () => `req_${'1'.repeat(32)}`,
    client: unusedClient,
    capabilities: async () => ({ kind: 'capabilities' }),
    beginFreshChallenge: async (operation, materialVersions) => {
      challenges.push({ operation, materialVersions });
      events.push(`challenge:${operation}`);
      return { kind: 'challenge', challengeId: 'challenge-1', challenge: 'AAAA' };
    },
    decisionSignature: (input) => `signed-${input.challengeId}-${input.operation}`,
    reply: withoutReplies,
    sessionProof: () => {
      throw new Error('relay commands build no session proof');
    },
    invoke: async (operationId, input) => {
      calls.push({ operationId, input });
      events.push(`invoke:${operationId}`);
      if (operationId === 'relay.pairing.read') {
        return reads.shift() ?? { kind: 'waiting', pairingId, expiresAt };
      }
      const answer = options.answers?.[operationId];
      if (answer === undefined) throw new Error(`unexpected operation ${operationId}`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  const runtime: RelayRuntime = {
    stdout: stdout.stream,
    stderr: new Writable({
      write(chunk, _encoding, done) {
        events.push('stderr');
        stderr.stream.write(chunk);
        done();
      },
    }),
    connection,
    interactive: options.interactive ?? true,
    terminalColumns: 'terminalColumns' in options ? options.terminalColumns : 80,
    now: () => now,
    pause: (milliseconds) =>
      Effect.sync(() => {
        events.push(`pause:${String(milliseconds)}`);
        now += milliseconds;
      }),
    readAdmission: (input) =>
      Effect.sync(() => {
        admissionReads.push(input);
        return options.admissionRead === 'rejected'
          ? {
              kind: 'rejected' as const,
              message: 'The --shared-secret-fd descriptor could not be read.',
            }
          : Secret.fromText(sharedSecret);
      }),
    confirmSteps: (steps: readonly MessagingConsentStep[]) =>
      Effect.sync(() => {
        for (const step of steps) questions.push(step.prompt);
        events.push('confirm');
        return options.answer ?? 'declined';
      }),
    expectedPhonePage: options.expectedPhonePage ?? { kind: 'none' },
    fetchPageFile: (url) => {
      fetched.push(url.href);
      return Promise.resolve(
        options.servedPage?.[url.href] ?? { kind: 'failed', reason: 'status_404' },
      );
    },
  };
  return {
    calls,
    challenges,
    events,
    questions,
    admissionReads,
    fetched,
    now: () => now,
    stdout: stdout.value,
    stderr: stderr.value,
    run: (command: RelayCommand) => Effect.runPromise(runRelayCommand(command, runtime)),
  };
};

const lines = (text: string): readonly unknown[] =>
  text
    .trim()
    .split('\n')
    .filter((row) => row.length > 0)
    .map((row): unknown => JSON.parse(row));

const operations = (calls: readonly Call[]) => calls.map((call) => call.operationId);

const started = { kind: 'started', pairingId, link, expiresAt };
const awaiting = (attemptsLeft: number) => ({
  kind: 'awaiting_code',
  pairingId,
  expiresAt,
  code: '042817',
  attemptsLeft,
});
const paired = { kind: 'paired', pairingId, channelId };

const pairWith = (options: Parameters<typeof relayWorld>[0]) =>
  relayWorld({
    ...options,
    answers: {
      'relay.pairing.start': started,
      'relay.pairing.cancel': { kind: 'cancelled' },
      ...options.answers,
    },
  });

const pair: RelayCommand = { kind: 'relay-pair', name: 'Ada phone' };

const shownQr = (stderr: string): string | undefined => {
  const rows = stderr
    .split('\n')
    .filter((row) => row.startsWith('\u001b[97;40m'))
    .map((row) => row.replace('\u001b[97;40m', '').replace('\u001b[0m', ''));
  if (rows.length === 0) return undefined;
  const scale = 4;
  const width = Math.max(...rows.map((row) => [...row].length)) * scale;
  const height = rows.length * 2 * scale;
  const data = new Uint8Array(width * height * 4);
  rows.forEach((row, rowIndex) => {
    [...row].forEach((glyph, column) => {
      const halves = [glyph === '█' || glyph === '▀', glyph === '█' || glyph === '▄'];
      halves.forEach((light, half) => {
        for (let dy = 0; dy < scale; dy += 1) {
          for (let dx = 0; dx < scale; dx += 1) {
            const y = (rowIndex * 2 + half) * scale + dy;
            const x = column * scale + dx;
            const offset = (y * width + x) * 4;
            data.fill(light ? 255 : 0, offset, offset + 3);
            data[offset + 3] = 255;
          }
        }
      });
    });
  });
  return decodeQR({ width, height, data });
};

describe('stendar relay pair', () => {
  it('reports a started pairing that lacks its link as a malformed answer and exits 3', async () => {
    const { link: _dropped, ...withoutLink } = started;
    const world = pairWith({ answers: { 'relay.pairing.start': withoutLink } });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(3);
    expect(world.stdout()).toContain('MALFORMED_RESPONSE');
    expect(operations(world.calls)).toEqual(['relay.pairing.start']);
  });

  it('shows the pairing link and a QR code of it, then the code to type on the phone once the phone joins, and reports the phone that the daemon paired, never asking a yes or no question', async () => {
    const world = pairWith({ pairingReads: [undefined, awaiting(3), awaiting(3), paired] });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(0);
    expect(world.calls[0]).toEqual({
      operationId: 'relay.pairing.start',
      input: { name: 'Ada phone' },
    });
    expect(operations(world.calls).slice(1)).toEqual([
      'relay.pairing.read',
      'relay.pairing.read',
      'relay.pairing.read',
      'relay.pairing.read',
    ]);
    expect(shownQr(world.stderr())).toBe(link);
    expect(world.stderr()).toContain(link);
    expect(world.stderr()).toContain(expiresAt);
    expect(world.stderr().split('Type this code on the phone: 042 817').length).toBe(2);
    expect(world.questions).toEqual([]);
    expect(lines(world.stdout())).toEqual([
      { kind: 'pairing-started', pairingId, expiresAt },
      { kind: 'paired', channelId },
    ]);
    expect(world.stdout()).not.toContain('042817');
    expect(world.stdout()).not.toContain(link);
  });

  it('tells the person each time the phone sends a wrong code, with the tries left, and reports the pairing that three wrong codes ended', async () => {
    const world = pairWith({
      pairingReads: [
        awaiting(3),
        awaiting(2),
        awaiting(1),
        { kind: 'ended', pairingId, reason: 'wrong_code' },
      ],
    });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(2);
    expect(world.stderr()).toContain('A phone did not prove the code, 2 tries left.');
    expect(world.stderr()).toContain('A phone did not prove the code, 1 try left.');
    expect(operations(world.calls)).not.toContain('relay.pairing.cancel');
    expect(lines(world.stdout()).at(-1)).toEqual({
      kind: 'pairing-ended',
      pairingId,
      reason: 'wrong_code',
    });
  });

  it('says that wrong codes ended the pairing when all three arrive between two reads', async () => {
    const world = pairWith({
      pairingReads: [awaiting(3), { kind: 'ended', pairingId, reason: 'wrong_code' }],
    });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(2);
    expect(world.stderr()).toContain(
      'A phone did not prove the code 3 times, so Stendar ended the pairing and stored no phone.',
    );
    expect(lines(world.stdout()).at(-1)).toEqual({
      kind: 'pairing-ended',
      pairingId,
      reason: 'wrong_code',
    });
  });

  it('warns about a wrong code the phone sent before the terminal first showed the code', async () => {
    const world = pairWith({
      pairingReads: [awaiting(2), { kind: 'ended', pairingId, reason: 'expired' }],
    });

    await world.run(pair);

    expect(world.stderr()).toContain('Type this code on the phone: 042 817');
    expect(world.stderr()).toContain('A phone did not prove the code, 2 tries left.');
  });

  it('waits while the daemon finishes the stored phone, then tells the person which phone to revoke when it stayed stored', async () => {
    const world = pairWith({
      pairingReads: [
        awaiting(3),
        { kind: 'finishing', pairingId, expiresAt },
        { kind: 'ended', pairingId, reason: 'phone_kept' },
      ],
    });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(2);
    expect(world.stderr()).toContain(
      'Run `stendar relay devices list` and revoke the phone named Ada phone.',
    );
    expect(lines(world.stdout()).at(-1)).toEqual({
      kind: 'pairing-ended',
      pairingId,
      reason: 'phone_kept',
    });
  });

  it('cancels the pairing and reports a malformed response when the daemon shows a code that is not six digits', async () => {
    const world = pairWith({ pairingReads: [{ ...awaiting(3), code: '42817' }] });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(3);
    expect(operations(world.calls).at(-1)).toBe('relay.pairing.cancel');
    expect(world.stderr()).not.toContain('Type this code on the phone');
    expect(lines(world.stdout()).at(-1)).toEqual({
      kind: 'command-failed',
      code: 'MALFORMED_RESPONSE',
    });
  });

  it.each(lostAnswers.map((answer) => ({ answer, code: answer.code })))(
    'reports a lost answer to relay.pairing.start as outcome-unknown that may still complete, names stendar relay status as the check, and exits 6',
    async ({ answer, code }) => {
      const write = 'relay.pairing.start';
      const world = pairWith({
        answers: { [write]: outcomeUnknownAt(answer, write, undefined, false) },
      });

      const exitCode = await world.run(pair);

      expect(exitCode).toBe(6);
      expect(operations(world.calls)).toEqual([write]);
      expect(lines(world.stdout()).at(-1)).toMatchObject({
        result: { kind: 'outcome-unknown', code, operationId: write },
      });
      expect(world.stderr()).toContain(lostAnswerStatement(answer, write));
      expect(world.stderr()).toContain('Check whether it took effect with: stendar relay status.');
    },
  );

  it('refuses before it opens a pairing when no terminal can show the code to type on the phone', async () => {
    const world = pairWith({ interactive: false });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(2);
    expect(world.calls).toEqual([]);
    expect(lines(world.stdout())).toEqual([
      { kind: 'command-failed', code: 'CONFIRMATION_REQUIRED' },
    ]);
  });

  it.each([
    ['expired', { kind: 'ended', pairingId, reason: 'expired' }],
    ['failed', { kind: 'ended', pairingId, reason: 'failed' }],
    ['replaced', { kind: 'ended', pairingId, reason: 'replaced' }],
  ])('reports a pairing that ended as %s while it waited', async (_reason, ended) => {
    const world = pairWith({ pairingReads: [ended] });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(2);
    expect(operations(world.calls)).toEqual(['relay.pairing.start', 'relay.pairing.read']);
    expect(lines(world.stdout()).at(-1)).toEqual({
      kind: 'pairing-ended',
      pairingId,
      reason: ended.reason,
    });
  });

  it('keeps reading past the pairing expiry while the daemon finishes a stored phone, and reports how it ended', async () => {
    const finishing = { kind: 'finishing', pairingId, expiresAt };
    const world = pairWith({
      pairingReads: [
        awaiting(3),
        ...Array.from({ length: 620 }, () => finishing),
        { kind: 'ended', pairingId, reason: 'phone_kept' },
      ],
    });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(2);
    expect(operations(world.calls)).not.toContain('relay.pairing.cancel');
    expect(world.stderr()).toContain('revoke the phone named Ada phone.');
    expect(lines(world.stdout()).at(-1)).toEqual({
      kind: 'pairing-ended',
      pairingId,
      reason: 'phone_kept',
    });
  });

  it('stops reading a minute after the pairing expiry when the daemon never finishes, and tells the person to check the stored phones', async () => {
    const finishing = { kind: 'finishing', pairingId, expiresAt };
    const world = pairWith({
      pairingReads: [awaiting(3), ...Array.from({ length: 1_000 }, () => finishing)],
      answers: { 'relay.pairing.cancel': { kind: 'not_open' } },
    });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(2);
    expect(world.now()).toBe(
      Date.parse(expiresAt) + 2 * RELAY_PAIRING_CONFIRM_HANDSHAKE_MILLISECONDS,
    );
    expect(lines(world.stdout()).at(-1)).toEqual({ kind: 'pairing-expired', cancelled: false });
    expect(world.stderr()).toContain(
      'The pairing link expired while Stendar was finishing the pairing. Waiting up to 1 minute',
    );
    expect(world.stderr()).toContain(
      'Run `stendar relay devices list`, and if it lists a phone named Ada phone that you did not pair, revoke it.',
    );
  });

  it('says nothing about finishing when the phone showed the code but the pairing simply expired', async () => {
    const world = pairWith({
      pairingReads: [
        ...Array.from({ length: 600 }, () => awaiting(3)),
        { kind: 'ended', pairingId, reason: 'expired' },
      ],
    });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(2);
    expect(lines(world.stdout()).at(-1)).toEqual({
      kind: 'pairing-ended',
      pairingId,
      reason: 'expired',
    });
    expect(world.stderr()).not.toContain('finishing');
    expect(world.stderr()).not.toContain('stendar relay devices list');
  });

  it('tells the person to check the stored phones when the daemon never finishes the pairing, even when the cancel then fails', async () => {
    const finishing = { kind: 'finishing', pairingId, expiresAt };
    const world = pairWith({
      pairingReads: [awaiting(3), ...Array.from({ length: 1_000 }, () => finishing)],
      answers: { 'relay.pairing.cancel': new Error('the daemon stopped answering') },
    });

    await expect(world.run(pair)).rejects.toThrow('the daemon stopped answering');

    expect(world.stderr()).toContain(
      'Run `stendar relay devices list`, and if it lists a phone named Ada phone that you did not pair, revoke it.',
    );
  });

  it('cancels the pairing when no phone joins before the code expires', async () => {
    const world = pairWith({});

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(2);
    expect(operations(world.calls).at(-1)).toBe('relay.pairing.cancel');
    expect(lines(world.stdout()).at(-1)).toEqual({ kind: 'pairing-expired', cancelled: true });
    expect(world.events.filter((event) => event.startsWith('pause:')).length).toBeGreaterThan(0);
  });

  it('prints a refused start, such as a relay that is off, and never shows a link', async () => {
    const world = pairWith({ answers: { 'relay.pairing.start': { kind: 'relay_disabled' } } });

    const exitCode = await world.run(pair);

    expect(exitCode).toBe(2);
    expect(operations(world.calls)).toEqual(['relay.pairing.start']);
    expect(lines(world.stdout())).toEqual([{ kind: 'relay_disabled' }]);
  });

  it('shows a QR code of the longest link that a pairing start may answer, on a terminal wide enough for it', async () => {
    const prefix = 'https://relay.example.test/#';
    const longest = `${prefix}${'P'.repeat(PAIRING_LINK_MAXIMUM_LENGTH - prefix.length)}`;
    const world = pairWith({
      answers: { 'relay.pairing.start': { ...started, link: longest } },
      pairingReads: [paired],
      terminalColumns: 400,
    });

    expect(await world.run(pair)).toBe(0);
    expect(shownQr(world.stderr())).toBe(longest);
  });

  it('shows only the link when stderr is not a terminal wide enough for the QR code', async () => {
    const world = pairWith({
      pairingReads: [paired],
      terminalColumns: undefined,
    });

    expect(await world.run(pair)).toBe(0);
    expect(shownQr(world.stderr())).toBeUndefined();
    expect(world.stderr()).toContain(link);
  });
});

describe('stendar relay enable, disable and status', () => {
  const enabled = {
    kind: 'enabled',
    relay: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
  };

  it('turns the relay on at the address of a user-operated relay with the shared secret read from its descriptor, and prints no secret', async () => {
    const world = relayWorld({ answers: { 'relay.enable': enabled } });

    const exitCode = await world.run({
      kind: 'relay-enable',
      relay: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
      admission: { kind: 'read', fd: 6 },
    });

    expect(exitCode).toBe(0);
    expect(world.admissionReads).toEqual([{ fd: 6, kind: 'shared-secret' }]);
    expect(world.calls).toEqual([
      {
        operationId: 'relay.enable',
        input: {
          relay: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
          admission: sharedSecret,
        },
      },
    ]);
    expect(world.stdout()).not.toContain(sharedSecret);
    expect(world.stderr()).not.toContain(sharedSecret);
    expect(lines(world.stdout())).toEqual([enabled]);
  });

  it('turns the Stendar-operated relay on with no admission token, reading no secret', async () => {
    const world = relayWorld({ answers: { 'relay.enable': enabled } });

    expect(
      await world.run({
        kind: 'relay-enable',
        relay: { kind: 'stendar-operated' },
        admission: { kind: 'none' },
      }),
    ).toBe(0);
    expect(world.admissionReads).toEqual([]);
    expect(world.calls).toEqual([
      { operationId: 'relay.enable', input: { relay: { kind: 'stendar-operated' } } },
    ]);
  });

  it('tells the person on stderr who operates the Stendar-operated relay, what it sees, and that using it accepts the Terms, and still turns it on', async () => {
    const world = relayWorld({ answers: { 'relay.enable': enabled } });

    expect(
      await world.run({
        kind: 'relay-enable',
        relay: { kind: 'stendar-operated' },
        admission: { kind: 'none' },
      }),
    ).toBe(0);

    expect(world.stderr()).toContain('Stendar Corp. operates the Stendar-operated Relay.');
    expect(world.stderr()).toContain('IP addresses');
    expect(world.stderr()).toContain('cannot decrypt');
    expect(world.stderr()).toContain(
      'Using the Stendar-operated Relay accepts the Terms: https://stendar.com/legal/terms',
    );
    expect(world.stderr()).toContain('https://stendar.com/legal/privacy');
    expect(world.stdout()).not.toContain('stendar.com/legal');
    expect(lines(world.stdout())).toEqual([enabled]);
  });

  it('shows no Stendar-operated relay notice for a user-operated relay', async () => {
    const world = relayWorld({ answers: { 'relay.enable': enabled } });

    await world.run({
      kind: 'relay-enable',
      relay: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
      admission: { kind: 'none' },
    });

    expect(world.stderr()).not.toContain('Stendar-operated Relay');
  });

  it('asks for the hosted admission token by its own name, and turns nothing on when it cannot be read', async () => {
    const world = relayWorld({ admissionRead: 'rejected' });

    const exitCode = await world.run({
      kind: 'relay-enable',
      relay: { kind: 'stendar-operated' },
      admission: { kind: 'read', fd: undefined },
    });

    expect(exitCode).toBe(2);
    expect(world.admissionReads).toEqual([{ fd: undefined, kind: 'admission-token' }]);
    expect(world.calls).toEqual([]);
    expect(lines(world.stdout())).toEqual([
      { kind: 'command-failed', code: 'ADMISSION_UNREADABLE' },
    ]);
  });

  it('turns the relay off and prints the result', async () => {
    const world = relayWorld({ answers: { 'relay.disable': { kind: 'disabled' } } });

    expect(await world.run({ kind: 'relay-disable' })).toBe(0);
    expect(lines(world.stdout())).toEqual([{ kind: 'disabled' }]);
  });

  it('prints the relay address, whether it is connected, and the last contact of each phone', async () => {
    const status = {
      kind: 'status',
      relay: {
        state: 'enabled',
        endpoint: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
        connection: 'connected',
        admission: 'held',
        lastRefusal: { code: 'ADMISSION_REFUSED', at: '2026-11-23T12:00:30.000Z' },
      },
      phones: [
        {
          channelId,
          name: 'Ada phone',
          lastContactAt: '2026-11-23T12:01:00.000Z',
          connected: true,
        },
      ],
    };
    const world = relayWorld({ answers: { 'relay.status.read': status } });

    expect(await world.run({ kind: 'relay-status' })).toBe(0);
    expect(lines(world.stdout())).toEqual([status]);
  });
});

const pageRoot = 'https://relay.example.test/';
const servedFiles: Readonly<Record<string, string>> = {
  'index.html': '<!doctype html><title>Stendar</title>',
  'page.js': 'export {};',
  'service-worker.js': 'self;',
  'page.css': 'body{}',
  'manifest.webmanifest': '{}',
  'licenses.txt': 'AGPL-3.0-only',
};
const hex = (text: string): string => createHash('sha256').update(text).digest('hex');
const pageSha256 = (files: Readonly<Record<string, string>>): string =>
  hex(
    Object.keys(files)
      .sort()
      .map((name) => `${hex(files[name] ?? '')}  ./${name}\n`)
      .join(''),
  );
const served = (files: Readonly<Record<string, string>>): Record<string, PageFileRead> =>
  Object.fromEntries(
    Object.entries(files).map(([name, text]) => [
      `${pageRoot}${name}`,
      { kind: 'read' as const, bytes: new TextEncoder().encode(text) },
    ]),
  );
const enabledStatus = {
  kind: 'status',
  relay: {
    state: 'enabled',
    endpoint: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
    connection: 'connected',
    admission: 'none',
    lastRefusal: null,
  },
  phones: [],
};

describe('stendar relay check-page', () => {
  it('reads every page file beside the relay address and reports a match with the SHA-256 that sha256sum gives for the page', async () => {
    const world = relayWorld({
      answers: { 'relay.status.read': enabledStatus },
      expectedPhonePage: { kind: 'expected', sha256: pageSha256(servedFiles) },
      servedPage: served(servedFiles),
    });

    expect(await world.run({ kind: 'relay-check-page' })).toBe(0);
    expect({
      fetched: [...world.fetched].sort(),
      output: lines(world.stdout()),
      stderr: world.stderr(),
    }).toEqual({
      fetched: Object.keys(servedFiles)
        .map((name) => `${pageRoot}${name}`)
        .sort(),
      output: [
        {
          kind: 'page-check',
          check: { kind: 'match', page: pageRoot, sha256: pageSha256(servedFiles) },
        },
      ],
      stderr: `The phone page at ${pageRoot} matches the page this Stendar expects.\n`,
    });
  });

  it('reports a changed page with both hashes, tells the person not to approve from the phone, and exits 2', async () => {
    const changed = { ...servedFiles, 'page.js': 'sendCodeElsewhere();' };
    const world = relayWorld({
      answers: { 'relay.status.read': enabledStatus },
      expectedPhonePage: { kind: 'expected', sha256: pageSha256(servedFiles) },
      servedPage: served(changed),
    });

    expect(await world.run({ kind: 'relay-check-page' })).toBe(2);
    expect(lines(world.stdout())).toEqual([
      {
        kind: 'page-check',
        check: {
          kind: 'changed',
          page: pageRoot,
          expected: pageSha256(servedFiles),
          served: pageSha256(changed),
        },
      },
    ]);
    expect(world.stderr()).toContain('Do not approve from the phone');
  });

  it('names the file it could not read, compares nothing, and exits 4', async () => {
    const { 'licenses.txt': _missing, ...withoutLicences } = servedFiles;
    const world = relayWorld({
      answers: { 'relay.status.read': enabledStatus },
      expectedPhonePage: { kind: 'expected', sha256: pageSha256(servedFiles) },
      servedPage: served(withoutLicences),
    });

    expect(await world.run({ kind: 'relay-check-page' })).toBe(4);
    expect(lines(world.stdout())).toEqual([
      {
        kind: 'page-check',
        check: { kind: 'unreachable', page: pageRoot, file: 'licenses.txt', reason: 'status_404' },
      },
    ]);
  });

  it('prints the served SHA-256 for the person to compare when the build records no expected page', async () => {
    const world = relayWorld({
      answers: { 'relay.status.read': enabledStatus },
      servedPage: served(servedFiles),
    });

    expect(await world.run({ kind: 'relay-check-page' })).toBe(0);
    expect(lines(world.stdout())).toEqual([
      {
        kind: 'page-check',
        check: { kind: 'no-expected-hash', page: pageRoot, served: pageSha256(servedFiles) },
      },
    ]);
  });

  it('fetches nothing while the relay is off and exits 2', async () => {
    const world = relayWorld({
      answers: {
        'relay.status.read': { kind: 'status', relay: { state: 'disabled' }, phones: [] },
      },
      expectedPhonePage: { kind: 'expected', sha256: pageSha256(servedFiles) },
    });

    expect(await world.run({ kind: 'relay-check-page' })).toBe(2);
    expect({ fetched: world.fetched, output: lines(world.stdout()) }).toEqual({
      fetched: [],
      output: [{ kind: 'command-failed', code: 'RELAY_DISABLED' }],
    });
  });
});

describe('stendar relay devices', () => {
  const phone = {
    channelId,
    channelKind: 'paired-phone',
    state: 'active',
    version: 2,
    name: 'Ada phone',
    createdAt: '2026-11-23T12:00:00.000Z',
    lastContactAt: null,
    passkeyRegistered: false,
    decisionSettings: { kind: 'notify' },
  };

  it('lists only the paired phones among the messaging channels', async () => {
    const world = relayWorld({
      answers: {
        'messaging.channels.read': {
          kind: 'channels',
          channels: [
            { channelId: `mch_${'c'.repeat(32)}`, channelKind: 'telegram', state: 'active' },
            phone,
          ],
        },
      },
    });

    expect(await world.run({ kind: 'relay-devices-list' })).toBe(0);
    expect(lines(world.stdout())).toEqual([{ kind: 'devices', devices: [phone] }]);
  });

  it('renames and revokes a phone by its channel ID', async () => {
    const changed = { kind: 'changed', channelId, version: 3 };
    const world = relayWorld({
      answers: { 'relay.device.rename': changed, 'relay.device.revoke': changed },
    });

    expect(await world.run({ kind: 'relay-devices-rename', channelId, name: 'Work phone' })).toBe(
      0,
    );
    expect(await world.run({ kind: 'relay-devices-revoke', channelId })).toBe(0);
    expect(world.calls).toEqual([
      { operationId: 'relay.device.rename', input: { channelId, name: 'Work phone' } },
      { operationId: 'relay.device.revoke', input: { channelId } },
    ]);
  });

  it('exits with the refusal code when the phone is not active', async () => {
    const world = relayWorld({ answers: { 'relay.device.revoke': { kind: 'not_active' } } });

    expect(await world.run({ kind: 'relay-devices-revoke', channelId })).toBe(2);
    expect(lines(world.stdout())).toEqual([{ kind: 'not_active' }]);
  });
});

const phoneDecisions = (
  settings: Parameters<typeof decisionsCommand>[0],
  options: {
    readonly answer?: ConsentOutcome;
    readonly interactive?: boolean;
    readonly acceptWeakness?: boolean;
    readonly state?: string;
    readonly current?: unknown;
    readonly changed?: unknown;
  } = {},
) => {
  const world = relayWorld({
    ...(options.answer === undefined ? {} : { answer: options.answer }),
    ...(options.interactive === undefined ? {} : { interactive: options.interactive }),
    answers: {
      'messaging.channels.read': {
        kind: 'channels',
        channels: [
          {
            channelId,
            channelKind: 'paired-phone',
            state: options.state ?? 'active',
            name: 'Ada phone',
            version: 4,
            decisionSettings: options.current ?? { kind: 'notify' },
          },
        ],
      },
      'messaging.channel.decision-settings.change': options.changed ?? {
        kind: 'changed',
        channelId,
        version: 5,
      },
      'messaging.channel.decision-settings.reduce': { kind: 'changed', channelId, version: 5 },
    },
  });
  return {
    world,
    run: () =>
      world.run(decisionsCommand(settings, { acceptWeakness: options.acceptWeakness ?? false })),
  };
};

const decisionsCommand = (
  settings: MessagingDecisionSettings,
  options: { readonly acceptWeakness: boolean },
): RelayCommand => ({
  kind: 'relay-devices-decisions',
  channelId,
  settings,
  acceptWeakness: options.acceptWeakness,
  confirmedNoLimit: new Set(),
});

const approveUpTo = (amount: string): MessagingDecisionSettings =>
  MessagingDecisionSettingsSchema.parse({
    kind: 'approve_and_reject',
    cap: { kind: 'bounded', amount },
  });

describe('stendar relay devices decisions', () => {
  it("turns a phone's approvals on behind the phone weakness statement and a fresh signed challenge", async () => {
    const asked = phoneDecisions(approveUpTo('100'), { answer: 'confirmed' });

    expect(await asked.run()).toBe(0);
    expect(asked.world.questions.join(' ')).toContain(
      'a relay host that serves a hostile page can register its own and approve up to the cap',
    );
    expect(asked.world.questions.join(' ')).toContain(
      'Approvals from this phone are limited to 100 USD worst-case notional per action.',
    );
    expect(asked.world.questions.join(' ')).not.toContain('Telegram');
    expect(asked.world.challenges.map((entry) => entry.operation)).toEqual([
      'messaging.channel.decision-settings.change',
    ]);
    expect(asked.world.calls.at(-1)).toEqual({
      operationId: 'messaging.channel.decision-settings.change',
      input: {
        channelId,
        expectedVersion: 4,
        settings: approveUpTo('100'),
        weaknessRevision: 1,
        challengeId: 'challenge-1',
        signature: 'signed-challenge-1-messaging.channel.decision-settings.change',
      },
    });
    expect(lines(asked.world.stdout())).toEqual([{ kind: 'changed', channelId, version: 5 }]);
  });

  it('changes nothing when the person turns the statement down', async () => {
    const asked = phoneDecisions(approveUpTo('100'), { answer: 'declined' });

    expect(await asked.run()).toBe(2);
    expect(lines(asked.world.stdout())).toEqual([{ kind: 'declined' }]);
    expect(operations(asked.world.calls)).toEqual(['messaging.channels.read']);
  });

  it('refuses to accept the statement for the person when no terminal can show it', async () => {
    const asked = phoneDecisions(approveUpTo('100'), { interactive: false });

    expect(await asked.run()).toBe(2);
    expect(asked.world.stderr()).toContain('Phone decisions are weaker than the CLI.');
    expect(lines(asked.world.stdout())).toEqual([
      { kind: 'command-failed', code: 'WEAKNESS_CONFIRMATION_REQUIRED' },
    ]);
    expect(operations(asked.world.calls)).toEqual(['messaging.channels.read']);
  });

  it('lowers a phone back to notify through the reduce operation, with no statement to accept', async () => {
    const asked = phoneDecisions(
      { kind: 'notify' },
      { current: { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '100' } } },
    );

    expect(await asked.run()).toBe(0);
    expect(asked.world.questions).toEqual([]);
    expect(operations(asked.world.calls)).toEqual([
      'messaging.channels.read',
      'messaging.channel.decision-settings.reduce',
    ]);
  });

  it('changes nothing when that channel is no active phone of this Stendar', async () => {
    const asked = phoneDecisions(approveUpTo('100'), { state: 'disconnected' });

    expect(await asked.run()).toBe(2);
    expect(lines(asked.world.stdout())).toEqual([
      { kind: 'command-failed', code: 'NO_ACTIVE_PHONE' },
    ]);
    expect(operations(asked.world.calls)).toEqual(['messaging.channels.read']);
  });
});

const parsed = (argv: readonly string[]) => {
  const commands: { readonly command: RelayCommand; readonly secretFd?: number | undefined }[] = [];
  const program = new Command();
  program.exitOverride();
  const bind: CuratedBinder<RelayCommand> = (command, prepare) => {
    command.action((...args: unknown[]) => {
      commands.push(prepare(...args));
    });
  };
  registerRelayCommands(program, bind, bind);
  return { program, commands, parse: () => program.parseAsync([...argv], { from: 'user' }) };
};

describe('stendar relay command line', () => {
  it.each([
    [
      ['relay', 'enable', '--url', 'wss://relay.example.test/relay', '--secret-fd', '3'],
      {
        kind: 'relay-enable',
        relay: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
        admission: { kind: 'none' },
      },
    ],
    [
      ['relay', 'enable', '--url', 'ws://127.0.0.1:4100/relay', '--shared-secret-fd', '6'],
      {
        kind: 'relay-enable',
        relay: { kind: 'user-operated', url: 'ws://127.0.0.1:4100/relay' },
        admission: { kind: 'read', fd: 6 },
      },
    ],
    [
      ['relay', 'enable', '--url', 'wss://relay.example.test/relay', '--shared-secret'],
      {
        kind: 'relay-enable',
        relay: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
        admission: { kind: 'read', fd: undefined },
      },
    ],
    [
      ['relay', 'enable', '--url', 'wss://Relay.Example.test'],
      {
        kind: 'relay-enable',
        relay: { kind: 'user-operated', url: 'wss://relay.example.test/' },
        admission: { kind: 'none' },
      },
    ],
    [
      ['relay', 'enable', '--hosted', '--admission-token-fd', '7'],
      {
        kind: 'relay-enable',
        relay: { kind: 'stendar-operated' },
        admission: { kind: 'read', fd: 7 },
      },
    ],
    [['relay', 'disable'], { kind: 'relay-disable' }],
    [['relay', 'status'], { kind: 'relay-status' }],
    [['relay', 'check-page'], { kind: 'relay-check-page' }],
    [['relay', 'pair'], { kind: 'relay-pair', name: 'Phone' }],
    [['relay', 'pair', '--name', 'Ada phone'], { kind: 'relay-pair', name: 'Ada phone' }],
    [['relay', 'devices', 'list'], { kind: 'relay-devices-list' }],
    [
      ['relay', 'devices', 'rename', channelId, 'Work phone'],
      { kind: 'relay-devices-rename', channelId, name: 'Work phone' },
    ],
    [['relay', 'devices', 'revoke', channelId], { kind: 'relay-devices-revoke', channelId }],
    [
      [
        'relay',
        'devices',
        'decisions',
        channelId,
        '--mode',
        'approve-and-reject',
        '--cap',
        '100',
        '--accept-weakness',
      ],
      {
        kind: 'relay-devices-decisions',
        channelId,
        settings: { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '100' } },
        acceptWeakness: true,
        confirmedNoLimit: new Set(),
      },
    ],
    [
      ['relay', 'devices', 'decisions', channelId, '--mode', 'reject'],
      {
        kind: 'relay-devices-decisions',
        channelId,
        settings: { kind: 'reject' },
        acceptWeakness: false,
        confirmedNoLimit: new Set(),
      },
    ],
  ] as const)('parses %j', async (argv, command) => {
    const world = parsed(argv);
    await world.parse();
    expect(world.commands.map((entry) => entry.command)).toEqual([command]);
  });

  it('passes --secret-fd through as the login passphrase descriptor', async () => {
    const world = parsed(['relay', 'status', '--secret-fd', '3']);
    await world.parse();
    expect(world.commands[0]?.secretFd).toBe(3);
  });

  it.each([
    [['relay', 'enable'], '--url or --hosted'],
    [
      ['relay', 'enable', '--hosted', '--url', 'wss://relay.example.test/relay'],
      '--url or --hosted',
    ],
    [['relay', 'enable', '--url', 'https://relay.example.test/relay'], 'wss:'],
    [['relay', 'enable', '--url', 'wss://user:pass@relay.example.test/relay'], 'wss:'],
    [['relay', 'enable', '--hosted', '--shared-secret-fd', '6'], '--shared-secret'],
    [
      ['relay', 'enable', '--url', 'wss://relay.example.test/relay', '--admission-token'],
      '--admission-token',
    ],
    [
      [
        'relay',
        'enable',
        '--url',
        'wss://relay.example.test/relay',
        '--shared-secret-fd',
        '3',
        '--secret-fd',
        '3',
      ],
      'different descriptors',
    ],
    [['relay', 'pair', '--name', ''], '--name'],
    [['relay', 'devices', 'revoke', 'not-a-channel'], 'channel ID'],
  ] as const)('refuses %j before it connects', async (argv, message) => {
    const world = parsed(argv);
    const failure = await world.parse().then(
      () => undefined,
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    );
    expect(failure).toContain(message);
    expect(world.commands).toEqual([]);
  });
});

describe('stendar relay without a human session', () => {
  it.each([
    [['relay', 'pair']],
    [['relay', 'enable', '--hosted']],
    [['relay', 'status']],
    [['relay', 'devices', 'list']],
  ])('refuses %j with exit 2 when no human is enrolled, before it reads a secret', async (argv) => {
    const home = await mkdtemp(join(tmpdir(), 'stendar-relay-unenrolled-'));
    const output = capture();
    const errors = capture();
    let exitCode = 0;
    const descriptorReads: number[] = [];
    try {
      const program = new Command();
      program.exitOverride();
      registerCuratedCommands(program, {
        stdin: process.stdin,
        stdout: output.stream,
        stderr: errors.stream,
        env: { HOME: home },
        platform: 'linux',
        stdinIsTTY: false,
        readFileDescriptor: ({ fd }) => {
          descriptorReads.push(fd);
          return Buffer.alloc(0);
        },
        setExitCode: (code) => {
          exitCode = code;
        },
        exitCode: () => exitCode,
      });
      await program.parseAsync([...argv], { from: 'user' });
    } finally {
      await rm(home, { recursive: true, force: true });
    }

    expect(exitCode).toBe(2);
    expect(JSON.parse(output.value())).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'REJECTED',
        message: 'enrolled human unavailable',
      }),
    );
    expect(descriptorReads).toEqual([]);
  });
});
