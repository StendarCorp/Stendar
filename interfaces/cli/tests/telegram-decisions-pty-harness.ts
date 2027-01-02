import { writeFileSync } from 'node:fs';
import { Effect } from 'effect';
import { MessagingDecisionSettingsSchema } from '@stendar/control/authority/messaging';
import { messagingRuntime } from '../src/integration/curated.ts';
import { markerGate } from '../src/integration/login-passphrase.ts';
import {
  runMessagingCommand,
  type MessagingCommand,
  type MessagingConnection,
} from '../src/integration/curated-messaging.ts';
import type { IntegrationRuntime } from '../src/integration/execute.ts';
import { harnessLoaded, holdUntilReleased } from './pty-driver.ts';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

harnessLoaded();

const flows = ['capped', 'no-limit', 'no-limit-accepted-weakness', 'connect'] as const;
type Flow = (typeof flows)[number];

const [flowArgument, reportPath] = process.argv.slice(2);
const flow = flows.find((candidate) => candidate === flowArgument);
if (flow === undefined || reportPath === undefined) {
  throw new Error(`usage: telegram-decisions-pty-harness.ts ${flows.join('|')} <report path>`);
}

const channelId = `mch_${'a'.repeat(32)}`;
const botTokenFd = 7;
const operations: string[] = [];
const settingsChanges: unknown[] = [];
const confirmedAccounts: unknown[] = [];

const channelRead = (current: Flow) =>
  current === 'connect'
    ? {
        kind: 'channels',
        channels: [
          {
            channelId,
            channelKind: 'telegram',
            state: 'awaiting_confirmation',
            version: 2,
            pendingAccount: { platformUserId: 999_001, displayName: 'Someone Else' },
          },
        ],
      }
    : {
        kind: 'channels',
        channels: [
          {
            channelId,
            channelKind: 'telegram',
            state: 'active',
            version: 3,
            decisionSettings: { kind: 'notify' },
          },
        ],
      };

const connection: MessagingConnection = {
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke: async (operationId, input) => {
    operations.push(operationId);
    switch (operationId) {
      case 'messaging.channels.read':
        return channelRead(flow);
      case 'messaging.channel.connect':
        return {
          kind: 'started',
          channelId,
          version: 1,
          botUsername: 'stendar_test_bot',
          startCode: 'AbCdEfGhIjKlMnOpQrStUv',
          startCodeExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
      case 'messaging.channel.confirm':
        confirmedAccounts.push(input);
        return { kind: 'confirmed', channelId, version: 3 };
      case 'messaging.channel.cancel':
        return { kind: 'cancelled', channelId, version: 3 };
      case 'messaging.channel.decision-settings.change':
        settingsChanges.push(
          typeof input === 'object' && input !== null && 'settings' in input
            ? input.settings
            : undefined,
        );
        return { kind: 'changed', channelId, version: 4 };
      default:
        throw new Error(`unexpected operation ${operationId}`);
    }
  },
  wait: async (input) => ({
    kind: 'record-changed',
    version: { value: input.lastObservedVersion + 1 },
  }),
  beginFreshChallenge: async () => ({
    kind: 'challenge',
    challengeId: 'challenge-1',
    challenge: 'Y2hhbGxlbmdl',
  }),
  decisionSignature: () => 'decision-signature',
  lastRequestId: () => undefined,
  reply: withoutReplies,
  sessionProof: (methodId, _payload, requestId) => ({
    runtimeInstanceId: 'runtime-1',
    sessionId: 'session-1',
    use: { kind: 'method', methodId },
    payloadDigest: 'a'.repeat(64),
    requestId,
    clientTimestamp: '2026-11-17T00:00:00.000Z',
    signature: 'proof-signature',
  }),
  session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
};

const runtime: IntegrationRuntime = {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  env: {},
  platform: process.platform,
  stdinIsTTY: process.stdin.isTTY === true,
  readFileDescriptor: ({ fd }) =>
    fd === botTokenFd ? Buffer.from(`7000001:AAH${'q'.repeat(32)}\n`) : Buffer.alloc(0),
  setExitCode: () => undefined,
  exitCode: () => 0,
};

const command = (current: Flow): MessagingCommand =>
  current === 'connect'
    ? { kind: 'messaging-telegram-connect', botTokenFd, confirmAccount: undefined }
    : {
        kind: 'messaging-telegram-decisions',
        settings: MessagingDecisionSettingsSchema.parse({
          kind: 'approve_and_reject',
          cap: current === 'capped' ? { kind: 'bounded', amount: '100' } : { kind: 'unbounded' },
        }),
        acceptWeakness: current === 'no-limit-accepted-weakness',
        confirmedNoLimit: new Set(),
      };

const stdin = process.stdin;
const switchRawMode = stdin.setRawMode.bind(stdin);
stdin.setRawMode = (mode: boolean) => {
  const switched = switchRawMode(mode);
  if (mode) {
    process.stderr.write('[harness] raw mode on\n');
    holdUntilReleased();
  }
  return switched;
};

const exitCode = await Effect.runPromise(
  runMessagingCommand(command(flow), messagingRuntime(runtime, connection, markerGate())),
);
writeFileSync(
  reportPath,
  `${JSON.stringify({ exitCode, operations, settingsChanges, confirmedAccounts })}\n`,
);
