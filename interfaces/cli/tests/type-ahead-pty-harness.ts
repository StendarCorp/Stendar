import { readlinkSync, writeFileSync } from 'node:fs';
import { Effect } from 'effect';
import { executeCuratedCommand, type CuratedConnection } from '../src/integration/curated.ts';
import {
  loginPassphraseReadLimit,
  markerConfirmationPrompt,
  markerGate,
  passphraseChannel,
  readLoginPassphrase,
  type PassphraseSource,
} from '../src/integration/login-passphrase.ts';
import {
  harnessLoaded,
  streamedInputArgument,
  streamingStartsMarker,
  streamingStopsMarker,
  widenQuietWindowWhenAsked,
} from './pty-driver.ts';
import { requestedByAgent, requestedByHuman } from './request-requester-fixture.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

harnessLoaded();

const prompts = [
  'standing-authorization',
  'standing-authorization-no-limit',
  'marker',
  'marker-passphrase',
  'valuation',
  'emergency',
  'policy',
  'policy-paged',
] as const;
const [promptArgument, reportPath, inputArgument] = process.argv.slice(2);
widenQuietWindowWhenAsked();

const prompt = prompts.find((candidate) => candidate === promptArgument);
if (prompt === undefined || reportPath === undefined) {
  throw new Error(`usage: type-ahead-pty-harness.ts ${prompts.join('|')} <report path>`);
}

const stallAfterMarkerPrompt = Number(process.env.STENDAR_HARNESS_STALL_AFTER_PROMPT_MILLISECONDS);
if (stallAfterMarkerPrompt > 0) {
  const write = process.stderr.write.bind(process.stderr);
  const stalling = (chunk: string | Uint8Array, ...rest: never[]): boolean => {
    const written = write(chunk, ...rest);
    if (String(chunk).endsWith(markerConfirmationPrompt)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stallAfterMarkerPrompt);
    }
    return written;
  };
  process.stderr.write = stalling as typeof process.stderr.write;
}

const requestId = `ccr_${'a'.repeat(32)}`;
const revisionDigest = 'a'.repeat(64);

const standingAuthorization = {
  kind: 'create_standing_authorization',
  document: {
    subject: { principalKind: 'agent', principalId: 'agent-7' },
    workspaceId: 'ws-main',
    effectType: 'exchange',
    accounts: { kind: 'list', values: ['acct-1'] },
    instruments: { kind: 'any' },
    sides: { kind: 'any' },
    executionPostures: { kind: 'any' },
    executionBindings: { kind: 'any' },
    perActionNotional:
      prompt === 'standing-authorization-no-limit'
        ? { kind: 'unbounded' }
        : { kind: 'bounded', amount: '250' },
    rollingNotional: { kind: 'bounded', amount: '1000', windowMilliseconds: 86_400_000 },
    rollingCount: { kind: 'bounded', count: 5, windowMilliseconds: 86_400_000 },
    expiry: { kind: 'at', expiresAt: '2026-12-31T00:00:00.000Z' },
    composition: { kind: 'standalone_only' },
    uncertainty: { kind: 'none' },
  },
};

const valuationSetting = {
  kind: 'change_valuation_settings',
  setting: { asset: 'USDC', connectorId: 'coinbase-advanced-trade', enabled: true },
  expectedVersion: 0,
};

const emergencyGrant = {
  kind: 'grant_emergency_authority',
  capability: 'resume',
  scope: { kind: 'workspace', workspaceId: `ws-${'x'.repeat(125)}` },
};

const matchesAll = {
  effectTypes: { kind: 'any' },
  accounts: { kind: 'any' },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
};

const policyChange = (ruleCount: number) => ({
  kind: 'change_policy',
  expectedRevision: 4,
  document: {
    defaultDecision: 'deny',
    rules: Array.from({ length: ruleCount }, (_unused, index) => ({
      kind: 'effect_rule',
      name: `allow-${String(index + 1)}`,
      match: matchesAll,
      result: 'allow',
      perActionLimit: { maximumWorstCaseNotional: String(index + 1), onExceed: 'deny' },
    })),
  },
});

const proposals: Readonly<Record<(typeof prompts)[number], unknown>> = {
  'standing-authorization': standingAuthorization,
  'standing-authorization-no-limit': standingAuthorization,
  marker: standingAuthorization,
  'marker-passphrase': standingAuthorization,
  valuation: valuationSetting,
  emergency: emergencyGrant,
  policy: policyChange(4),
  'policy-paged': policyChange(64),
};

const readPrompts: Readonly<Record<(typeof prompts)[number], unknown>> = {
  'standing-authorization': null,
  'standing-authorization-no-limit': null,
  marker: null,
  'marker-passphrase': null,
  valuation: null,
  emergency: { requestId, actor: { kind: 'human', id: 'human-2' } },
  policy: null,
  'policy-paged': null,
};

const printsTerminalPath: readonly (typeof prompts)[number][] = [
  'marker',
  'emergency',
  'policy',
  'policy-paged',
];

if (printsTerminalPath.includes(prompt))
  process.stdout.write(`<<TTY:${readlinkSync('/proc/self/fd/2')}>>\n`);

const streamed = inputArgument === streamedInputArgument;

if (streamed) {
  process.stdout.write(`${streamingStartsMarker}\n`);
  await new Promise<void>((resolve) => {
    process.stdin.once('readable', () => resolve());
  });
}

const operations: string[] = [];

const connection: CuratedConnection = {
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke: async (operationId) => {
    operations.push(operationId);
    switch (operationId) {
      case 'authority.control-change.read':
        return {
          kind: 'visible',
          request: {
            id: requestId,
            state: 'pending',
            recordVersion: 1,
            revisionDigest,
            decisionEpoch: 1,
            requester: prompt === 'emergency' ? requestedByHuman('human-2') : requestedByAgent,
            assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
            proposal: proposals[prompt],
          },
          prompt: readPrompts[prompt],
          sameTerms: null,
        };
      case 'authority.decision.begin':
        return {
          kind: 'begun',
          challengeId: 'challenge-1',
          challenge: 'Y2hhbGxlbmdl',
          prompt: {
            kind: 'decision-prompt',
            requestVersion: 1,
            revisionDigest,
            route: { assignmentVersion: 1 },
          },
        };
      case 'authority.decision.accept':
        return { kind: 'decided', outcome: 'accepted' };
      default:
        throw new Error(`unexpected operation ${operationId}`);
    }
  },
  beginFreshChallenge: async () => {
    throw new Error('requests decide never uses the fresh challenge path');
  },
  decisionSignature: () => 'decision-signature',
  lastRequestId: () => undefined,
  reply: withoutReplies,
  sessionProof: (methodId, _payload, proofRequestId) => ({
    runtimeInstanceId: 'runtime-1',
    sessionId: 'session-1',
    use: { kind: 'method', methodId },
    payloadDigest: 'a'.repeat(64),
    requestId: proofRequestId,
    clientTimestamp: '2026-11-16T12:00:30.000Z',
    signature: 'proof-signature',
  }),
  session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
};

const decided = async (): Promise<unknown> => {
  const exitCode = await executeCuratedCommand(
    {
      kind: 'requests-decide',
      requestId,
      outcome: 'accepted',
      secretOutput: { kind: 'terminal' },
      confirmedNoLimit: new Set(),
    },
    {
      stdout: process.stdout,
      stderr: process.stderr,
      connect: () => connection,
      writeDescriptor: () => undefined,
      input: {
        stdin: process.stdin,
        stdinIsTTY: process.stdin.isTTY === true,
        readFileDescriptor: () => Buffer.alloc(0),
        env: {},
        markerGate: markerGate(),
      },
    },
  );
  return {
    exitCode,
    decisionCalls: operations.filter((operation) => operation.startsWith('authority.decision.')),
  };
};

const source: PassphraseSource = {
  stdin: process.stdin,
  stderr: process.stderr,
  stdinIsTTY: process.stdin.isTTY === true,
  readFileDescriptor: () => {
    throw new Error('the confirmation uses the terminal');
  },
  env: { CLAUDECODE: '1' },
  platform: process.platform,
  controllingTerminal: () => ({
    input: process.stdin,
    output: process.stderr,
    release: () => undefined,
  }),
};

const confirmed = (): Promise<unknown> =>
  Effect.runPromise(
    markerGate().confirm(source, passphraseChannel({ stdinIsTTY: false, descriptor: 3 })),
  );

const passphraseAtTerminal = async (): Promise<unknown> => {
  const taken = await Effect.runPromise(
    readLoginPassphrase({
      source,
      purpose: 'login',
      readLimit: loginPassphraseReadLimit,
      automation: false,
    }),
  );
  if (taken.kind === 'rejected') return { read: `rejected: ${taken.message}` };
  const text = taken.reveal((passphrase) => passphrase);
  taken.wipe();
  return { read: text };
};

const reported = (): Promise<unknown> => {
  if (prompt === 'marker') return confirmed();
  if (prompt === 'marker-passphrase') return passphraseAtTerminal();
  return decided();
};

const report = await reported();
if (streamed) process.stdout.write(`${streamingStopsMarker}\n`);
writeFileSync(reportPath, `${JSON.stringify(report)}\n`);
