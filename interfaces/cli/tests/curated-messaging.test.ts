import { PassThrough, Writable } from 'node:stream';
import { Command } from 'commander';
import { Effect } from 'effect';
import { assert, describe, expect, it } from 'vitest';
import type { ConsentOutcome } from '../src/integration/consent-prompt.js';
import {
  MessagingChannelIdSchema,
  MessagingDecisionSettingsSchema,
  messagingDecisionSettingsMaterial,
  type MessagingDecisionSettings,
} from '@stendar/control/authority/messaging';
import { Secret } from '@stendar/control/resources';
import { exitingOnTermination } from '@stendar/control/resources/termination';
import { messagingRuntime, relayRuntime } from '../src/integration/curated.js';
import { markerGate, markerNotice } from '../src/integration/login-passphrase.js';
import type { NoLimitField } from '../src/integration/no-limit-confirmation.js';
import type { TermsText } from '../src/integration/terminal-terms.js';
import type { SecretInputStream } from '../src/integration/secret-input.js';
import {
  promptedTerminal,
  PromptedTerminal,
  StuckTerminal,
  terminalTooSmallText,
  terminalWritten,
  UnreadableTerminal,
  written,
} from './passphrase-terminal-harness.js';
import {
  ClientProtocolError,
  ClientProtocolTransportNotSent,
  OUTCOME_UNKNOWN_PROTOCOL_CODES,
  type ProtocolErrorCode,
} from '@stendar/client-protocol';
import type { IntegrationRuntime } from '../src/integration/execute.js';
import type { CuratedBinder } from '../src/integration/curated-support.js';
import { failureEnvelope } from './failure-envelope.js';
import {
  checkWith,
  expectOutcomeUnknown,
  transportLostAfterWrite,
  outcomeUnknownAt,
  postHandlerAnswers,
} from './outcome-unknown.js';
import { beginChange, InvocationOutcomeUnknown } from '../src/integration/outcome-unknown.js';
import {
  registerMessagingCommands,
  runMessagingCommand,
  type MessagingCommand,
  type MessagingConnection,
  type MessagingConsentStep,
} from '../src/integration/curated-messaging.js';
import { matching } from '../../../tests/matchers.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const channelId = `mch_${'c'.repeat(32)}`;
const startCode = 'AbCdEfGhIjKlMnOpQrStUv';
const botToken = `7000001:AAH${'q'.repeat(32)}`;
const platformUserId = 4_200_001;
const startedAt = Date.parse('2026-10-25T12:00:00.000Z');

const started = {
  kind: 'started',
  channelId,
  version: 1,
  botUsername: 'stendar_test_bot',
  startCode,
  startCodeExpiresAt: '2026-10-25T12:10:00.000Z',
};

const awaitingConfirmation = {
  kind: 'channels',
  channels: [
    {
      channelId,
      channelKind: 'telegram',
      state: 'awaiting_confirmation',
      version: 2,
      lastSuccessfulPollAt: '2026-10-25T12:00:05.000Z',
      pendingAccount: { platformUserId, displayName: 'Ada Lovelace' },
    },
  ],
};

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

const integrationRuntime = (input: {
  readonly stdin: SecretInputStream;
  readonly stdout?: Writable;
  readonly stderr: Writable;
  readonly stdinIsTTY: boolean;
  readonly descriptorReads: number[];
  readonly readFileDescriptor?: IntegrationRuntime['readFileDescriptor'];
}): IntegrationRuntime => ({
  stdin: input.stdin,
  stdout: input.stdout ?? capture().stream,
  stderr: input.stderr,
  env: {},
  platform: 'linux',
  stdinIsTTY: input.stdinIsTTY,
  readFileDescriptor:
    input.readFileDescriptor ??
    (({ fd }) => {
      input.descriptorReads.push(fd);
      return Buffer.from(`${botToken}\n`);
    }),
  setExitCode: () => undefined,
  exitCode: () => 0,
});

interface World {
  readonly calls: { readonly operationId: string; readonly input: unknown }[];
  readonly challenges: {
    readonly operation: string;
    readonly materialVersions: Readonly<Record<string, number>>;
  }[];
  readonly events: string[];
  readonly tokenReads: (number | undefined)[];
  readonly questions: string[];
}

const activeChannel = (decisionSettings: unknown) => ({
  kind: 'channels',
  channels: [
    {
      channelId,
      channelKind: 'telegram',
      state: 'active',
      version: 4,
      lastSuccessfulPollAt: '2026-10-25T12:00:05.000Z',
      decisionSettings,
      pendingAccount: null,
      credentialReplaceRequestId: null,
    },
  ],
});

const asConnectionAnswers = (answer: Error, operationId: string): unknown => {
  const sent = beginChange({ operationId }, () => undefined);
  sent.answered();
  return sent.lostAfter(answer) ?? answer;
};

const destroyedSocketReply = () =>
  new ClientProtocolError({
    status: 0,
    code: 'MALFORMED_RESPONSE',
    message: 'protocol response did not contain HTTP framing',
  });

const listenerPostHandlerErrors = [
  { code: 'MALFORMED_RESPONSE', status: 500 },
  { code: 'REQUEST_TIMEOUT', status: 503 },
] as const satisfies readonly { readonly code: ProtocolErrorCode; readonly status: number }[];

const postHandlerProtocolErrors = [
  ...new Set<ProtocolErrorCode>([
    ...listenerPostHandlerErrors.map(({ code }) => code),
    ...OUTCOME_UNKNOWN_PROTOCOL_CODES,
  ]),
].map((code) => {
  const listenerError = listenerPostHandlerErrors.find((error) => error.code === code);
  if (listenerError === undefined) {
    throw new Error(`outcome-unknown protocol code ${code} has no listener status in this test`);
  }
  return { code, status: listenerError.status };
});

const outcomeUnknownReply =
  (error: (typeof postHandlerProtocolErrors)[number]) => (operationId: string) =>
    new InvocationOutcomeUnknown({
      answer: new ClientProtocolError({
        status: error.status,
        code: error.code,
        message: 'the request may have been handled before the daemon answered',
        origin: 'daemon',
      }),
      operationId,
      idempotencyKey: undefined,
      recoverable: false,
    });

const lostAnswerCode = (
  operationId: string,
  lostReply: ((operationId: string) => Error) | undefined,
): string => {
  const answer = lostReply?.(operationId) ?? destroyedSocketReply();
  assert(
    answer instanceof ClientProtocolError || answer instanceof InvocationOutcomeUnknown,
    'a lost reply in these tests is a protocol answer',
  );
  return answer.code;
};

type LostAnswerLead = (operationId: string) => string;

const daemonAnswered =
  (code: ProtocolErrorCode): LostAnswerLead =>
  (operationId) =>
    `The daemon answered ${code} after it may have started ${operationId}`;

const noValidAnswer: LostAnswerLead = (operationId) =>
  `Stendar did not get a valid answer to ${operationId}`;

const droppedConnection = {
  reply: 'a dropped connection',
  lostReply: undefined,
  lead: noValidAnswer,
};

const unconfirmedReport = (operationId: string, lead: LostAnswerLead): string =>
  `${lead(operationId)}, so the change may still complete. Check whether it took effect with: stendar messaging status.`;

const lastLine = (stdout: string): unknown => JSON.parse(stdout.trim().split('\n').at(-1) ?? '');

const requestIdOfCall = (index: number): string => `req_${String(index + 1).padStart(32, '0')}`;

const unconfirmedLine = (
  world: World,
  kind: 'replace-unconfirmed' | 'disconnect-unconfirmed',
  channel: unknown,
  operationId: string,
  lostReply: ((operationId: string) => Error) | undefined,
) => {
  return {
    requestId: requestIdOfCall(world.calls.findIndex((call) => call.operationId === operationId)),
    result: {
      kind,
      channel,
      operationId,
      code: lostAnswerCode(operationId, lostReply),
    },
  };
};

const postHandlerReplies = postHandlerProtocolErrors.flatMap((error) => [
  {
    reply: `a daemon ${String(error.status)} ${error.code}`,
    lostReply: outcomeUnknownReply(error),
    lead: daemonAnswered(error.code),
  },
]);

const messagingWorld = (options: {
  readonly connectResult?: unknown;
  readonly settingsResult?: unknown;
  readonly readResult?: unknown;
  readonly readByIdResult?: Readonly<Record<string, unknown>> | ((world: World) => unknown);
  readonly replaceResult?: unknown;
  readonly disconnectResult?: unknown;
  readonly dropReplyOf?: string;
  readonly lostReply?: ((operationId: string) => Error) | undefined;
  readonly lastRequestId?: string;
  readonly refuseReplyOf?: string;
  readonly followReadFails?: boolean;
  readonly waitFails?: boolean;
  readonly changesAfterWaits?: number;
  readonly answer?: boolean;
  readonly interactive?: boolean;
  readonly tokenRead?: 'secret' | 'rejected';
  readonly clockStepMilliseconds?: number;
  readonly waitResult?: unknown;
  readonly confirm?: (question: TermsText) => Effect.Effect<ConsentOutcome>;
  readonly typedPhrase?: string;
}) => {
  const world: World = { calls: [], challenges: [], events: [], tokenReads: [], questions: [] };
  const stdout = capture();
  const stderr = capture();
  let waits = 0;
  let now = startedAt;
  let lastSent: string | undefined;
  const connection: MessagingConnection = {
    session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
    lastRequestId: () => options.lastRequestId ?? lastSent,
    client: unusedClient,
    capabilities: async () => ({ kind: 'capabilities' }),
    beginFreshChallenge: async (operation, materialVersions) => {
      world.challenges.push({ operation, materialVersions });
      world.events.push(`challenge:${operation}`);
      return { kind: 'challenge', challengeId: 'challenge-1', challenge: 'AAAA' };
    },
    decisionSignature: (input) => `signed-${input.challengeId}-${input.operation}`,
    reply: withoutReplies,
    sessionProof: () => {
      throw new Error('messaging connect never builds a session proof');
    },
    invoke: async (operationId, input) => {
      lastSent = requestIdOfCall(world.calls.length);
      world.calls.push({ operationId, input });
      world.events.push(`invoke:${operationId}`);
      if (operationId === options.dropReplyOf) {
        throw asConnectionAnswers(
          options.lostReply?.(operationId) ?? destroyedSocketReply(),
          operationId,
        );
      }
      if (operationId === options.refuseReplyOf) {
        throw new ClientProtocolError({
          status: 409,
          code: 'RATE_LIMITED',
          message: 'request rate limit exceeded',
        });
      }
      if (
        options.followReadFails === true &&
        operationId === 'messaging.channels.read' &&
        typeof input === 'object' &&
        input !== null &&
        'channelId' in input
      ) {
        throw new Error('connect ECONNREFUSED');
      }
      switch (operationId) {
        case 'messaging.channel.connect':
          return options.connectResult ?? started;
        case 'messaging.channels.read':
          if (typeof input === 'object' && input !== null && 'channelId' in input) {
            const byId =
              typeof options.readByIdResult === 'function'
                ? options.readByIdResult(world)
                : options.readByIdResult;
            if (byId !== undefined) return byId;
          }
          return options.readResult ?? awaitingConfirmation;
        case 'messaging.channel.credential.replace':
          return (
            options.replaceResult ?? {
              kind: 'replaced',
              channelId,
              version: 5,
              previousTokenRevoked: true,
            }
          );
        case 'messaging.channel.disconnect':
          return options.disconnectResult ?? { kind: 'disconnected', channelId, version: 5 };
        case 'messaging.channel.confirm':
          return { kind: 'confirmed', channelId, version: 3 };
        case 'messaging.channel.cancel':
          return { kind: 'cancelled', channelId, version: 3 };
        case 'messaging.channel.decision-settings.change':
        case 'messaging.channel.decision-settings.reduce':
          return options.settingsResult ?? { kind: 'changed', channelId, version: 5 };
        default:
          throw new Error(`unexpected operation ${operationId}`);
      }
    },
    wait: async (input) => {
      lastSent = `req_${'f'.repeat(32)}`;
      world.events.push(
        `wait:${input.recordType}:${input.recordId}:${String(input.lastObservedVersion)}`,
      );
      waits += 1;
      if (options.waitFails === true) throw new Error('connect ECONNREFUSED');
      now += options.clockStepMilliseconds ?? 1_000;
      if (options.waitResult !== undefined) return options.waitResult;
      const changed = waits > (options.changesAfterWaits ?? 1);
      return changed
        ? { kind: 'record-changed', version: { value: input.lastObservedVersion + 1 } }
        : { kind: 'record-unchanged', version: { value: input.lastObservedVersion } };
    },
  };
  const runtime = {
    stdout: {
      write: (text: string) => {
        world.events.push(`stdout:${text.trim()}`);
        return stdout.stream.write(text);
      },
    },
    stderr: new Writable({
      write(chunk, _encoding, done) {
        world.events.push(`stderr:${String(chunk).trim()}`);
        stderr.stream.write(chunk);
        done();
      },
    }),
    connection,
    interactive: options.interactive ?? false,
    now: () => now,
    lostReplyFollowMilliseconds: 5_000,
    pause: (milliseconds: number) =>
      Effect.sync(() => {
        world.events.push(`pause:${String(milliseconds)}`);
        now += milliseconds;
      }),
    readBotToken: (fd: number | undefined) =>
      Effect.sync(() => {
        world.tokenReads.push(fd);
        return options.tokenRead === 'rejected'
          ? { kind: 'rejected' as const, message: 'The secret descriptor could not be read.' }
          : Secret.fromText(botToken);
      }),
    confirmSteps: (steps: readonly MessagingConsentStep[]) =>
      Effect.gen(function* () {
        for (const step of steps) {
          if (step.kind === 'yes-no') {
            world.questions.push(step.prompt);
            const answered = yield* (
              options.confirm?.(step.prompt) ??
                Effect.succeed<ConsentOutcome>(options.answer === true ? 'confirmed' : 'declined')
            );
            if (answered !== 'confirmed') return answered;
          } else {
            world.questions.push(`phrase:${step.phrase}`);
            if (options.typedPhrase !== step.phrase) return 'declined' as const;
          }
        }
        return 'confirmed' as const;
      }),
  };
  return {
    world,
    connection,
    run: (command: MessagingCommand) =>
      Effect.runPromise(exitingOnTermination(runMessagingCommand(command, runtime))),
    stdout: stdout.value,
    stderr: stderr.value,
  };
};

const connectCommand = (confirmAccount?: number): MessagingCommand => ({
  kind: 'messaging-telegram-connect',
  botTokenFd: 5,
  confirmAccount,
});

const operations = (world: World) => world.calls.map((call) => call.operationId);

const sentReplaceRequestIds = (world: World) =>
  world.calls
    .filter((call) => call.operationId === 'messaging.channel.credential.replace')
    .map((call) =>
      typeof call.input === 'object' && call.input !== null && 'replaceRequestId' in call.input
        ? call.input.replaceRequestId
        : undefined,
    );

describe('stendar messaging telegram connect', () => {
  it('reads the token from the descriptor, prints the start link and the manual /start form before it waits, follows the channel through the wait facility, and confirms the matching --confirm-account', async () => {
    const harness = messagingWorld({});
    expect(await harness.run(connectCommand(platformUserId))).toBe(0);
    expect(harness.world.tokenReads).toEqual([5]);
    expect(harness.world.calls[0]).toEqual({
      operationId: 'messaging.channel.connect',
      input: { botToken },
    });
    const linkLine = harness.world.events.findIndex((event) =>
      event.includes(`https://t.me/stendar_test_bot?start=${startCode}`),
    );
    const firstWait = harness.world.events.findIndex((event) => event.startsWith('wait:'));
    expect(linkLine).toBeGreaterThanOrEqual(0);
    expect(linkLine).toBeLessThan(firstWait);
    expect(harness.world.events[linkLine]).toContain(`/start ${startCode}`);
    expect(harness.world.events[firstWait]).toBe(`wait:messaging-channel:${channelId}:1`);
    expect(harness.world.calls.at(-1)).toEqual({
      operationId: 'messaging.channel.confirm',
      input: { channelId, platformUserId },
    });
    expect(harness.stdout()).toContain('"kind":"confirmed"');
    expect(`${harness.stdout()}${harness.stderr()}`).not.toContain(botToken);
  });

  it('cancels instead of confirming when --confirm-account names another Telegram user', async () => {
    const harness = messagingWorld({});
    expect(await harness.run(connectCommand(platformUserId + 1))).toBe(2);
    expect(operations(harness.world)).not.toContain('messaging.channel.confirm');
    expect(harness.world.calls.at(-1)).toEqual({
      operationId: 'messaging.channel.cancel',
      input: { channelId },
    });
  });

  it.each([
    { answer: true, expected: 'messaging.channel.confirm', exitCode: 0 },
    { answer: false, expected: 'messaging.channel.cancel', exitCode: 2 },
  ])(
    'shows the display name and Telegram user ID on a terminal and acts on the answer ($expected)',
    async ({ answer, expected, exitCode }) => {
      const harness = messagingWorld({ interactive: true, answer });
      expect(await harness.run(connectCommand())).toBe(exitCode);
      expect(harness.world.questions).toHaveLength(1);
      expect(harness.world.questions[0]).toContain('Ada Lovelace');
      expect(harness.world.questions[0]).toContain(String(platformUserId));
      expect(operations(harness.world).at(-1)).toBe(expected);
    },
  );

  it.each([
    {
      when: 'with its end still unread when the confirmation prompt opens',
      endsBeforePrompt: false,
    },
    {
      when: 'and was read to its end before the confirmation prompt opens',
      endsBeforePrompt: true,
    },
  ])(
    'treats terminal input that ends $when as a decline, cancels the pending connect, and exits with the rejected code',
    async ({ endsBeforePrompt }) => {
      const stdin = new PassThrough();
      stdin.end();
      if (endsBeforePrompt) {
        stdin.resume();
        await new Promise((resolve) => {
          stdin.once('end', resolve);
        });
      }
      const stderr = capture();
      const terminal = messagingRuntime(
        integrationRuntime({
          stdin,
          stderr: Object.assign(stderr.stream, { isTTY: true }),
          stdinIsTTY: true,
          descriptorReads: [],
        }),
        messagingWorld({}).connection,
        markerGate(),
      );
      const harness = messagingWorld({
        interactive: true,
        confirm: (question) => terminal.confirmSteps([{ kind: 'yes-no', prompt: question }]),
      });
      expect(await harness.run(connectCommand())).toBe(2);
      expect(harness.world.questions).toHaveLength(1);
      expect(operations(harness.world)).not.toContain('messaging.channel.confirm');
      expect(harness.world.calls.at(-1)).toEqual({
        operationId: 'messaging.channel.cancel',
        input: { channelId },
      });
      expect(harness.stdout()).toContain('"kind":"declined"');
    },
  );

  it('says the terminal input could not be read and cancels the pending connect when the terminal cannot switch to raw mode', async () => {
    const terminal = messagingRuntime(
      integrationRuntime({
        stdin: new PassThrough(),
        stderr: Object.assign(capture().stream, { isTTY: true }),
        stdinIsTTY: true,
        descriptorReads: [],
      }),
      messagingWorld({}).connection,
      markerGate(),
    );
    const harness = messagingWorld({
      interactive: true,
      confirm: (question) => terminal.confirmSteps([{ kind: 'yes-no', prompt: question }]),
    });
    expect(await harness.run(connectCommand())).toBe(2);
    expect(harness.stderr()).toContain('\nThe terminal input could not be read.\n');
    expect(operations(harness.world)).not.toContain('messaging.channel.confirm');
    expect(harness.world.calls.at(-1)).toEqual({
      operationId: 'messaging.channel.cancel',
      input: { channelId },
    });
  });

  it('shows a Telegram display name quoted, with control characters escaped and its length bounded to one row, before it asks', async () => {
    const harness = messagingWorld({
      interactive: true,
      answer: false,
      readResult: {
        ...awaitingConfirmation,
        channels: [
          {
            ...awaitingConfirmation.channels[0]!,
            pendingAccount: {
              platformUserId,
              displayName: `\u001b[2JAda\nConnect anyway${'x'.repeat(200)}`,
            },
          },
        ],
      },
    });

    expect(await harness.run(connectCommand())).toBe(2);
    const [question] = harness.world.questions;
    expect(question).toMatch(
      /^Connect the Telegram account "\\u001b\[2J[^"]*"\.\.\."x+" \(user ID /u,
    );
    expect(question).toContain(`(user ID ${String(platformUserId)})? [y/N] `);
    expect(question).not.toMatch(/[\u0000-\u001f\u007f]/u);
    expect(question!.length).toBeLessThanOrEqual(80);
  });

  it('refuses before reading the token or connecting when no terminal can confirm and --confirm-account is missing', async () => {
    const harness = messagingWorld({ interactive: false });
    expect(await harness.run(connectCommand())).toBe(2);
    expect(harness.world.tokenReads).toEqual([]);
    expect(harness.world.calls).toEqual([]);
    expect(harness.stderr()).toContain('--confirm-account');
  });

  it('reports a failed wait without cancelling, so the next connect ends the pending channel', async () => {
    const harness = messagingWorld({
      waitResult: { kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' },
    });
    expect(await harness.run(connectCommand(platformUserId))).toBe(3);
    expect(operations(harness.world)).toEqual(['messaging.channel.connect']);
    expect(harness.stdout()).toContain('"code":"WAIT_FAILED"');
  });

  it('cancels the pending connect when the start code expires before anyone sends it', async () => {
    const harness = messagingWorld({ changesAfterWaits: 10_000, clockStepMilliseconds: 60_000 });
    expect(await harness.run(connectCommand(platformUserId))).toBe(2);
    expect(operations(harness.world).at(-1)).toBe('messaging.channel.cancel');
    expect(operations(harness.world)).not.toContain('messaging.channel.confirm');
  });

  it('reports a channel that ended while waiting without confirming it', async () => {
    const harness = messagingWorld({ readResult: { kind: 'channels', channels: [] } });
    expect(await harness.run(connectCommand(platformUserId))).toBe(2);
    expect(operations(harness.world)).not.toContain('messaging.channel.confirm');
  });

  it('prints a refused connect and never waits', async () => {
    const harness = messagingWorld({ connectResult: { kind: 'token_rejected' } });
    expect(await harness.run(connectCommand(platformUserId))).toBe(2);
    expect(harness.stdout()).toContain('"kind":"token_rejected"');
    expect(harness.world.events.some((event) => event.startsWith('wait:'))).toBe(false);
  });

  it('reports a started connect that lacks its start code as a malformed answer, exits 3 and never waits', async () => {
    const { startCode: _dropped, ...withoutStartCode } = started;
    const harness = messagingWorld({ connectResult: withoutStartCode });
    expect(await harness.run(connectCommand(platformUserId))).toBe(3);
    expect(harness.stdout()).toContain('MALFORMED_RESPONSE');
    expect(harness.world.events.some((event) => event.startsWith('wait:'))).toBe(false);
  });

  it('invokes nothing when the bot token cannot be read', async () => {
    const harness = messagingWorld({ tokenRead: 'rejected' });
    expect(await harness.run(connectCommand(platformUserId))).toBe(2);
    expect(harness.world.calls).toEqual([]);
  });

  it('reports a connect that a token conflict ended while it waited, with the conflict reason and the step to connect with a new token, and never confirms it', async () => {
    const harness = messagingWorld({
      readResult: { kind: 'channels', channels: [] },
      readByIdResult: {
        kind: 'channels',
        channels: [
          {
            channelId,
            channelKind: 'telegram',
            state: 'disconnected',
            version: 3,
            lastSuccessfulPollAt: null,
            decisionSettings: null,
            pendingAccount: null,
            end: { kind: 'conflict', reason: 'webhook_set' },
          },
        ],
      },
    });
    expect(await harness.run(connectCommand(platformUserId))).toBe(2);
    expect(operations(harness.world)).not.toContain('messaging.channel.confirm');
    expect(harness.world.calls).toContainEqual({
      operationId: 'messaging.channels.read',
      input: { channelId },
    });
    expect(JSON.parse(harness.stdout().trim().split('\n').at(-1) ?? '')).toEqual({
      kind: 'connect-ended',
      channelId,
      end: { kind: 'conflict', reason: 'webhook_set' },
    });
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(harness.stderr()).toContain('@BotFather');
    expect(harness.stderr()).toContain('stendar messaging telegram connect');
  });
});

const conflictedChannel = {
  kind: 'channels',
  channels: [
    {
      channelId,
      channelKind: 'telegram',
      state: 'active',
      version: 6,
      lastSuccessfulPollAt: '2026-10-25T12:00:05.000Z',
      decisionSettings: { kind: 'notify' },
      pendingAccount: null,
      conflict: {
        kind: 'detected',
        reason: 'second_poller',
        detectedAt: '2026-10-25T12:01:00.000Z',
        nextStep:
          'Revoke the bot token in `@BotFather`, then run `stendar messaging telegram token replace`.',
      },
    },
  ],
};

const replaceCommand: MessagingCommand = {
  kind: 'messaging-telegram-token-replace',
  botTokenFd: 5,
};

const disconnectCommand: MessagingCommand = { kind: 'messaging-telegram-disconnect' };

describe('stendar messaging telegram token replace', () => {
  it('reads the new token from the descriptor, replaces the token of the active channel, and prints the result without the token or a warning when Telegram revoked the previous token', async () => {
    const harness = messagingWorld({ readResult: activeChannel({ kind: 'notify' }) });
    expect(await harness.run(replaceCommand)).toBe(0);
    expect(harness.world.tokenReads).toEqual([5]);
    expect(harness.world.calls.at(-1)).toEqual({
      operationId: 'messaging.channel.credential.replace',
      input: {
        channelId,
        botToken,
        replaceRequestId: matching.stringMatching(/^mrq_[0-9a-f]{32}$/u),
      },
    });
    expect(JSON.parse(harness.stdout())).toEqual({
      kind: 'replaced',
      channelId,
      version: 5,
      previousTokenRevoked: true,
    });
    expect(harness.stderr()).toBe('');
    expect(`${harness.stdout()}${harness.stderr()}`).not.toContain(botToken);
  });

  it('sends a new replace request ID with every replace, so a later follow can tell its own replace from another one', async () => {
    const first = messagingWorld({ readResult: activeChannel({ kind: 'notify' }) });
    const second = messagingWorld({ readResult: activeChannel({ kind: 'notify' }) });
    await first.run(replaceCommand);
    await second.run(replaceCommand);
    const [firstId] = sentReplaceRequestIds(first.world);
    const [secondId] = sentReplaceRequestIds(second.world);
    expect(firstId).toMatch(/^mrq_[0-9a-f]{32}$/u);
    expect(secondId).toMatch(/^mrq_[0-9a-f]{32}$/u);
    expect(firstId).not.toBe(secondId);
  });

  it('warns that anyone who holds the previous token can still read and edit the bot messages when Telegram still accepts it, as it does for the same token', async () => {
    const harness = messagingWorld({
      readResult: conflictedChannel,
      replaceResult: { kind: 'replaced', channelId, version: 7, previousTokenRevoked: false },
    });
    expect(await harness.run(replaceCommand)).toBe(0);
    expect(harness.stderr()).toContain(
      "Anyone who holds that token can still read and edit the bot's messages.",
    );
    expect(harness.stderr()).toContain('@BotFather');
  });

  it.each([
    { label: 'no channel', read: { kind: 'channels', channels: [] } },
    { label: 'a channel that is still connecting', read: awaitingConfirmation },
  ])('refuses with $label before reading a token, and invokes no replace', async ({ read }) => {
    const harness = messagingWorld({ readResult: read });
    expect(await harness.run(replaceCommand)).toBe(2);
    expect(harness.world.tokenReads).toEqual([]);
    expect(operations(harness.world)).toEqual(['messaging.channels.read']);
    expect(harness.stdout()).toContain('"code":"NO_ACTIVE_MESSAGING_CHANNEL"');
  });

  it('prints a refused replace and exits with the rejected code', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      replaceResult: { kind: 'bot_mismatch' },
    });
    expect(await harness.run(replaceCommand)).toBe(2);
    expect(JSON.parse(harness.stdout())).toEqual({ kind: 'bot_mismatch' });
  });

  it('invokes no replace when the new token cannot be read', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      tokenRead: 'rejected',
    });
    expect(await harness.run(replaceCommand)).toBe(2);
    expect(operations(harness.world)).toEqual(['messaging.channels.read']);
  });
});

const readOne = (channel: Readonly<Record<string, unknown>>) => ({
  kind: 'channels',
  channels: [
    {
      channelId,
      channelKind: 'telegram',
      lastSuccessfulPollAt: '2026-10-25T12:00:05.000Z',
      pendingAccount: null,
      ...channel,
    },
  ],
});

describe('stendar messaging telegram commands whose reply is lost after the commit', () => {
  it('reports a disconnect from the stored channel when the connection drops after the daemon disconnected it', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      readByIdResult: readOne({
        state: 'disconnected',
        version: 5,
        decisionSettings: null,
        end: { kind: 'disconnected' },
      }),
      dropReplyOf: 'messaging.channel.disconnect',
    });
    expect(await harness.run({ kind: 'messaging-telegram-disconnect' })).toBe(0);
    expect(JSON.parse(harness.stdout().trim().split('\n').at(-1) ?? '')).toEqual({
      kind: 'disconnected',
      channelId,
      version: 5,
    });
  });

  it('reports a replace that the stored channel shows, and still warns about the previous token, when the connection drops after the daemon replaced the token', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      readByIdResult: (world: World) =>
        readOne({
          state: 'active',
          version: 5,
          decisionSettings: { kind: 'notify' },
          conflict: { kind: 'none' },
          credentialReplaceRequestId: sentReplaceRequestIds(world).at(-1),
        }),
      dropReplyOf: 'messaging.channel.credential.replace',
    });
    expect(await harness.run(replaceCommand)).toBe(0);
    expect(JSON.parse(harness.stdout().trim().split('\n').at(-1) ?? '')).toEqual({
      kind: 'replaced',
      channelId,
      version: 5,
    });
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(harness.stderr()).toContain(
      "Anyone who holds that token can still read and edit the bot's messages.",
    );
    expect(`${harness.stdout()}${harness.stderr()}`).not.toContain(botToken);
  });

  it('reports a replace as unconfirmed with the stored channel, and still warns, when the stored version never advances within the bounded wait', async () => {
    const stored = readOne({
      state: 'active',
      version: 4,
      decisionSettings: { kind: 'notify' },
      conflict: { kind: 'none' },
      credentialReplaceRequestId: null,
    });
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      readByIdResult: stored,
      dropReplyOf: 'messaging.channel.credential.replace',
      changesAfterWaits: 10_000,
    });
    expect(await harness.run(replaceCommand)).toBe(6);
    expect(lastLine(harness.stdout())).toEqual(
      unconfirmedLine(
        harness.world,
        'replace-unconfirmed',
        stored.channels[0],
        'messaging.channel.credential.replace',
        undefined,
      ),
    );
    expect(harness.stderr()).toContain(
      unconfirmedReport('messaging.channel.credential.replace', noValidAnswer),
    );
    expect(
      harness.world.events.filter((event) => event.startsWith('wait:')).length,
    ).toBeLessThanOrEqual(5);
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(harness.stderr()).toContain(
      "Anyone who holds that token can still read and edit the bot's messages.",
    );
  });

  it.each([
    {
      change: 'a conflict recorded',
      stored: {
        decisionSettings: { kind: 'notify' },
        conflict: {
          kind: 'detected',
          reason: 'webhook_set',
          detectedAt: '2026-10-25T12:00:06.000Z',
          nextStep:
            'Revoke the bot token in `@BotFather`, then run `stendar messaging telegram token replace`.',
        },
      },
    },
    {
      change: 'a decision settings change',
      stored: {
        decisionSettings: { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '1000' } },
        conflict: { kind: 'none' },
      },
    },
  ])(
    'reports a replace as unconfirmed that may still complete with exit 6, never as replaced, when the reply is lost and only $change raised the channel version while the stored channel holds no replace request ID',
    async ({ stored }) => {
      const channel = readOne({
        state: 'active',
        version: 5,
        credentialReplaceRequestId: null,
        ...stored,
      });
      const harness = messagingWorld({
        readResult: activeChannel({ kind: 'notify' }),
        readByIdResult: channel,
        dropReplyOf: 'messaging.channel.credential.replace',
        changesAfterWaits: 10_000,
      });
      expect(await harness.run(replaceCommand)).toBe(6);
      expect(lastLine(harness.stdout())).toEqual(
        unconfirmedLine(
          harness.world,
          'replace-unconfirmed',
          channel.channels[0],
          'messaging.channel.credential.replace',
          undefined,
        ),
      );
      expect(harness.stderr()).toContain(
        unconfirmedReport('messaging.channel.credential.replace', noValidAnswer),
      );
    },
  );

  it.each([droppedConnection, ...postHandlerReplies])(
    'reports a replace as unconfirmed that may still complete with exit 6, never as replaced, when the reply is $reply and the stored active channel holds the replace request ID of another replace by the same human',
    async ({ lostReply, lead }) => {
      const channel = readOne({
        state: 'active',
        version: 5,
        decisionSettings: { kind: 'notify' },
        conflict: { kind: 'none' },
        credentialReplaceRequestId: `mrq_${'d'.repeat(32)}`,
      });
      const harness = messagingWorld({
        readResult: activeChannel({ kind: 'notify' }),
        readByIdResult: channel,
        dropReplyOf: 'messaging.channel.credential.replace',
        lostReply,
        changesAfterWaits: 10_000,
      });
      expect(await harness.run(replaceCommand)).toBe(6);
      expect(lastLine(harness.stdout())).toEqual(
        unconfirmedLine(
          harness.world,
          'replace-unconfirmed',
          channel.channels[0],
          'messaging.channel.credential.replace',
          lostReply,
        ),
      );
      expect(harness.stderr()).toContain(
        unconfirmedReport('messaging.channel.credential.replace', lead),
      );
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(harness.stderr()).toContain(
        "Anyone who holds that token can still read and edit the bot's messages.",
      );
      expect(`${harness.stdout()}${harness.stderr()}`).not.toContain(botToken);
    },
  );
});

describe('stendar messaging telegram commands whose recovery cannot read the daemon', () => {
  it.each([
    {
      operation: 'messaging.channel.credential.replace',
      readResult: activeChannel({ kind: 'notify' }),
      command: replaceCommand,
    },
    {
      operation: 'messaging.channel.disconnect',
      readResult: activeChannel({ kind: 'notify' }),
      command: disconnectCommand,
    },
    {
      operation: 'messaging.channel.cancel',
      readResult: awaitingConfirmation,
      command: disconnectCommand,
    },
  ])(
    'reports a daemon error reply to $operation as that error, without following the channel',
    async ({ operation, readResult, command }) => {
      const harness = messagingWorld({ readResult, refuseReplyOf: operation });
      await expect(harness.run(command)).rejects.toThrow(ClientProtocolError);
      expect(harness.world.events.some((event) => event.startsWith('wait:'))).toBe(false);
      expect(operations(harness.world)).toEqual(['messaging.channels.read', operation]);
    },
  );

  it.each([
    ...postHandlerReplies,
    { reply: 'a connection reset after the request was sent', lostReply: transportLostAfterWrite },
  ])(
    'follows the stored channel and warns about the previous token when the replace reply is $reply',
    async ({ lostReply }) => {
      const harness = messagingWorld({
        readResult: activeChannel({ kind: 'notify' }),
        readByIdResult: (world: World) =>
          readOne({
            state: 'active',
            version: 5,
            decisionSettings: { kind: 'notify' },
            conflict: { kind: 'none' },
            credentialReplaceRequestId: sentReplaceRequestIds(world).at(-1),
          }),
        dropReplyOf: 'messaging.channel.credential.replace',
        lostReply,
      });
      expect(await harness.run(replaceCommand)).toBe(0);
      expect(JSON.parse(harness.stdout().trim().split('\n').at(-1) ?? '')).toEqual({
        kind: 'replaced',
        channelId,
        version: 5,
      });
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(harness.stderr()).toContain(
        "Anyone who holds that token can still read and edit the bot's messages.",
      );
      expect(`${harness.stdout()}${harness.stderr()}`).not.toContain(botToken);
    },
  );

  it('passes a token replace whose connection failed before the request was sent to the connection-failure report, with no follow read and no previous-token warning', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      dropReplyOf: 'messaging.channel.credential.replace',
      lostReply: () =>
        new ClientProtocolTransportNotSent({
          reason: 'connect',
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        }),
    });

    await expect(harness.run(replaceCommand)).rejects.toThrow(ClientProtocolTransportNotSent);
    expect(harness.world.events.some((event) => event.startsWith('wait:'))).toBe(false);
    expect(operations(harness.world)).toEqual([
      'messaging.channels.read',
      'messaging.channel.credential.replace',
    ]);
    expect(harness.stdout()).not.toContain('unconfirmed');
    expect(harness.stderr()).not.toContain('may still complete');
    expect(harness.stderr()).not.toContain('Anyone who holds that token can still read');
  });

  it.each(
    [
      {
        operation: 'messaging.channel.disconnect',
        readResult: activeChannel({ kind: 'notify' }),
        end: 'disconnected',
      },
      {
        operation: 'messaging.channel.cancel',
        readResult: awaitingConfirmation,
        end: 'cancelled',
      },
    ].flatMap((row) => postHandlerReplies.map((reply) => ({ ...row, ...reply }))),
  )(
    'follows the stored channel and reports it $end when the daemon answers $operation with $reply, whose handler may still commit',
    async ({ operation, readResult, end, lostReply }) => {
      const harness = messagingWorld({
        readResult,
        readByIdResult: readOne({
          state: 'disconnected',
          version: 5,
          decisionSettings: null,
          end: { kind: end },
        }),
        dropReplyOf: operation,
        lostReply,
      });
      expect(await harness.run({ kind: 'messaging-telegram-disconnect' })).toBe(0);
      expect(operations(harness.world).slice(0, 3)).toEqual([
        'messaging.channels.read',
        operation,
        'messaging.channels.read',
      ]);
      expect(JSON.parse(harness.stdout().trim().split('\n').at(-1) ?? '')).toEqual({
        kind: end,
        channelId,
        version: 5,
      });
    },
  );

  it.each([droppedConnection, ...postHandlerReplies])(
    'still warns about the previous token and reports the replace unconfirmed that may still complete with exit 6 when the replace reply is $reply and every follow read fails',
    async ({ lostReply, lead }) => {
      const harness = messagingWorld({
        readResult: activeChannel({ kind: 'notify' }),
        dropReplyOf: 'messaging.channel.credential.replace',
        lostReply,
        followReadFails: true,
      });
      expect(await harness.run(replaceCommand)).toBe(6);
      expect(lastLine(harness.stdout())).toEqual(
        unconfirmedLine(
          harness.world,
          'replace-unconfirmed',
          null,
          'messaging.channel.credential.replace',
          lostReply,
        ),
      );
      expect(harness.stderr()).toContain(
        unconfirmedReport('messaging.channel.credential.replace', lead),
      );
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(harness.stderr()).toContain(
        "Anyone who holds that token can still read and edit the bot's messages.",
      );
    },
  );

  it.each([
    {
      reply: 'a dropped connection',
      operation: 'messaging.channel.disconnect',
      readResult: activeChannel({ kind: 'notify' }),
      lostReply: undefined,
      lead: noValidAnswer,
    },
    ...[
      { operation: 'messaging.channel.disconnect', readResult: activeChannel({ kind: 'notify' }) },
      { operation: 'messaging.channel.cancel', readResult: awaitingConfirmation },
    ].flatMap((row) => postHandlerReplies.map((reply) => ({ ...row, ...reply }))),
  ])(
    'reports the disconnect unconfirmed that may still complete with exit 6 when the $operation reply is $reply and every follow read fails',
    async ({ operation, readResult, lostReply, lead }) => {
      const harness = messagingWorld({
        readResult,
        dropReplyOf: operation,
        lostReply,
        followReadFails: true,
      });
      expect(await harness.run({ kind: 'messaging-telegram-disconnect' })).toBe(6);
      expect(lastLine(harness.stdout())).toEqual(
        unconfirmedLine(harness.world, 'disconnect-unconfirmed', null, operation, lostReply),
      );
      expect(harness.stderr()).toContain(unconfirmedReport(operation, lead));
    },
  );

  it('lets a defect in the follow read propagate instead of retrying it as a lost reply', async () => {
    const defect = new Error('defect while reading the followed channel');
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      readByIdResult: {
        get channels(): never {
          throw defect;
        },
      },
      dropReplyOf: 'messaging.channel.disconnect',
    });
    await expect(harness.run(disconnectCommand)).rejects.toThrow(defect.message);
    expect(harness.world.events.filter((event) => event.startsWith('pause:'))).toEqual([]);
  });

  it('paces the follow on a failing wait and stops at its bound', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      readByIdResult: activeChannel({ kind: 'notify' }),
      dropReplyOf: 'messaging.channel.disconnect',
      waitFails: true,
    });
    expect(await harness.run({ kind: 'messaging-telegram-disconnect' })).toBe(6);
    const pauses = harness.world.events.filter((event) => event.startsWith('pause:'));
    expect(pauses.length).toBeGreaterThan(0);
    expect(pauses.length).toBeLessThanOrEqual(5);
  });
});

describe('stendar messaging telegram disconnect', () => {
  it('disconnects the active channel and prints the result', async () => {
    const harness = messagingWorld({ readResult: activeChannel({ kind: 'reject' }) });
    expect(await harness.run({ kind: 'messaging-telegram-disconnect' })).toBe(0);
    expect(harness.world.calls.at(-1)).toEqual({
      operationId: 'messaging.channel.disconnect',
      input: { channelId },
    });
    expect(JSON.parse(harness.stdout())).toEqual({ kind: 'disconnected', channelId, version: 5 });
  });

  it('cancels a channel that is still connecting instead of disconnecting it', async () => {
    const harness = messagingWorld({ readResult: awaitingConfirmation });
    expect(await harness.run({ kind: 'messaging-telegram-disconnect' })).toBe(0);
    expect(operations(harness.world)).toEqual([
      'messaging.channels.read',
      'messaging.channel.cancel',
    ]);
    expect(JSON.parse(harness.stdout())).toEqual({ kind: 'cancelled', channelId, version: 3 });
  });

  it('refuses when there is no messaging channel to disconnect', async () => {
    const harness = messagingWorld({ readResult: { kind: 'channels', channels: [] } });
    expect(await harness.run({ kind: 'messaging-telegram-disconnect' })).toBe(2);
    expect(operations(harness.world)).toEqual(['messaging.channels.read']);
    expect(harness.stdout()).toContain('"code":"NO_MESSAGING_CHANNEL"');
  });

  const channelOf = (read: ReturnType<typeof activeChannel>) => read.channels[0];
  it.each([
    {
      name: 'a channel list with an entry that is not a channel',
      readResult: {
        kind: 'channels',
        channels: ['telegram', channelOf(activeChannel(rejectOnly))],
      },
    },
    {
      name: 'an active channel without a version',
      readResult: {
        kind: 'channels',
        channels: [{ ...channelOf(activeChannel(rejectOnly)), version: undefined }],
      },
    },
  ])('reports a malformed response, and changes nothing, given $name', async ({ readResult }) => {
    for (const command of [disconnectCommand, replaceCommand, decisionsCommand(rejectOnly, true)]) {
      const harness = messagingWorld({ readResult });
      expect(await harness.run(command)).toBe(3);
      expect(operations(harness.world)).toEqual(['messaging.channels.read']);
      expect(harness.stdout()).toContain('"code":"MALFORMED_RESPONSE"');
    }
  });
});

describe('stendar messaging status', () => {
  it('prints a held conflict and writes its one next step on stderr', async () => {
    const harness = messagingWorld({ readResult: conflictedChannel });
    expect(await harness.run({ kind: 'messaging-status' })).toBe(0);
    expect(JSON.parse(harness.stdout())).toEqual(conflictedChannel);
    expect(harness.stderr()).toBe(
      'Revoke the bot token in `@BotFather`, then run `stendar messaging telegram token replace`.\n',
    );
  });

  it('prints the state and the last successful poll of each messaging channel', async () => {
    const harness = messagingWorld({});
    expect(await harness.run({ kind: 'messaging-status' })).toBe(0);
    expect(JSON.parse(harness.stdout())).toEqual(awaitingConfirmation);
  });

  it('prints the decision mode and approval cap of an active messaging channel', async () => {
    const read = activeChannel({
      kind: 'approve_and_reject',
      cap: { kind: 'bounded', amount: '1000' },
    });
    const harness = messagingWorld({ readResult: read });
    expect(await harness.run({ kind: 'messaging-status' })).toBe(0);
    expect(JSON.parse(harness.stdout())).toEqual(read);
  });
});

const approvals = MessagingDecisionSettingsSchema.parse({
  kind: 'approve_and_reject',
  cap: { kind: 'bounded', amount: '1000' },
});
const rejectOnly = MessagingDecisionSettingsSchema.parse({ kind: 'reject' });

const decisionsCommand = (
  settings: MessagingDecisionSettings,
  acceptWeakness: boolean,
  confirmedNoLimit: ReadonlySet<NoLimitField> = new Set(),
): MessagingCommand => ({
  kind: 'messaging-telegram-decisions',
  settings,
  acceptWeakness,
  confirmedNoLimit,
});

const approvalsWithoutLimit = MessagingDecisionSettingsSchema.parse({
  kind: 'approve_and_reject',
  cap: { kind: 'unbounded' },
});

const statementWithCap =
  'Telegram decisions are weaker than the CLI. A tap proves only that someone with access to your Telegram account tapped. Telegram can read these messages. Anyone who holds your bot token can read them, block them, send messages as your bot, and may be able to change what a sent message says. If Telegram is signed in on the computer where Stendar runs, an agent on that computer can tap Approve for you, so Telegram adds no protection. Approvals from Telegram are limited to 1000 USD worst-case notional per action.';

describe('stendar messaging telegram decisions', () => {
  it('prints the Telegram warning before requesting a fresh challenge bound to its revision and the approval settings', async () => {
    const harness = messagingWorld({ readResult: activeChannel({ kind: 'notify' }) });
    expect(await harness.run(decisionsCommand(approvals, true))).toBe(0);
    const statementAt = harness.world.events.indexOf(`stderr:${statementWithCap}`);
    expect(statementAt).toBeGreaterThan(-1);
    expect(statementAt).toBeLessThan(
      harness.world.events.indexOf('challenge:messaging.channel.decision-settings.change'),
    );
    expect(harness.world.challenges).toEqual([
      {
        operation: 'messaging.channel.decision-settings.change',
        materialVersions: messagingDecisionSettingsMaterial({
          operation: 'messaging.channel.decision-settings.change',
          channelId: MessagingChannelIdSchema.parse(channelId),
          channelVersion: 4,
          settings: approvals,
          weaknessRevision: 4,
        }),
      },
    ]);
    expect(harness.world.calls.at(-1)).toEqual({
      operationId: 'messaging.channel.decision-settings.change',
      input: {
        channelId,
        expectedVersion: 4,
        settings: { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '1000' } },
        weaknessRevision: 4,
        challengeId: 'challenge-1',
        signature: 'signed-challenge-1-messaging.channel.decision-settings.change',
      },
    });
    expect(JSON.parse(harness.stdout().trim().split('\n').at(-1) ?? '{}')).toEqual({
      kind: 'changed',
      channelId,
      version: 5,
    });
    expect(harness.world.questions).toEqual([]);
  });

  it('prints the weakness statement without the cap sentence before it enables mode reject', async () => {
    const harness = messagingWorld({ readResult: activeChannel({ kind: 'notify' }) });
    expect(await harness.run(decisionsCommand(rejectOnly, true))).toBe(0);
    expect(harness.stderr()).toContain(
      statementWithCap.replace(
        ' Approvals from Telegram are limited to 1000 USD worst-case notional per action.',
        '',
      ),
    );
    expect(harness.stderr()).not.toContain('Approvals from Telegram are limited');
  });

  it.each([
    ['a lower cap', false, { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '500' } }],
    ['a lower cap', true, { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '500' } }],
    ['approve-and-reject down to reject', false, { kind: 'reject' }],
    ['approve-and-reject down to reject', true, { kind: 'reject' }],
    ['a step down to notify', false, { kind: 'notify' }],
    ['a step down to notify', true, { kind: 'notify' }],
  ] as const)(
    'applies %s through the reduce operation without the weakness statement, a question, or --accept-weakness (terminal: %s)',
    async (_reduction, interactive, next) => {
      const harness = messagingWorld({
        readResult: activeChannel({
          kind: 'approve_and_reject',
          cap: { kind: 'bounded', amount: '1000' },
        }),
        interactive,
        answer: false,
      });
      expect(
        await harness.run(decisionsCommand(MessagingDecisionSettingsSchema.parse(next), false)),
      ).toBe(0);
      expect(harness.world.challenges.map((challenge) => challenge.operation)).toEqual([
        'messaging.channel.decision-settings.reduce',
      ]);
      expect(operations(harness.world)).toEqual([
        'messaging.channels.read',
        'messaging.channel.decision-settings.reduce',
      ]);
      expect(harness.world.calls.at(-1)?.input).toMatchObject({ settings: next });
      expect(harness.stderr()).not.toContain('Telegram decisions are weaker');
      expect(harness.world.questions).toEqual([]);
    },
  );

  it('asks for confirmation on a terminal after the weakness statement and changes nothing when the human declines', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      interactive: true,
      answer: false,
    });
    expect(await harness.run(decisionsCommand(approvals, false))).toBe(2);
    expect(harness.world.questions).toEqual([
      `${statementWithCap}\nTurn on these Telegram decisions? [y/N] `,
    ]);
    expect(harness.world.challenges).toEqual([]);
    expect(operations(harness.world)).toEqual(['messaging.channels.read']);
  });

  it('changes the settings after the human confirms on a terminal', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      interactive: true,
      answer: true,
    });
    expect(await harness.run(decisionsCommand(approvals, false))).toBe(0);
    expect(operations(harness.world)).toEqual([
      'messaging.channels.read',
      'messaging.channel.decision-settings.change',
    ]);
  });

  it('refuses to enable a decision without a terminal or --accept-weakness, before it begins a challenge', async () => {
    const harness = messagingWorld({ readResult: activeChannel({ kind: 'notify' }) });
    expect(await harness.run(decisionsCommand(rejectOnly, false))).toBe(2);
    expect(harness.world.challenges).toEqual([]);
    expect(operations(harness.world)).toEqual(['messaging.channels.read']);
    expect(JSON.parse(harness.stdout().trim().split('\n').at(-1) ?? '{}')).toEqual({
      kind: 'command-failed',
      code: 'WEAKNESS_CONFIRMATION_REQUIRED',
    });
  });

  it('states that Telegram approvals have no per-action limit and refuses no limit without a terminal or --confirm-no-per-action-limit, before it begins a challenge', async () => {
    const harness = messagingWorld({ readResult: activeChannel({ kind: 'notify' }) });
    expect(await harness.run(decisionsCommand(approvalsWithoutLimit, true))).toBe(2);
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(harness.stderr()).toContain('Approvals from Telegram have no per-action limit.');
    expect(harness.stderr()).toContain(
      'No terminal can confirm no per-action limit. Pass --confirm-no-per-action-limit to confirm it.',
    );
    expect(harness.world.challenges).toEqual([]);
    expect(operations(harness.world)).toEqual(['messaging.channels.read']);
    expect(JSON.parse(harness.stdout().trim().split('\n').at(-1) ?? '{}')).toEqual({
      kind: 'command-failed',
      code: 'NO_LIMIT_CONFIRMATION_REQUIRED',
    });
  });

  it('grants approvals with no per-action limit through the change operation when --confirm-no-per-action-limit is passed', async () => {
    const harness = messagingWorld({ readResult: activeChannel({ kind: 'notify' }) });
    expect(
      await harness.run(
        decisionsCommand(approvalsWithoutLimit, true, new Set(['perActionNotional'])),
      ),
    ).toBe(0);
    expect(harness.world.calls.at(-1)).toMatchObject({
      operationId: 'messaging.channel.decision-settings.change',
      input: { settings: { kind: 'approve_and_reject', cap: { kind: 'unbounded' } } },
    });
    expect(harness.world.questions).toEqual([]);
  });

  it('grants no per-action limit after a terminal confirms the weakness statement and types no per-action limit', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      interactive: true,
      answer: true,
      typedPhrase: 'no per-action limit',
    });
    expect(await harness.run(decisionsCommand(approvalsWithoutLimit, false))).toBe(0);
    expect(harness.world.questions).toEqual([
      `${statementWithCap.replace(
        'are limited to 1000 USD worst-case notional per action.',
        'have no per-action limit.',
      )}\nTurn on these Telegram decisions? [y/N] `,
      'phrase:no per-action limit',
    ]);
    expect(harness.world.challenges.map((challenge) => challenge.operation)).toEqual([
      'messaging.channel.decision-settings.change',
    ]);
  });

  it('changes nothing when a terminal types another answer than no per-action limit', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      interactive: true,
      answer: true,
      typedPhrase: 'yes',
    });
    expect(await harness.run(decisionsCommand(approvalsWithoutLimit, false))).toBe(2);
    expect(harness.world.challenges).toEqual([]);
    expect(operations(harness.world)).toEqual(['messaging.channels.read']);
  });

  it('lowers no per-action limit to a cap through the reduce operation without a question', async () => {
    const harness = messagingWorld({
      readResult: activeChannel(approvalsWithoutLimit),
      interactive: true,
    });
    expect(await harness.run(decisionsCommand(approvals, false))).toBe(0);
    expect(harness.world.challenges.map((challenge) => challenge.operation)).toEqual([
      'messaging.channel.decision-settings.reduce',
    ]);
    expect(harness.world.questions).toEqual([]);
  });

  it('refuses when no Telegram messaging channel is active, before it begins a challenge', async () => {
    const harness = messagingWorld({});
    expect(await harness.run(decisionsCommand(approvals, true))).toBe(2);
    expect(harness.world.challenges).toEqual([]);
    expect(JSON.parse(harness.stdout().trim().split('\n').at(-1) ?? '{}')).toEqual({
      kind: 'command-failed',
      code: 'NO_ACTIVE_MESSAGING_CHANNEL',
    });
  });

  it('prints a refused settings change and exits with the refusal code', async () => {
    const harness = messagingWorld({
      readResult: activeChannel({ kind: 'notify' }),
      settingsResult: { kind: 'weakness_revision_stale' },
    });
    expect(await harness.run(decisionsCommand(approvals, true))).toBe(2);
    expect(JSON.parse(harness.stdout().trim().split('\n').at(-1) ?? '{}')).toEqual({
      kind: 'weakness_revision_stale',
    });
  });
});

const answeredPrompt = /(?:\[y\/N\]|to allow it:) $/u;

const decidedAtTerminal = async (input: {
  readonly settings: MessagingDecisionSettings;
  readonly acceptWeakness?: boolean;
  readonly typedAhead: string;
  readonly answers: readonly string[];
  readonly rows?: number;
}) => {
  const harness = messagingWorld({ readResult: activeChannel({ kind: 'notify' }) });
  const stdin = new PromptedTerminal(input.answers, 'end');
  if (input.typedAhead !== '') stdin.push(Buffer.from(input.typedAhead));
  const stderr = written(() => {
    if (answeredPrompt.test(stderr.text())) stdin.answerPrompt();
  });
  Object.assign(stderr.stream, {
    isTTY: true,
    ...(input.rows === undefined ? {} : { rows: input.rows, columns: 80 }),
  });
  const exitCode = await Effect.runPromise(
    runMessagingCommand(
      decisionsCommand(input.settings, input.acceptWeakness ?? false),
      messagingRuntime(
        integrationRuntime({ stdin, stderr: stderr.stream, stdinIsTTY: true, descriptorReads: [] }),
        harness.connection,
        markerGate(),
      ),
    ),
  );
  return { exitCode, stdin, stderr: stderr.text(), world: harness.world };
};

const rowsAt80Columns = (text: string): number =>
  text.split('\n').reduce((rows, row) => rows + Math.floor(row.length / 80) + 1, 0);

describe('stendar messaging telegram decisions checks its whole consent sequence against the terminal', () => {
  it('changes nothing when the weakness statement, its answer and the no-limit phrase do not fit together, though each prompt fits alone', async () => {
    const statement = statementWithCap.replace(
      'are limited to 1000 USD worst-case notional per action.',
      'have no per-action limit.',
    );
    const decided = await decidedAtTerminal({
      settings: approvalsWithoutLimit,
      typedAhead: '',
      answers: ['y', 'no per-action limit'],
      rows: rowsAt80Columns(`${statement}\nTurn on these Telegram decisions? [y/N] yes`),
    });

    expect(decided.exitCode).toBe(2);
    expect(decided.stderr).toContain(terminalTooSmallText);
    expect(decided.stderr).not.toContain('Type no per-action limit to allow it: ');
    expect(operations(decided.world)).toEqual(['messaging.channels.read']);
  });
});

describe('stendar messaging telegram decisions counts a terminal answer only when typed after its prompt', () => {
  it('changes nothing on a y typed before the weakness statement and the prompt appeared', async () => {
    const decided = await decidedAtTerminal({
      settings: approvals,
      typedAhead: 'y\r',
      answers: ['n'],
    });

    expect(decided.exitCode).toBe(2);
    expect(decided.stderr).toContain(
      `${statementWithCap}\nTurn on these Telegram decisions? [y/N] `,
    );
    expect(operations(decided.world)).toEqual(['messaging.channels.read']);
  });

  it('shows no prompt, changes nothing, and ends the terminal input after a Ctrl-C typed before the prompt appeared', async () => {
    const decided = await decidedAtTerminal({
      settings: approvals,
      typedAhead: '\u0003',
      answers: [],
    });

    expect(decided.exitCode).toBe(2);
    expect(decided.stderr).not.toContain('Turn on these Telegram decisions? [y/N] ');
    expect(decided.stdin.destroyed).toBe(true);
    expect(operations(decided.world)).toEqual(['messaging.channels.read']);
  });

  it('changes nothing on no per-action limit typed before the weakness statement and its prompt appeared', async () => {
    const decided = await decidedAtTerminal({
      settings: approvalsWithoutLimit,
      acceptWeakness: true,
      typedAhead: 'no per-action limit\r',
      answers: ['no'],
    });

    expect(decided.exitCode).toBe(2);
    expect(decided.stderr).toContain(
      `${statementWithCap.replace(
        'are limited to 1000 USD worst-case notional per action.',
        'have no per-action limit.',
      )}\nType no per-action limit to allow it: `,
    );
    expect(operations(decided.world)).toEqual(['messaging.channels.read']);
  });

  it('grants no per-action limit after a y and no per-action limit are typed after their prompts', async () => {
    const decided = await decidedAtTerminal({
      settings: approvalsWithoutLimit,
      typedAhead: '',
      answers: ['y', 'no per-action limit'],
    });

    expect(decided.exitCode).toBe(0);
    expect(decided.stderr).toContain(
      'Turn on these Telegram decisions? [y/N] y\nType no per-action limit to allow it: no per-action limit\n',
    );
    expect(decided.world.calls.at(-1)).toMatchObject({
      operationId: 'messaging.channel.decision-settings.change',
      input: { settings: { kind: 'approve_and_reject', cap: { kind: 'unbounded' } } },
    });
  });
});

describe('stendar messaging command registration', () => {
  const parse = async (argv: readonly string[]) => {
    const program = new Command();
    program.exitOverride();
    const prepared: { command?: MessagingCommand; secretFd?: number | undefined } = {};
    const bind: CuratedBinder<MessagingCommand> = (command, prepare) => {
      command.action((...args: unknown[]) => {
        const result = prepare(...args);
        prepared.command = result.command;
        prepared.secretFd = result.secretFd;
      });
    };
    registerMessagingCommands(program, bind, bind);
    await program.parseAsync([...argv], { from: 'user' });
    return prepared;
  };

  it('parses connect with --bot-token-fd, --confirm-account, and --secret-fd, and status with --secret-fd', async () => {
    await expect(
      parse([
        'messaging',
        'telegram',
        'connect',
        '--bot-token-fd',
        '5',
        '--confirm-account',
        String(platformUserId),
        '--secret-fd',
        '3',
      ]),
    ).resolves.toEqual({
      command: {
        kind: 'messaging-telegram-connect',
        botTokenFd: 5,
        confirmAccount: platformUserId,
      },
      secretFd: 3,
    });
    await expect(parse(['messaging', 'status', '--secret-fd', '4'])).resolves.toEqual({
      command: { kind: 'messaging-status' },
      secretFd: 4,
    });
  });

  it('parses decisions with --mode, --cap, --accept-weakness, and --secret-fd', async () => {
    await expect(
      parse([
        'messaging',
        'telegram',
        'decisions',
        '--mode',
        'approve-and-reject',
        '--cap',
        '1000',
        '--accept-weakness',
        '--secret-fd',
        '3',
      ]),
    ).resolves.toEqual({
      command: {
        kind: 'messaging-telegram-decisions',
        settings: { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '1000' } },
        acceptWeakness: true,
        confirmedNoLimit: new Set(),
      },
      secretFd: 3,
    });
    await expect(
      parse([
        'messaging',
        'telegram',
        'decisions',
        '--mode',
        'approve-and-reject',
        '--cap',
        'no-limit',
        '--confirm-no-per-action-limit',
      ]),
    ).resolves.toEqual({
      command: {
        kind: 'messaging-telegram-decisions',
        settings: { kind: 'approve_and_reject', cap: { kind: 'unbounded' } },
        acceptWeakness: false,
        confirmedNoLimit: new Set(['perActionNotional']),
      },
      secretFd: undefined,
    });
    await expect(
      parse(['messaging', 'telegram', 'decisions', '--mode', 'reject']),
    ).resolves.toEqual({
      command: {
        kind: 'messaging-telegram-decisions',
        settings: { kind: 'reject' },
        acceptWeakness: false,
        confirmedNoLimit: new Set(),
      },
      secretFd: undefined,
    });
  });

  it.each([
    ['an unknown mode', ['--mode', 'approve']],
    ['approve-and-reject without --cap', ['--mode', 'approve-and-reject']],
    ['a cap on notify', ['--mode', 'notify', '--cap', '10']],
    ['a cap on reject', ['--mode', 'reject', '--cap', '10']],
    ['a zero cap', ['--mode', 'approve-and-reject', '--cap', '0']],
    ['a cap that is not a decimal', ['--mode', 'approve-and-reject', '--cap', '1e3']],
    ['no limit on notify', ['--mode', 'notify', '--cap', 'no-limit']],
    ['a cap written as unbounded', ['--mode', 'approve-and-reject', '--cap', 'unbounded']],
  ])('rejects decisions with %s', async (_label, flags) => {
    await expect(parse(['messaging', 'telegram', 'decisions', ...flags])).rejects.toThrow();
  });

  it('parses token replace with --bot-token-fd and --secret-fd, and disconnect with --secret-fd', async () => {
    await expect(
      parse([
        'messaging',
        'telegram',
        'token',
        'replace',
        '--bot-token-fd',
        '5',
        '--secret-fd',
        '3',
      ]),
    ).resolves.toEqual({
      command: { kind: 'messaging-telegram-token-replace', botTokenFd: 5 },
      secretFd: 3,
    });
    await expect(
      parse(['messaging', 'telegram', 'disconnect', '--secret-fd', '4']),
    ).resolves.toEqual({ command: { kind: 'messaging-telegram-disconnect' }, secretFd: 4 });
  });

  it.each([
    ['a --bot-token-fd that is not a descriptor', ['--bot-token-fd', 'five']],
    [
      'the same descriptor for the token and the passphrase',
      ['--bot-token-fd', '3', '--secret-fd', '3'],
    ],
  ])('rejects token replace with %s', async (_label, flags) => {
    await expect(parse(['messaging', 'telegram', 'token', 'replace', ...flags])).rejects.toThrow(
      '--bot-token-fd',
    );
  });

  it('rejects a --confirm-account that is not a Telegram user ID', async () => {
    await expect(
      parse(['messaging', 'telegram', 'connect', '--confirm-account', 'ada']),
    ).rejects.toThrow('--confirm-account');
  });
});

describe('stendar messaging bot token input', () => {
  it('reads the token on a terminal in raw mode, so it is not echoed, after a prompt on stderr', async () => {
    const modes: boolean[] = [];
    const stdin: PassThrough & SecretInputStream = Object.assign(new PassThrough(), {
      isRaw: false,
    });
    stdin.setRawMode = (mode: boolean) => {
      modes.push(mode);
      stdin.isRaw = mode;
      return stdin;
    };
    const stderr = capture();
    const runtime = messagingRuntime(
      integrationRuntime({ stdin, stderr: stderr.stream, stdinIsTTY: true, descriptorReads: [] }),
      messagingWorld({}).connection,
      markerGate(),
    );
    const reading = Effect.runPromise(runtime.readBotToken(undefined));
    stdin.write(`${botToken}\r`);
    const read = await reading;
    expect(read.kind === 'secret' && read.reveal((text) => text)).toBe(botToken);
    expect(modes).toEqual([true, false]);
    expect(stderr.value()).toBe('Telegram bot token: \n');
  });

  it.each([
    [
      'the Telegram bot token',
      'Telegram bot token: ',
      (runtime: IntegrationRuntime) =>
        messagingRuntime(runtime, messagingWorld({}).connection, markerGate()).readBotToken(
          undefined,
        ),
    ],
    [
      'the relay shared secret',
      'Relay shared secret: ',
      (runtime: IntegrationRuntime) =>
        relayRuntime(runtime, messagingWorld({}).connection, markerGate()).readAdmission({
          fd: undefined,
          kind: 'shared-secret',
        }),
    ],
    [
      'the relay admission token',
      'Relay admission token: ',
      (runtime: IntegrationRuntime) =>
        relayRuntime(runtime, messagingWorld({}).connection, markerGate()).readAdmission({
          fd: undefined,
          kind: 'admission-token',
        }),
    ],
  ] as const)(
    'with a client marker set, writes the marker notice above the prompt for %s, discards what was typed before the prompt, and takes the value typed after it',
    async (_name, prompt, read) => {
      const terminal = promptedTerminal([botToken]);
      terminal.input.push(Buffer.from('typed-before-the-prompt\r'));
      const runtime: IntegrationRuntime = {
        ...integrationRuntime({
          stdin: terminal.input,
          stderr: terminal.output.stream,
          stdinIsTTY: true,
          descriptorReads: [],
        }),
        env: { CLAUDECODE: '1' },
      };
      const secret = await Effect.runPromise(read(runtime));
      expect(secret.kind === 'secret' && secret.reveal((text) => text)).toBe(botToken);
      expect(terminal.output.text()).toBe(`${markerNotice}\n\r\u001b[K${prompt}\n`);
    },
  );

  it('reads the token from --bot-token-fd without prompting', async () => {
    const stderr = capture();
    const descriptorReads: number[] = [];
    const runtime = messagingRuntime(
      integrationRuntime({
        stdin: new PassThrough(),
        stderr: stderr.stream,
        stdinIsTTY: true,
        descriptorReads,
      }),
      messagingWorld({}).connection,
      markerGate(),
    );
    const read = await Effect.runPromise(runtime.readBotToken(5));
    expect(read.kind === 'secret' && read.reveal((text) => text)).toBe(botToken);
    expect(descriptorReads).toEqual([5]);
    expect(stderr.value()).toBe('');
  });
});

describe('stendar messaging bot token refusals name the bot token option', () => {
  const tokenRuntime = (input: {
    readonly stdin: SecretInputStream;
    readonly stdinIsTTY: boolean;
    readonly readFileDescriptor?: IntegrationRuntime['readFileDescriptor'];
  }) => {
    const stdout = capture();
    const stderr = capture();
    return {
      runtime: integrationRuntime({
        ...input,
        stdout: stdout.stream,
        stderr: stderr.stream,
        descriptorReads: [],
      }),
      stdout: stdout.value,
      stderr: stderr.value,
    };
  };

  const refusedRead = async (input: {
    readonly stdin: SecretInputStream;
    readonly stdinIsTTY: boolean;
    readonly fd?: number;
    readonly readFileDescriptor?: IntegrationRuntime['readFileDescriptor'];
  }): Promise<string> => {
    const { runtime } = tokenRuntime(input);
    const read = await Effect.runPromise(
      messagingRuntime(runtime, messagingWorld({}).connection, markerGate()).readBotToken(input.fd),
    );
    if (read.kind !== 'rejected') throw new Error('the bot token read was not refused');
    return read.message;
  };

  it.each([
    { terminal: 'whose raw mode does not take effect', stdin: () => new StuckTerminal() },
    { terminal: 'whose read fails', stdin: () => new UnreadableTerminal() },
  ])(
    'refuses a terminal $terminal with advice to pass --bot-token-fd, never --secret-fd',
    async ({ stdin }) => {
      const message = await refusedRead({ stdin: stdin(), stdinIsTTY: true });
      expect(message).toContain('--bot-token-fd');
      expect(message).not.toContain('--secret-fd');
    },
  );

  it('with a client marker set, refuses a terminal that has no raw mode with advice to pass --bot-token-fd, and writes no notice and no prompt', async () => {
    const stderr = terminalWritten();
    const runtime: IntegrationRuntime = {
      ...integrationRuntime({
        stdin: new PassThrough(),
        stderr: stderr.stream,
        stdinIsTTY: true,
        descriptorReads: [],
      }),
      env: { CLAUDECODE: '1' },
    };
    const read = await Effect.runPromise(
      messagingRuntime(runtime, messagingWorld({}).connection, markerGate()).readBotToken(
        undefined,
      ),
    );
    expect(read.kind === 'rejected' ? read.message : 'read').toContain('--bot-token-fd');
    expect(stderr.text()).toBe('');
  });

  it('refuses an unreadable --bot-token-fd descriptor by naming --bot-token-fd, never --secret-fd', async () => {
    const message = await refusedRead({
      stdin: new PassThrough(),
      stdinIsTTY: true,
      fd: 5,
      readFileDescriptor: () => {
        throw new Error('EBADF');
      },
    });
    expect(message).toContain('--bot-token-fd');
    expect(message).not.toContain('--secret-fd');
  });

  it('refuses piped stdin that fails to read with advice to pass --bot-token-fd, never --secret-fd', async () => {
    const stdin = new PassThrough();
    setImmediate(() => {
      stdin.destroy(new Error('EIO'));
    });
    const message = await refusedRead({ stdin, stdinIsTTY: false });
    expect(message).toContain('--bot-token-fd');
    expect(message).not.toContain('--secret-fd');
  });

  it.each([
    {
      command: 'connect',
      run: {
        kind: 'messaging-telegram-connect',
        botTokenFd: undefined,
        confirmAccount: platformUserId,
      },
      readResult: undefined,
    },
    {
      command: 'token replace',
      run: { kind: 'messaging-telegram-token-replace', botTokenFd: undefined },
      readResult: activeChannel({ kind: 'notify' }),
    },
  ] as const)(
    'exits $command with BOT_TOKEN_UNREADABLE and the --bot-token-fd advice on a stuck terminal, before sending a token',
    async ({ run, readResult }) => {
      const harness = messagingWorld(readResult === undefined ? {} : { readResult });
      const { runtime, stdout, stderr } = tokenRuntime({
        stdin: new StuckTerminal(),
        stdinIsTTY: true,
      });
      const exitCode = await Effect.runPromise(
        runMessagingCommand(run, messagingRuntime(runtime, harness.connection, markerGate())),
      );
      expect(exitCode).toBe(2);
      expect(stdout()).toContain('"code":"BOT_TOKEN_UNREADABLE"');
      expect(stderr()).toContain('--bot-token-fd');
      expect(stderr()).not.toContain('--secret-fd');
      expect(operations(harness.world)).not.toContain('messaging.channel.connect');
      expect(operations(harness.world)).not.toContain('messaging.channel.credential.replace');
    },
  );
});

const statusCheck = checkWith('stendar messaging status');

const lostMessagingSteps = [
  {
    command: 'messaging telegram connect',
    step: 'its connect step',
    write: 'messaging.channel.connect',
    input: connectCommand(platformUserId),
    readResult: undefined,
    printedBefore: 0,
  },
  {
    command: 'messaging telegram connect',
    step: 'its confirm step',
    write: 'messaging.channel.confirm',
    input: connectCommand(platformUserId),
    readResult: undefined,
    printedBefore: 1,
  },
  {
    command: 'messaging telegram decisions',
    step: 'a change that weakens them',
    write: 'messaging.channel.decision-settings.change',
    input: decisionsCommand(
      MessagingDecisionSettingsSchema.parse({
        kind: 'approve_and_reject',
        cap: { kind: 'bounded', amount: '1000' },
      }),
      true,
    ),
    readResult: activeChannel({ kind: 'notify' }),
    printedBefore: 0,
  },
  {
    command: 'messaging telegram decisions',
    step: 'a change that narrows them',
    write: 'messaging.channel.decision-settings.reduce',
    input: decisionsCommand(rejectOnly, false),
    readResult: activeChannel({
      kind: 'approve_and_reject',
      cap: { kind: 'bounded', amount: '1000' },
    }),
    printedBefore: 0,
  },
] as const;

describe.each(lostMessagingSteps)(
  '$command, at $step',
  ({ write, input, readResult, printedBefore }) => {
    it.each(postHandlerAnswers)(
      'reports a $status $code as outcome-unknown that may still complete, names stendar messaging status as the check, and exits 6',
      async (answer) => {
        const harness = messagingWorld({
          dropReplyOf: write,
          lostReply: () => outcomeUnknownAt(answer, write, undefined, false),
          ...(readResult === undefined ? {} : { readResult }),
        });

        const exitCode = await harness.run(input);
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        const lines = harness.stdout().trimEnd().split('\n');

        expect(lines).toHaveLength(printedBefore + 1);
        expectOutcomeUnknown(
          { exitCode, stdout: lines.at(-1) ?? '', stderr: harness.stderr() },
          { answer, operationId: write, idempotencyKey: null, next: statusCheck },
        );
      },
    );

    it('keeps a 429 RATE_LIMITED refusal sent before any handler runs as the protocol error it was', async () => {
      const harness = messagingWorld({
        refuseReplyOf: write,
        ...(readResult === undefined ? {} : { readResult }),
      });

      await expect(harness.run(input)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      expect(harness.stdout()).not.toContain('outcome-unknown');
    });
  },
);

it('keeps the start link a lost confirm answer follows on stdout before the outcome-unknown envelope', async () => {
  const [answer] = postHandlerAnswers;
  assert(answer !== undefined);
  const harness = messagingWorld({
    dropReplyOf: 'messaging.channel.confirm',
    lostReply: () => outcomeUnknownAt(answer, 'messaging.channel.confirm', undefined, false),
  });

  await harness.run(connectCommand(platformUserId));
  const [startLink, unknown] = harness.stdout().trimEnd().split('\n');

  expect(JSON.parse(startLink ?? '')).toMatchObject({ kind: 'start-link', channelId });
  expect(JSON.parse(unknown ?? '')).toEqual(
    failureEnvelope({
      kind: 'outcome-unknown',
      code: answer.code,
      operationId: 'messaging.channel.confirm',
      idempotencyKey: null,
    }),
  );
});

it('prints the outcome-unknown envelope with the request ID the connection last sent', async () => {
  const lastRequestId = `req_${'e'.repeat(32)}`;
  const [answer] = postHandlerAnswers;
  assert(answer !== undefined);
  const harness = messagingWorld({
    dropReplyOf: 'messaging.channel.connect',
    lostReply: () => outcomeUnknownAt(answer, 'messaging.channel.connect', undefined, false),
    lastRequestId,
  });

  expect(await harness.run(connectCommand(platformUserId))).toBe(6);
  expect(JSON.parse(harness.stdout())).toMatchObject({
    requestId: lastRequestId,
    result: { kind: 'outcome-unknown', operationId: 'messaging.channel.connect' },
  });
});
