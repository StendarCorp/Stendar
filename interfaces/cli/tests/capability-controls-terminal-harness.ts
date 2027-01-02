import { Command } from 'commander';
import { Effect } from 'effect';
import { executeCuratedCommand, type CuratedConnection } from '../src/integration/curated.js';
import { registerCapabilityControlsCommands } from '../src/integration/curated-capability-controls.js';
import { readCommandSecret, typedAheadRuling } from '../src/integration/secret-input.js';
import { markerGate } from '../src/integration/login-passphrase.js';
import { holdUntilReleased } from './pty-driver.js';
import { promptedBy, requestedByAgent } from './request-requester-fixture.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const kind = process.argv[2];
if (kind !== 'decide' && kind !== 'enable-live') {
  throw new Error('usage: capability-controls-terminal-harness.ts decide|enable-live');
}

const requestId = `ccr_${'a'.repeat(32)}`;
const bindingId = `con_${'b'.repeat(32)}`;
const revisionDigest = 'a'.repeat(64);
const proposedDocument = {
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['market'],
  instruments: { kind: 'list', instrumentIds: ['ETH-USD'] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '250' },
    rollingNotional: { kind: 'value', notional: '500', windowMilliseconds: 86_400_000 },
    rollingOrderCount: { kind: 'value', count: 20, windowMilliseconds: 3_600_000 },
  },
  weakRecovery: 'refused',
  worstPriceMargin: '0.01',
};
const defaultDocument = {
  liveExecutionEnabled: false,
  allowLiveTrading: false,
  liveOrderTypes: [],
  instruments: { kind: 'list', instrumentIds: [] },
  limits: {
    perOrderNotional: { kind: 'unset' },
    rollingNotional: { kind: 'unset' },
    rollingOrderCount: { kind: 'unset' },
  },
  weakRecovery: 'refused',
  worstPriceMargin: '0.01',
};
const pendingRequest = {
  id: requestId,
  state: 'pending',
  recordVersion: 1,
  revisionDigest,
  decisionEpoch: 1,
  requester: requestedByAgent,
  assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
};
const proposal = {
  kind: 'change_capability_controls',
  bindingId,
  document: proposedDocument,
  expectedVersion: 0,
};
const liveDisclosure = {
  code: 'exchange.live.v2',
  version: 2,
  text: 'Live trading can place Coinbase orders using real funds. By default, you approve each order unless a standing authorization covers it. You can set a policy to allow matching orders automatically. Your trading limits always apply.',
};
const daemonAnswers: Readonly<Record<string, unknown>> = {
  'authority.control-change.read': {
    kind: 'visible',
    prompt: {
      ...promptedBy(pendingRequest.id),
      material: { ...proposal, changes: { kind: 'not_compared' }, disclosures: [liveDisclosure] },
    },
    sameTerms: null,
    request: { ...pendingRequest, proposal },
  },
  'authority.capability-controls.read': {
    kind: 'controls',
    controls: [{ kind: 'controls', bindingId, document: defaultDocument, version: 0 }],
  },
  'authority.control-change.create': {
    kind: 'accepted',
    sameTerms: null,
    request: pendingRequest,
  },
  'authority.decision.begin': {
    kind: 'begun',
    challengeId: 'challenge-1',
    challenge: 'Y2hhbGxlbmdl',
    prompt: {
      kind: 'decision-prompt',
      requestVersion: 1,
      revisionDigest,
      route: { assignmentVersion: 1 },
    },
  },
  'authority.decision.accept': { kind: 'decided', outcome: 'accepted', credentialId: null },
};

const operations: string[] = [];
const connection: CuratedConnection = {
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke: async (operationId: string) => {
    operations.push(operationId);
    if (!(operationId in daemonAnswers)) throw new Error(`unexpected operation ${operationId}`);
    return daemonAnswers[operationId];
  },
  beginFreshChallenge: async () => {
    throw new Error('capability control commands never use the fresh challenge path');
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
    clientTimestamp: '2026-11-15T12:00:30.000Z',
    signature: 'proof-signature',
  }),
  session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
};

const stdin = process.stdin;
const switchRawMode = stdin.setRawMode.bind(stdin);
const refusesRestore = process.env.STENDAR_HARNESS_REFUSE_TERMINAL_RESTORE === '1';
const loginAtTerminal = process.env.STENDAR_HARNESS_LOGIN_AT_TERMINAL === '1';
let announcesRawMode = !loginAtTerminal;
stdin.setRawMode = (mode: boolean) => {
  if (!mode && refusesRestore && stdin.isRaw) {
    throw new Error('EIO: terminal mode could not be set');
  }
  const switched = switchRawMode(mode);
  if (mode && announcesRawMode) {
    process.stderr.write('[harness] raw mode on\n');
    holdUntilReleased();
  }
  return switched;
};

process.on('exit', () => {
  process.stderr.write(`[harness] operations ${JSON.stringify(operations)}\n`);
});

const runtime = {
  stdout: process.stdout,
  stderr: process.stderr,
  connect: () => connection,
  writeDescriptor: () => undefined,
  input: {
    stdin,
    stdinIsTTY: stdin.isTTY,
    readFileDescriptor: () => Buffer.alloc(0),
    env: {},
    markerGate: markerGate(),
  },
};

if (loginAtTerminal) {
  const login = await Effect.runPromise(
    readCommandSecret({
      stdin,
      stderr: process.stderr,
      stdinIsTTY: true,
      secretFd: undefined,
      login: true,
      prompt: 'Login passphrase: ',
      readFileDescriptor: () => Buffer.alloc(0),
      readLimit: 8192,
      typedAhead: typedAheadRuling('keep'),
    }),
  );
  if (login.kind !== 'secret') {
    throw new Error(`[harness] login passphrase refused: ${login.message}`);
  }
  login.wipe();
  process.stderr.write('[harness] login passphrase read\n');
  announcesRawMode = true;
}

const program = new Command();
program.exitOverride();
registerCapabilityControlsCommands(program, (command, prepare) => {
  command.action(async (...args: unknown[]) => {
    process.exitCode = await executeCuratedCommand(prepare(...args).command, runtime);
  });
});

if (kind === 'decide') {
  process.exitCode = await executeCuratedCommand(
    {
      kind: 'requests-decide',
      requestId,
      outcome: 'accepted',
      secretOutput: { kind: 'terminal' },
      confirmedNoLimit: new Set(),
    },
    runtime,
  );
} else {
  await program.parseAsync(
    [
      'capability-controls',
      'enable-live',
      bindingId,
      '--order-types',
      'market',
      '--instruments',
      'ETH-USD',
      '--per-order',
      '250',
      '--rolling-notional',
      '500/1d',
      '--rolling-orders',
      '20/1h',
    ],
    { from: 'user' },
  );
}
