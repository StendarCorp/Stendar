import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { Effect } from 'effect';
import {
  MessagingChannelIdSchema,
  MessagingDecisionSettingsSchema,
} from '@stendar/control/authority/messaging';
import {
  decisionMaterialDigest,
  type DecisionMaterial,
} from '@stendar/control/authority/proposals';
import {
  executeCuratedCommand,
  messagingRuntime,
  relayRuntime,
  type CuratedConnection,
} from '../src/integration/curated.ts';
import { runRelayCommand } from '../src/integration/curated-relay.ts';
import { registerCapabilityControlsCommands } from '../src/integration/curated-capability-controls.ts';
import { standingRequestCommand } from '../src/integration/curated-standing-authorizations.ts';
import {
  runMessagingCommand,
  type MessagingCommand,
  type MessagingConnection,
} from '../src/integration/curated-messaging.ts';
import { record } from '../src/integration/curated-support.ts';
import type { IntegrationRuntime } from '../src/integration/execute.ts';
import { runIntegrationArgv } from '../src/integration/index.ts';
import { localCredentialStore } from '../src/integration/credential-store.ts';
import { agentClientDefaultScopes } from '../src/integration/agent-credential-issuance.ts';
import { runMcpSetupCommand } from '../src/integration/mcp-setup.ts';
import { nodeMcpClientHost } from '../src/integration/mcp-client-host.ts';
import { noWindowsMounts } from '../src/integration/host-platform.ts';
import { nodeStateFileSystem } from '@stendar/control/resources/state-file';
import { agentCredentialFile, parseAgentCredentialName } from '@stendar/control/lifecycle';
import {
  markerGate,
  passphraseChannel,
  type PassphraseSource,
} from '../src/integration/login-passphrase.ts';
import { preparatoryCalls } from './consent-inventory.ts';
import {
  harnessLoaded,
  heldMarker,
  holdSignal,
  holdUntilReleased,
  resumedMarker,
  streamedInputArgument,
  streamingStartsMarker,
  streamingStopsMarker,
  widenQuietWindowWhenAsked,
} from './pty-driver.ts';
import { promptedBy, requestedByAgent, requestedByHuman } from './request-requester-fixture.js';

harnessLoaded();

const consentSites = [
  'emergency',
  'policy',
  'credential-issue',
  'credential-scopes',
  'route-management',
  'capability-controls-accept',
  'capability-controls-enable-live',
  'valuation',
  'standing-authorization-accept',
  'standing-authorization-request',
  'telegram-connect',
  'telegram-decisions',
  'relay-decisions',
  'login-marker',
  'setup-route',
  'setup-recovery-codes',
  'proposal-approve',
  'mcp-setup-attendance',
  'proposal-review',
  'coinbase-settlement',
  'owner-association-offer',
  'owner-association-no-expiry',
  'owner-confirmation-confirm',
] as const;

type ConsentSite = (typeof consentSites)[number];

const [siteArgument, reportPath, inputArgument] = process.argv.slice(2);
widenQuietWindowWhenAsked();
const site = consentSites.find((candidate) => candidate === siteArgument);
if (site === undefined || reportPath === undefined) {
  throw new Error(`usage: consent-pty-harness.ts ${consentSites.join('|')} <report path>`);
}

const requestId = `ccr_${'a'.repeat(32)}`;
const bindingId = `con_${'b'.repeat(32)}`;
const channelId = `mch_${'a'.repeat(32)}`;
const revisionDigest = 'a'.repeat(64);
const botTokenFd = 7;
const actionId = `act_${'c'.repeat(32)}`;
const planDigest = 'b'.repeat(64);
const issuedCredentialId = `ncr_${'1'.repeat(32)}`;
const enrollmentRequestId = `cer_${'e'.repeat(32)}`;
const enrollmentClaimId = `ccl_${'f'.repeat(32)}`;
const coinbaseKeyFd = 9;

const decisionMaterial: DecisionMaterial = {
  revision: 'decision-material.v1',
  effectType: 'exchange_order',
  title: 'Buy 0.1 BTC-USD',
  lines: [
    { label: 'Account', value: `acct_${'d'.repeat(32)}`, disclosureClass: 'identifier' },
    { label: 'Side', value: 'buy', disclosureClass: 'terms' },
    { label: 'Quantity', value: '0.1', disclosureClass: 'terms' },
  ],
  consequences: 'Places one market order on the venue.',
  feeExplanation: 'Fees are at most 1 USD.',
  expiresAt: '2026-12-31T00:00:00.000Z',
};

const standingDocument = {
  subject: { principalKind: 'agent', principalId: 'agent-7' },
  workspaceId: 'ws-main',
  effectType: 'exchange',
  accounts: { kind: 'list', values: ['acct-1'] },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
  executionBindings: { kind: 'any' },
  perActionNotional: { kind: 'unbounded' },
  rollingNotional: { kind: 'bounded', amount: '1000', windowMilliseconds: 86_400_000 },
  rollingCount: { kind: 'bounded', count: 5, windowMilliseconds: 86_400_000 },
  expiry: { kind: 'at', expiresAt: '2026-12-31T00:00:00.000Z' },
  composition: { kind: 'standalone_only' },
  uncertainty: { kind: 'none' },
};

const capabilityControlsDocument = {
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

const defaultControlsDocument = {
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

const matchesAll = {
  effectTypes: { kind: 'any' },
  accounts: { kind: 'any' },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
};

const scopes = ['account:read', 'audit:read', 'proposal:create', 'execution:read'];

const proposals: Readonly<Partial<Record<ConsentSite, unknown>>> = {
  emergency: {
    kind: 'grant_emergency_authority',
    capability: 'resume',
    scope: { kind: 'workspace', workspaceId: 'ws-main' },
  },
  policy: {
    kind: 'change_policy',
    expectedRevision: 4,
    document: {
      defaultDecision: 'deny',
      rules: Array.from({ length: 4 }, (_unused, index) => ({
        kind: 'effect_rule',
        name: `allow-${String(index + 1)}`,
        match: matchesAll,
        result: 'allow',
        perActionLimit: { maximumWorstCaseNotional: String(index + 1), onExceed: 'deny' },
      })),
    },
  },
  'credential-issue': {
    kind: 'issue_credential',
    principalKind: 'agent',
    displayName: 'research worker',
    scopes,
    expiresAt: '2026-12-16T14:00:00.000Z',
  },
  'credential-scopes': {
    kind: 'change_credential_scopes',
    credentialId: 'cred_worker',
    scopes,
    expectedCredentialVersion: 3,
  },
  'route-management': {
    kind: 'change_route_management_grant',
    targetHumanId: 'human-2',
    change: 'grant',
    expectedGrantVersion: 1,
  },
  'capability-controls-accept': {
    kind: 'change_capability_controls',
    bindingId,
    document: capabilityControlsDocument,
    expectedVersion: 0,
  },
  valuation: {
    kind: 'change_valuation_settings',
    setting: { asset: 'USDC', connectorId: 'coinbase-advanced-trade', enabled: true },
    expectedVersion: 0,
  },
  'standing-authorization-accept': {
    kind: 'create_standing_authorization',
    document: standingDocument,
  },
};

const pendingRequest = {
  id: requestId,
  state: 'pending',
  recordVersion: 1,
  revisionDigest,
  decisionEpoch: 1,
  requester: site === 'emergency' ? requestedByHuman('human-2') : requestedByAgent,
  assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
};

const telegramChannels = (current: ConsentSite) =>
  current === 'relay-decisions'
    ? {
        kind: 'channels',
        channels: [
          {
            channelId,
            channelKind: 'paired-phone',
            state: 'active',
            version: 3,
            name: 'Phone',
            decisionSettings: { kind: 'notify' },
          },
        ],
      }
    : current === 'telegram-connect'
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

const unassigned = process.env.STENDAR_HARNESS_UNASSIGNED === '1';
const readPrompts: Readonly<Partial<Record<ConsentSite, unknown>>> = {
  emergency: { requestId, actor: { kind: 'human', id: 'human-2' } },
  'capability-controls-accept': {
    ...promptedBy(requestId),
    material: {
      kind: 'change_capability_controls',
      bindingId,
      document: capabilityControlsDocument,
      expectedVersion: 0,
      changes: { kind: 'not_compared' },
      disclosures: [
        {
          code: 'exchange.live.v2',
          version: 2,
          text: 'Live trading can place Coinbase orders using real funds. By default, you approve each order unless a standing authorization covers it. You can set a policy to allow matching orders automatically. Your trading limits always apply.',
        },
      ],
    },
  },
};

let routed = false;

const offerDigest = 'd'.repeat(64);
const offerTerms = {
  revision: 2,
  ownerId: 'human-1',
  ownerAuthorityEpoch: 1,
  credentialId: issuedCredentialId,
  agentId: 'agent-1',
  credentialScopes: ['actions:read', 'audit:read'],
  credentialExpiresAt: '2027-03-01T00:00:00.000Z',
  access: 'unrestricted',
  expiresAt: site === 'owner-association-no-expiry' ? null : '2027-01-20T00:00:00.000Z',
  ownerView: ['action.list', 'audit.read'],
  ownerDecisions: [
    { operationId: 'action.restart-hold.clear', ownerConfirms: 'always' },
    { operationId: 'authority.emergency.resume', ownerConfirms: 'always' },
  ],
};

const waitingOwnerAsk = {
  confirmationId: `oco_${'8'.repeat(32)}`,
  operationId: 'authority.emergency.resume',
  inputJson: JSON.stringify({
    idempotencyKey: 'resume-1',
    callerRequestId: 'caller-1',
    scope: { kind: 'global' },
  }),
  inputDigest: '9'.repeat(64),
  judgedFactJson: JSON.stringify({ kind: 'read', value: ['emr_1'] }),
  credentialId: issuedCredentialId,
  agentId: 'agent-1',
  associationId: `cra_${'6'.repeat(32)}`,
  createdAt: '2026-12-21T00:00:00.000Z',
  expiresAt: '2026-12-21T00:10:00.000Z',
  state: 'pending',
  resolvedAt: null,
};

const answers = (operationId: string, input: unknown): unknown => {
  switch (operationId) {
    case 'authority.routing.retry':
      routed = true;
      return { kind: 'assigned' };
    case 'authority.control-change.read':
      return {
        kind: 'visible',
        request: {
          ...pendingRequest,
          ...(unassigned && !routed ? { assignment: null } : {}),
          proposal: proposals[site],
        },
        prompt: readPrompts[site] ?? null,
        sameTerms: null,
      };
    case 'authority.capability-controls.read':
      return {
        kind: 'controls',
        controls: [{ kind: 'controls', bindingId, document: defaultControlsDocument, version: 0 }],
      };
    case 'authority.control-change.same-terms':
      return { kind: 'previewed', sameTerms: null };
    case 'authority.control-change.create':
      return { kind: 'accepted', sameTerms: null, request: pendingRequest };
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
      return {
        kind: 'decided',
        outcome: 'accepted',
        credentialId:
          site === 'mcp-setup-attendance' || site === 'credential-issue'
            ? issuedCredentialId
            : null,
      };
    case 'authority.issuance-secret.reveal':
      return {
        kind: 'revealed',
        credentialId: issuedCredentialId,
        secret: `stendar_credential_${issuedCredentialId}_${'S'.repeat(43)}`,
      };
    case 'authority.proposal-assignments.list':
      return {
        kind: 'listed',
        proposals: [
          {
            actionId,
            actionVersion: 1,
            planDigest,
            materialDigest: decisionMaterialDigest(decisionMaterial),
            assignmentVersion: 1,
            decisionEpoch: 1,
            humanAuthorityEpoch: 1,
            material: decisionMaterial,
          },
        ],
        nextCursor: null,
      };
    case 'authority.proposal-decision.begin':
      return {
        kind: 'begun',
        challengeId: 'challenge-1',
        challenge: 'Y2hhbGxlbmdl',
        expected: { actionVersion: 1, planDigest, assignmentVersion: 1 },
        prompt: {
          revision: 'proposal-decision-prompt.v1',
          kind: 'decision-prompt',
          requestId: actionId,
          requestKind: decisionMaterial.effectType,
          requestVersion: 1,
          actor: { kind: 'agent', id: 'agent-1' },
          route: {
            selectorKey: 'default',
            routeRevision: 1,
            assignedHumanId: 'human-1',
            assignmentVersion: 1,
          },
          expiresAt: '2026-12-31T00:00:00.000Z',
          challengeExpiresAt: '2026-12-31T00:00:00.000Z',
          disclosureDigest: decisionMaterialDigest(decisionMaterial),
          revisionDigest: planDigest,
          consequences: decisionMaterial.consequences,
          authorityRequested: 'financial_authority',
          allowedDecisions: ['approved_once', 'changes_requested', 'rejected'],
          material: decisionMaterial,
        },
      };
    case 'authority.proposal-decision.approve':
      return { kind: 'decided', outcome: 'approved_once', actionId, version: 2 };
    case 'identity.credentials.list':
      return record(record(input)?.only)?.kind === 'agent-name'
        ? { kind: 'credentials-under-name', credentials: [], revokedCredentialsExist: false }
        : { kind: 'credentials', credentials: [] };
    case 'authority.card-approval-cap.read':
      return { kind: 'cap', setting: { kind: 'unset', version: 0 } };
    case 'authority.agent-card-approvals.set':
      return {
        kind: 'set',
        credentialId: issuedCredentialId,
        setting: { approvals: { kind: 'on', cap: { kind: 'none' }, endsAt: null }, version: 1 },
      };
    case 'messaging.channels.read':
      return telegramChannels(site);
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
      return { kind: 'confirmed', channelId, version: 3 };
    case 'messaging.channel.cancel':
      return { kind: 'cancelled', channelId, version: 3 };
    case 'messaging.channel.decision-settings.change':
      return { kind: 'changed', channelId, version: 4 };
    case 'connections.enrollment-request.create':
      return { kind: 'accepted', request: { requestId: enrollmentRequestId } };
    case 'connections.enrollment-request.claim':
      return {
        kind: 'accepted',
        claim: { claimId: enrollmentClaimId, requestId: enrollmentRequestId },
      };
    case 'identity.owner.confirmations.list':
      return { kind: 'listed', confirmations: [waitingOwnerAsk], nextAfter: null };
    case 'identity.owner.confirmation.confirm':
      return {
        kind: 'confirmed',
        confirmation: {
          ...waitingOwnerAsk,
          state: 'confirmed',
          resolvedAt: '2026-12-21T00:01:00.000Z',
        },
        invocation: { kind: 'succeeded', resultKind: 'resumed' },
      };
    case 'identity.owner.association.offer.preview':
      return {
        kind: 'previewed',
        terms: offerTerms,
        termsDigest: offerDigest,
        confirmations: ['same-computer'],
      };
    case 'identity.owner.association.offer.create':
      return {
        kind: 'offered',
        offer: {
          offerId: `cao_${'7'.repeat(32)}`,
          terms: offerTerms,
          termsDigest: offerDigest,
          confirmation: 'same-computer',
          state: 'pending',
          createdAt: '2026-12-21T00:00:00.000Z',
          offerExpiresAt: '2026-12-21T00:10:00.000Z',
          resolvedAt: null,
          associationId: null,
        },
      };
    case 'connections.enrollment-request.fulfill':
      return { kind: 'accepted', connection: { warnings: [] }, riskNotice: false };
    default:
      throw new Error(`unexpected operation ${operationId}`);
  }
};

const operations: string[] = [];

const connection: CuratedConnection & MessagingConnection = {
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke: async (operationId: string, input?: unknown) => {
    operations.push(operationId);
    return answers(operationId, input);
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
  sessionProof: (methodId, _payload, proofRequestId) => ({
    runtimeInstanceId: 'runtime-1',
    sessionId: 'session-1',
    use: { kind: 'method', methodId },
    payloadDigest: 'a'.repeat(64),
    requestId: proofRequestId,
    clientTimestamp: '2026-11-20T12:00:30.000Z',
    signature: 'proof-signature',
  }),
  session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
};

const startingSize = /^(\d+)x(\d+)$/u.exec(process.env.STENDAR_HARNESS_TERMINAL ?? '');
const sizeSignalWaitMilliseconds = 2000;
const sizeSignalQuietMilliseconds = 200;

if (startingSize !== null) {
  const [, rows = '', columns = ''] = startingSize;
  const signalled = new Promise<void>((resolve) => {
    let quiet: NodeJS.Timeout | undefined;
    const settle = (): void => {
      clearTimeout(limit);
      clearTimeout(quiet);
      process.off('SIGWINCH', signalledOnce);
      resolve();
    };
    const signalledOnce = (): void => {
      clearTimeout(quiet);
      quiet = setTimeout(settle, sizeSignalQuietMilliseconds);
    };
    const limit = setTimeout(settle, sizeSignalWaitMilliseconds);
    process.on('SIGWINCH', signalledOnce);
  });
  spawnSync('stty', ['rows', rows, 'cols', columns], { stdio: ['inherit', 'ignore', 'ignore'] });
  await signalled;
}

if (process.stdin.isTTY) {
  process.stdout.write(
    `<<TTY:${readlinkSync('/proc/self/fd/0')}>><<PID:${String(process.pid)}>>\n`,
  );
}

const heldMilliseconds = 500;

process.on(holdSignal, () => {
  process.stdout.write(`${heldMarker}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, heldMilliseconds);
});

const streamed = inputArgument === streamedInputArgument;
if (streamed) {
  process.stdout.write(`${streamingStartsMarker}\n`);
  await new Promise<void>((resolve) => {
    process.stdin.once('readable', () => resolve());
  });
}

const stallAfter = process.env.STENDAR_HARNESS_STALL_AFTER;
const stallBefore = process.env.STENDAR_HARNESS_STALL_BEFORE;
const marksResumed = process.env.STENDAR_HARNESS_MARK_RESUMED === '1';
if (stallAfter !== undefined || stallBefore !== undefined) {
  const writeStderr = process.stderr.write.bind(process.stderr);
  let stalled = false;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
    if (!stalled && stallBefore !== undefined && String(chunk).endsWith(stallBefore)) {
      stalled = true;
      process.stdout.write(`${heldMarker}\n`);
      holdUntilReleased();
    }
    const written = writeStderr(chunk, ...rest);
    if (!stalled && stallAfter !== undefined && String(chunk).endsWith(stallAfter)) {
      stalled = true;
      holdUntilReleased();
      if (marksResumed) process.stdout.write(`${resumedMarker}\n`);
    }
    return written;
  }) as typeof process.stderr.write;
}

const curatedRuntime = {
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
};

const coinbaseRuntime = {
  ...curatedRuntime,
  env: {},
  input: {
    ...curatedRuntime.input,
    readFileDescriptor: ({ fd }: { readonly fd: number }) =>
      fd === coinbaseKeyFd ? Buffer.from('synthetic coinbase key\n') : Buffer.alloc(0),
  },
};

const integrationRuntime: IntegrationRuntime = {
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

const enableLive = async (): Promise<number> => {
  let exitCode = -1;
  const program = new Command();
  program.exitOverride();
  registerCapabilityControlsCommands(program, (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      exitCode = await executeCuratedCommand(prepare(...args).command, curatedRuntime);
    });
  });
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
  return exitCode;
};

const messagingCommand = (current: ConsentSite): MessagingCommand =>
  current === 'telegram-connect'
    ? { kind: 'messaging-telegram-connect', botTokenFd, confirmAccount: undefined }
    : {
        kind: 'messaging-telegram-decisions',
        settings: MessagingDecisionSettingsSchema.parse({
          kind: 'approve_and_reject',
          cap: { kind: 'unbounded' },
        }),
        acceptWeakness: false,
        confirmedNoLimit: new Set(),
      };

const markerSource: PassphraseSource = {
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

const markerConfirmed = async (): Promise<number> => {
  const confirmation = await Effect.runPromise(
    markerGate().confirm(markerSource, passphraseChannel({ stdinIsTTY: false, descriptor: 3 })),
  );
  if (confirmation.kind === 'cleared') {
    operations.push('login.marker.confirmed');
    return 0;
  }
  process.stderr.write(`${confirmation.message}\n`);
  return 2;
};

const unlockPassphrasePrompt = 'Unlock passphrase: ';

const setupChoiceTaken = async (setup: {
  readonly argv: readonly string[];
  readonly reached: string;
  readonly operation: string;
}): Promise<number> => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-consent-setup-'));
  const config = join(root, 'config');
  const state = join(root, 'state');
  for (const directory of [config, state, join(root, 'home'), join(root, 'tmp')]) {
    mkdirSync(directory, { mode: 0o700 });
  }
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
    const written = write(chunk, ...rest);
    if (process.stderr.isTTY !== true) process.stdout.write(chunk);
    if (String(chunk).includes(setup.reached)) {
      operations.push(setup.operation);
      rmSync(root, { recursive: true, force: true });
      reported(0);
      process.exit(0);
    }
    return written;
  }) as typeof process.stderr.write;
  const exitCode = await runIntegrationArgv([...setup.argv], {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    stdinIsTTY: process.stdin.isTTY === true,
    platform: process.platform,
    env: {
      HOME: join(root, 'home'),
      TMPDIR: join(root, 'tmp'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: join(state, 'protected-secrets.enc.json'),
      PATH: process.env.PATH,
    },
    spawnSetupDaemon: () => {
      throw new Error('the consent harness never starts a daemon');
    },
  });
  rmSync(root, { recursive: true, force: true });
  return exitCode;
};

const attendanceAsked = async (): Promise<number> => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-consent-mcp-'));
  const name = parseAgentCredentialName('claude-code');
  if (name === undefined) throw new Error('fixture credential name is invalid');
  const credentialFile = agentCredentialFile({ configDirectory: root, name });
  try {
    return await Effect.runPromise(
      runMcpSetupCommand(
        {
          kind: 'mcp-setup',
          client: 'claude-code',
          name,
          scopes: agentClientDefaultScopes,
          scopesRequested: false,
          ownerDecisions: false,
          attendance: { kind: 'ask' },
          lifetimeMilliseconds: 86_400_000,
          credentialFile,
          launcher: '/usr/local/bin/stendar-mcp-stdio',
          host: { kind: 'linux' },
          target: { kind: 'own-account' },
          printOnly: true,
        },
        {
          stdout: process.stdout,
          stderr: process.stderr,
          connection,
          now: () => Date.now(),
          credentialStore: (setup) =>
            localCredentialStore(setup.credentialFile, nodeStateFileSystem),
          input: { stdin: process.stdin, stdinIsTTY: process.stdin.isTTY === true },
          clientConfig: nodeMcpClientHost({
            env: { HOME: root, PATH: '' },
            windowsMounts: noWindowsMounts,
          }),
        },
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const exitCodeOf = (current: ConsentSite): Promise<number> => {
  switch (current) {
    case 'mcp-setup-attendance':
      return attendanceAsked();
    case 'setup-route':
      return setupChoiceTaken({
        argv: ['setup', '--recovery-codes', 'decline'],
        reached: unlockPassphrasePrompt,
        operation: 'setup.choice.taken',
      });
    case 'setup-recovery-codes':
      return setupChoiceTaken({
        argv: ['setup', '--route', 'global'],
        reached: unlockPassphrasePrompt,
        operation: 'setup.choice.taken',
      });
    case 'login-marker':
      return markerConfirmed();
    case 'capability-controls-enable-live':
      return enableLive();
    case 'owner-association-offer':
    case 'owner-association-no-expiry':
      return executeCuratedCommand(
        {
          kind: 'owner-associations-offer',
          credentialId: issuedCredentialId,
          expiry:
            current === 'owner-association-no-expiry'
              ? { kind: 'never' }
              : { kind: 'at', expiresAt: '2027-01-20T00:00:00.000Z' },
        },
        curatedRuntime,
      );
    case 'owner-confirmation-confirm':
      return executeCuratedCommand(
        { kind: 'owner-confirmations-confirm', confirmationId: waitingOwnerAsk.confirmationId },
        curatedRuntime,
      );
    case 'standing-authorization-request':
      return executeCuratedCommand(
        standingRequestCommand({ document: standingDocument, expiryFilled: false }, new Set()),
        curatedRuntime,
      );
    case 'telegram-connect':
    case 'telegram-decisions':
      return Effect.runPromise(
        runMessagingCommand(
          messagingCommand(current),
          messagingRuntime(integrationRuntime, connection, markerGate()),
        ),
      );
    case 'relay-decisions':
      return Effect.runPromise(
        runRelayCommand(
          {
            kind: 'relay-devices-decisions',
            channelId: MessagingChannelIdSchema.parse(channelId),
            settings: MessagingDecisionSettingsSchema.parse({
              kind: 'approve_and_reject',
              cap: { kind: 'unbounded' },
            }),
            acceptWeakness: false,
            confirmedNoLimit: new Set(),
          },
          relayRuntime(integrationRuntime, connection, markerGate()),
        ),
      );
    case 'proposal-approve':
      return executeCuratedCommand(
        {
          kind: 'proposals-decide',
          actionId,
          decision: { outcome: 'approved_once', pinPolicyRevision: false, approvalValidity: null },
          cursor: undefined,
        },
        curatedRuntime,
      );
    case 'proposal-review':
      return executeCuratedCommand({ kind: 'proposals-review' }, curatedRuntime);
    case 'coinbase-settlement':
      return executeCuratedCommand(
        {
          kind: 'connections-add',
          label: undefined,
          rail: 'live_rail',
          key: {
            keyName: 'organizations/org-1/apiKeys/key-1',
            settlement: undefined,
            acceptWithdrawalRisk: false,
            keyFd: coinbaseKeyFd,
            loginFromDescriptor: false,
            inputArguments: [],
          },
        },
        coinbaseRuntime,
      );
    case 'capability-controls-accept':
    case 'credential-issue':
    case 'credential-scopes':
    case 'emergency':
    case 'policy':
    case 'route-management':
    case 'standing-authorization-accept':
    case 'valuation':
    default:
      return executeCuratedCommand(
        {
          kind: 'requests-decide',
          requestId,
          outcome: 'accepted',
          secretOutput: { kind: 'terminal' },
          confirmedNoLimit: new Set(),
        },
        curatedRuntime,
      );
  }
};

const unconsented = new Set(Object.keys(preparatoryCalls));

const reported = (exitCode: number): void => {
  if (streamed) process.stdout.write(`${streamingStopsMarker}\n`);
  writeFileSync(
    reportPath,
    `${JSON.stringify({
      exitCode,
      changeCalls: operations.filter((operation) => !unconsented.has(operation)),
      calls: operations,
      terminalModeBeforeExit: process.stdin.isTTY
        ? spawnSync('stty', ['-a'], { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' })
            .stdout
        : null,
    })}\n`,
  );
};

reported(await exitCodeOf(site));
process.exitCode = 0;
