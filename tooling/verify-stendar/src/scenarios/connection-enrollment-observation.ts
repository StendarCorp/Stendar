import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';

import { Secret } from '@stendar/control/resources';
import { listVerificationCustodyHandles } from '@stendar/verification-venue';
import type { CoinbaseFixtureConfigurationInput } from '@stendar/verification-venue/coinbase';
import { Effect } from 'effect';
import { z } from 'zod';

import {
  auditEventTypes,
  auditVerified,
  baseVenueConfiguration,
  createAgentSession,
  enroll,
  freshIdentity,
  outputKind,
  parsedStdoutOrUndefined,
  runHuman,
  trustedClockDeadlineMilliseconds,
  waitForTrustedClock,
  type AgentSession,
} from '../financial-support.js';
import { localRuntimeBindings, verdict, verifierUnlockPassphrase } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtVerificationDaemonEntry } from '../types.js';
import { delay } from '../bounded-io.js';

type FixtureSnapshot = CoinbaseFixtureConfigurationInput['balances'][number];

const connectionPortfolioUuid = '3c9f1a52-7d4e-4b8a-9e61-2f0d8c4b7a13';
const coinbaseConnectorId = 'coinbase-advanced-trade';
const verificationPosture = 'verification_fixture';
const publishedEventType = 'books.connection-observation.published';
const agentScopes = ['connections:request', 'connections:read'] as const;

const snapshotA: FixtureSnapshot = [
  { currency: 'USD', available: '120.25', hold: '0' },
  { currency: 'BTC', available: '0.5', hold: '0' },
];
const snapshotB: FixtureSnapshot = [
  { currency: 'USD', available: '120.25', hold: '0' },
  { currency: 'BTC', available: '0.75', hold: '0' },
];
const changedAsset = 'BTC';

const agentViewFields = [
  'accountKind',
  'blockedReason',
  'canTrade',
  'connectionId',
  'connectorId',
  'connectorRevision',
  'providerAccountRef',
  'rail',
  'settlementAsset',
  'state',
  'version',
] as const;

interface BalanceView {
  readonly asset: string;
  readonly available: string;
  readonly held: string;
  readonly executionPosture: string;
  readonly observationId: string;
}

interface RefreshObservation {
  readonly refreshKind: string;
  readonly balancesBefore: readonly BalanceView[];
  readonly balances: readonly BalanceView[];
  readonly auditBefore: readonly string[];
  readonly auditAfter: readonly string[];
}

export interface ConnectionEnrollmentObservation {
  readonly initialAuditVerified: boolean;
  readonly request: {
    readonly kind: string;
    readonly state: string | null;
    readonly humanConnections: number | null;
  };
  readonly transferRefusal: {
    readonly exitCode: number | null;
    readonly kind: string;
    readonly reason: string | null;
    readonly requestState: string | null;
    readonly humanConnections: number | null;
  };
  readonly fulfillment: {
    readonly exitCode: number | null;
    readonly kind: string;
    readonly transferOverride: boolean | null;
    readonly warnings: readonly string[];
    readonly connectionState: string | null;
    readonly providerAccountRef: string | null;
    readonly accountKind: string | null;
    readonly requestState: string | null;
    readonly requestConnectionMatches: boolean;
  };
  readonly enrollmentBalances: readonly BalanceView[];
  readonly idempotent: RefreshObservation;
  readonly change: RefreshObservation;
  readonly agentView: {
    readonly kind: string;
    readonly view: string | null;
    readonly fields: readonly string[];
  };
  readonly disconnect: {
    readonly kind: string;
    readonly state: string | null;
    readonly requestsAtDisconnect: number;
    readonly requestsAfterSettle: number;
  };
  readonly finalAuditVerified: boolean;
}

const serialized = (value: unknown): string => JSON.stringify(value);

const balanceTerms = (balances: readonly BalanceView[]) =>
  balances
    .map(({ asset, available, held }) => ({ asset, available, held }))
    .sort((left, right) => left.asset.localeCompare(right.asset));

const snapshotTerms = (snapshot: FixtureSnapshot) =>
  snapshot
    .map(({ currency, available, hold }) => ({ asset: currency, available, held: hold }))
    .sort((left, right) => left.asset.localeCompare(right.asset));

const balancesMatch = (
  label: string,
  balances: readonly BalanceView[],
  snapshot: FixtureSnapshot,
): string[] => {
  const failures: string[] = [];
  if (serialized(balanceTerms(balances)) !== serialized(snapshotTerms(snapshot))) {
    failures.push(
      `${label} balances were ${serialized(balanceTerms(balances))}, expected ${serialized(snapshotTerms(snapshot))}`,
    );
  }
  const postures = balances
    .map((balance) => balance.executionPosture)
    .filter((posture) => posture !== verificationPosture);
  if (postures.length > 0) {
    failures.push(
      `${label} balances carried posture ${serialized(postures)}, expected ${verificationPosture}`,
    );
  }
  return failures;
};

const observationIdOf = (balances: readonly BalanceView[], asset: string): string | undefined =>
  balances.find((balance) => balance.asset === asset)?.observationId;

const requestFailures = ({ request }: ConnectionEnrollmentObservation): string[] => [
  ...(request.kind === 'accepted' && request.state === 'pending'
    ? []
    : [`agent request was ${request.kind} in ${String(request.state)}, expected accepted pending`]),
  ...(request.humanConnections === 0
    ? []
    : [`human connections.list held ${String(request.humanConnections)} connections, expected 0`]),
];

const transferRefusedReason = 'credential_can_transfer';
const transferWarning = 'key_can_transfer';

const transferRefusalFailures = ({
  transferRefusal,
}: ConnectionEnrollmentObservation): string[] => [
  ...(transferRefusal.exitCode === 2 &&
  transferRefusal.kind === 'failed' &&
  transferRefusal.reason === transferRefusedReason
    ? []
    : [
        `stendar connections fulfill without --accept-withdrawal-risk exited ${String(transferRefusal.exitCode)} with ${transferRefusal.kind} ${String(transferRefusal.reason)}, expected 2 with failed ${transferRefusedReason}`,
      ]),
  ...(transferRefusal.requestState === 'pending' && transferRefusal.humanConnections === 0
    ? []
    : [
        `after the refusal the request was ${String(transferRefusal.requestState)} with ${String(transferRefusal.humanConnections)} connections, expected pending with 0`,
      ]),
];

const transferOverrideFailures = ({ fulfillment }: ConnectionEnrollmentObservation): string[] =>
  fulfillment.transferOverride === true && fulfillment.warnings.includes(transferWarning)
    ? []
    : [
        `the connection made with --accept-withdrawal-risk recorded transferOverride ${String(fulfillment.transferOverride)} with warnings ${serialized(fulfillment.warnings)}, expected true with ${transferWarning}`,
      ];

const fulfillmentFailures = ({ fulfillment }: ConnectionEnrollmentObservation): string[] => [
  ...(fulfillment.exitCode === 0 && fulfillment.kind === 'accepted'
    ? []
    : [
        `stendar connections fulfill exited ${String(fulfillment.exitCode)} with ${fulfillment.kind}, expected 0 with accepted`,
      ]),
  ...(fulfillment.connectionState === 'active'
    ? []
    : [`connection was ${String(fulfillment.connectionState)}, expected active`]),
  ...(fulfillment.providerAccountRef === connectionPortfolioUuid &&
  fulfillment.accountKind === 'DEFAULT'
    ? []
    : [
        `connection bound ${String(fulfillment.providerAccountRef)} ${String(fulfillment.accountKind)}, expected fixture portfolio ${connectionPortfolioUuid} DEFAULT`,
      ]),
  ...(fulfillment.requestState === 'fulfilled' && fulfillment.requestConnectionMatches
    ? []
    : [
        `request was ${String(fulfillment.requestState)}, expected fulfilled with the new connection`,
      ]),
];

const idempotentFailures = ({ idempotent }: ConnectionEnrollmentObservation): string[] => [
  ...(idempotent.refreshKind === 'accepted'
    ? []
    : [`refresh returned ${idempotent.refreshKind}, expected accepted`]),
  ...(serialized(idempotent.balances) === serialized(idempotent.balancesBefore)
    ? []
    : ['a refresh with unchanged fixture balances changed the balance rows']),
  ...(serialized(idempotent.auditAfter) === serialized(idempotent.auditBefore)
    ? []
    : [
        `a refresh with unchanged fixture balances appended audit ${serialized(idempotent.auditAfter.slice(idempotent.auditBefore.length))}`,
      ]),
];

const changeFailures = ({ change }: ConnectionEnrollmentObservation): string[] => {
  const failures: string[] = [];
  if (change.refreshKind !== 'accepted') {
    failures.push(`refresh returned ${change.refreshKind}, expected accepted`);
  }
  failures.push(...balancesMatch('changed', change.balances, snapshotB));
  for (const { asset } of snapshotTerms(snapshotA)) {
    const before = observationIdOf(change.balancesBefore, asset);
    const after = observationIdOf(change.balances, asset);
    if (asset === changedAsset ? before === after : before !== after) {
      failures.push(
        asset === changedAsset
          ? `${asset} kept its observation, expected one new publication`
          : `${asset} got a new observation, expected its unchanged balance to stay`,
      );
    }
  }
  const prefixKept =
    serialized(change.auditAfter.slice(0, change.auditBefore.length)) ===
    serialized(change.auditBefore);
  const appended = change.auditAfter.slice(change.auditBefore.length);
  if (!prefixKept || serialized(appended) !== serialized([publishedEventType])) {
    failures.push(
      `the change refresh appended audit ${serialized(appended)}, expected one ${publishedEventType}`,
    );
  }
  return failures;
};

const agentViewFailures = ({ agentView }: ConnectionEnrollmentObservation): string[] =>
  agentView.kind === 'visible' &&
  agentView.view === 'agent' &&
  serialized([...agentView.fields].sort()) === serialized(agentViewFields)
    ? []
    : [
        `agent connections.read returned ${agentView.kind} ${String(agentView.view)} with fields ${serialized(agentView.fields)}, expected visible agent with ${serialized(agentViewFields)}`,
      ];

const disconnectFailures = ({ disconnect }: ConnectionEnrollmentObservation): string[] => [
  ...(disconnect.kind === 'accepted' && disconnect.state === 'disconnected'
    ? []
    : [
        `disconnect returned ${disconnect.kind} with the connection ${String(disconnect.state)}, expected accepted disconnected`,
      ]),
  ...(disconnect.requestsAfterSettle === disconnect.requestsAtDisconnect
    ? []
    : [
        `the fixture recorded ${disconnect.requestsAfterSettle - disconnect.requestsAtDisconnect} requests after the disconnect, expected none`,
      ]),
];

export const connectionEnrollmentObservationInvariants = (
  observed: ConnectionEnrollmentObservation,
): InvariantResult[] => [
  verdict('connection-request-inert', requestFailures(observed)),
  verdict('connection-transfer-key-refused', transferRefusalFailures(observed)),
  verdict('connection-fulfillment-atomic', fulfillmentFailures(observed)),
  verdict('connection-transfer-override-recorded', transferOverrideFailures(observed)),
  verdict(
    'connection-observation-coherent-snapshot',
    balancesMatch('enrollment', observed.enrollmentBalances, snapshotA),
  ),
  verdict('connection-observation-idempotent', idempotentFailures(observed)),
  verdict('connection-observation-change-publishes-once', changeFailures(observed)),
  verdict('connection-agent-view-limited', agentViewFailures(observed)),
  verdict('connection-disconnect-removes-key', disconnectFailures(observed)),
  verdict('audit-intact', [
    ...(observed.initialAuditVerified ? [] : ['initial audit chain did not verify']),
    ...(observed.finalAuditVerified ? [] : ['final audit chain did not verify']),
  ]),
];

export const connectionCustodyInvariant = (handleCount: number): InvariantResult =>
  verdict(
    'connection-custody-empty',
    handleCount === 0
      ? []
      : [`custody listed ${handleCount} provider-credential handles after stop, expected none`],
  );

const generatedKey = (() => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    keyName: `organizations/${randomUUID()}/apiKeys/${randomUUID()}`,
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  };
})();

const keyFingerprint = createHash('sha256')
  .update(createPublicKey(generatedKey.publicKeyPem).export({ type: 'spki', format: 'der' }))
  .digest('hex');

const connectionCoinbaseConfiguration: CoinbaseFixtureConfigurationInput = {
  keys: [{ keyName: generatedKey.keyName, publicKeyPem: generatedKey.publicKeyPem }],
  portfolio: { uuid: connectionPortfolioUuid, type: 'DEFAULT' },
  permissions: { canView: true, canTrade: true, canTransfer: true },
  balances: [snapshotA, snapshotA, snapshotA, snapshotA, snapshotB],
};

const missingFixtureMessage =
  'connection-enrollment-observation needs the Coinbase fixture: its verification-entry daemon declares no coinbaseConfiguration';

const observationPollMilliseconds = 500;
const observationWaitMilliseconds = 30_000;
const fiberSettleMilliseconds = 3_000;

const recordSchema = z.record(z.string(), z.unknown());
const listedSchema = z.object({ kind: z.literal('listed'), items: z.array(z.unknown()) }).loose();
const balanceListSchema = z.object({
  kind: z.literal('listed'),
  items: z.array(
    z
      .object({
        asset: z.string(),
        available: z.string(),
        held: z.string(),
        executionPosture: z.string(),
        observationId: z.string(),
      })
      .loose(),
  ),
  nextCursor: z.null(),
});
const observationStatusSchema = z
  .object({
    lastSuccessAt: z.string().nullable(),
    refreshRequestedAtMilliseconds: z.number().nullable(),
    health: z.string(),
  })
  .loose();
const shownSchema = z.object({
  kind: z.literal('visible'),
  connection: z
    .object({ state: z.string(), observation: observationStatusSchema.nullable() })
    .loose(),
});
const connectionSchema = z
  .object({
    connectionId: z.string(),
    state: z.string(),
    transferOverride: z.boolean(),
    warnings: z.array(z.string()),
    accountBinding: z.object({ providerAccountRef: z.string(), accountKind: z.string() }).loose(),
  })
  .loose();
const requestSchema = z
  .object({
    requestId: z.string(),
    state: z.string(),
    fulfilledConnectionId: z.string().nullable(),
  })
  .loose();

const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined => {
  const parsed = recordSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);

const issueConnectionsAgent = async (
  context: ScenarioContext,
): Promise<{
  readonly credentialId: string;
  readonly secret: string;
}> => {
  const issued = await context.runCliWithOutputDescriptor(
    [
      'credential',
      'issue',
      '--kind',
      'agent',
      '--name',
      'Verifier connections agent',
      ...agentScopes.flatMap((scope) => ['--scope', scope]),
      '--expires-in',
      '90d',
      '--output-fd',
      '3',
      '--automation',
    ],
    `${context.passphrase}\n`,
  );
  const secret = issued.descriptor.trim();
  context.rememberSecret(secret);
  const credentialId = textOf(recordOf(parsedStdoutOrUndefined(issued))?.credentialId);
  if (issued.status !== 0 || credentialId === null) throw new Error('credential issue failed');
  return { credentialId, secret };
};

const agentOutput = async (
  session: AgentSession,
  operationId: string,
  input: Readonly<Record<string, unknown>>,
  identity?: ReturnType<typeof freshIdentity>,
): Promise<unknown> => {
  const invoked = await session.invoke(operationId, input, identity);
  if (invoked.output === undefined) {
    throw new Error(
      `${operationId} returned no normalized result${invoked.rejectionCode === undefined ? '' : `, rejected with ${invoked.rejectionCode}`}`,
    );
  }
  return invoked.output;
};

const readBalances = async (context: ScenarioContext): Promise<BalanceView[]> => {
  const { result, output } = await runHuman(context, ['books', 'balances']);
  const listed = balanceListSchema.safeParse(output);
  if (result.status !== 0 || !listed.success) {
    throw new Error(
      `stendar books balances exited ${String(result.status)} without one page of balances`,
    );
  }
  return listed.data.items
    .map(({ asset, available, held, executionPosture, observationId }) => ({
      asset,
      available,
      held,
      executionPosture,
      observationId,
    }))
    .sort((left, right) => left.asset.localeCompare(right.asset));
};

const showConnection = async (context: ScenarioContext, connectionId: string) => {
  const { result, output } = await runHuman(context, ['connections', 'show', connectionId]);
  const shown = shownSchema.safeParse(output);
  if (result.status !== 0 || !shown.success) {
    throw new Error(
      `stendar connections show exited ${String(result.status)} without the connection`,
    );
  }
  return shown.data.connection;
};

const waitForObservationAfter = async (
  context: ScenarioContext,
  input: { readonly connectionId: string; readonly previousSuccessAt: string | null },
): Promise<string> => {
  const { connectionId, previousSuccessAt } = input;
  const deadline = Date.now() + observationWaitMilliseconds;
  for (;;) {
    const { observation } = await showConnection(context, connectionId);
    const succeededAt = observation?.lastSuccessAt ?? null;
    if (
      succeededAt !== null &&
      succeededAt !== previousSuccessAt &&
      observation?.refreshRequestedAtMilliseconds === null
    ) {
      return succeededAt;
    }
    if (observation?.health === 'failing' || Date.now() >= deadline) {
      throw new Error(
        `the observation did not succeed: health ${String(observation?.health)} after ${observationWaitMilliseconds} ms`,
      );
    }
    await delay(observationPollMilliseconds);
  }
};

const fixtureRequestCount = async (context: ScenarioContext): Promise<number> => {
  if (context.readCoinbaseRecord === undefined) throw new Error(missingFixtureMessage);
  return (await context.readCoinbaseRecord()).requests.length;
};

const refresh = async (
  context: ScenarioContext,
  input: { readonly connectionId: string; readonly previousSuccessAt: string },
): Promise<{
  readonly observation: RefreshObservation;
  readonly succeededAt: string;
  readonly evidence: string;
}> => {
  const balancesBefore = await readBalances(context);
  const auditBefore = await auditEventTypes(context);
  const refreshed = await runHuman(context, ['connections', 'refresh', input.connectionId]);
  const succeededAt = await waitForObservationAfter(context, input);
  const balances = await readBalances(context);
  const auditAfter = await auditEventTypes(context);
  const observation = {
    refreshKind: outputKind(refreshed.output, `exit ${String(refreshed.result.status)}`),
    balancesBefore,
    balances,
    auditBefore,
    auditAfter,
  };
  return { observation, succeededAt, evidence: serialized(observation) };
};

const runConnectionEnrollmentObservation = async (
  context: ScenarioContext,
): Promise<InvariantResult[]> => {
  if (context.readCoinbaseRecord === undefined) throw new Error(missingFixtureMessage);
  context.rememberSecret(generatedKey.privateKeyPem);
  context.rememberSecret(generatedKey.keyName);
  context.rememberSecret(keyFingerprint);

  context.writeEvidence('connection-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'connection-02-audit-initial.json',
    serialized({ verified: initialAuditVerified }),
  );
  const agent = await issueConnectionsAgent(context);
  context.writeEvidence(
    'connection-03-credential-issue.json',
    serialized({ kind: 'credential-issued', credentialId: agent.credentialId }),
  );
  const session = createAgentSession(context, agent.secret);

  const createIdentity = freshIdentity('connection-request');
  const created = recordOf(
    await agentOutput(
      session,
      'connections.enrollment-request.create',
      {
        kind: 'new_connection',
        connectorId: coinbaseConnectorId,
        rail: verificationPosture,
        idempotencyKey: createIdentity.idempotencyKey,
        callerRequestId: createIdentity.requestId,
      },
      createIdentity,
    ),
  );
  const createdRequest = requestSchema.safeParse(created?.request);
  const humanList = await runHuman(context, ['connections', 'list']);
  const humanListed = listedSchema.safeParse(humanList.output);
  const request = {
    kind: textOf(created?.kind) ?? 'unparsed',
    state: createdRequest.success ? createdRequest.data.state : null,
    humanConnections: humanListed.success ? humanListed.data.items.length : null,
  };
  context.writeEvidence('connection-04-request.json', serialized(request));
  if (!createdRequest.success) throw new Error('the agent request was not created');
  const { requestId } = createdRequest.data;

  await waitForTrustedClock(session, trustedClockDeadlineMilliseconds);
  const fulfillArguments = [
    'connections',
    'fulfill',
    requestId,
    '--key-name',
    generatedKey.keyName,
    '--key-fd',
    '3',
    '--automation',
  ];
  const keyInput = {
    input: `${context.passphrase}\n`,
    inputDescriptor: generatedKey.privateKeyPem,
  };
  const refused = await context.startCli(fulfillArguments, keyInput).result;
  const refusedResult = recordOf(recordOf(parsedStdoutOrUndefined(refused))?.result);
  const refusedRead = recordOf(
    await agentOutput(session, 'connections.enrollment-request.read', { requestId }),
  );
  const refusedRequest = requestSchema.safeParse(refusedRead?.request);
  const refusedList = listedSchema.safeParse(
    (await runHuman(context, ['connections', 'list'])).output,
  );
  const transferRefusal = {
    exitCode: refused.status,
    kind: textOf(refusedResult?.kind) ?? `exit ${String(refused.status)}`,
    reason: textOf(refusedResult?.reason),
    requestState: refusedRequest.success ? refusedRequest.data.state : null,
    humanConnections: refusedList.success ? refusedList.data.items.length : null,
  };
  context.writeEvidence('connection-05-transfer-refusal.json', serialized(transferRefusal));
  const fulfilled = await context.startCli(
    [...fulfillArguments, '--accept-withdrawal-risk'],
    keyInput,
  ).result;
  const fulfilledOutput = recordOf(parsedStdoutOrUndefined(fulfilled));
  const connection = connectionSchema.safeParse(fulfilledOutput?.connection);
  const connectionId = connection.success ? connection.data.connectionId : null;
  const requestRead = recordOf(
    await agentOutput(session, 'connections.enrollment-request.read', { requestId }),
  );
  const requestAfter = requestSchema.safeParse(requestRead?.request);
  const fixtureRequests = (await context.readCoinbaseRecord()).requests.map((entry) => ({
    endpoint: entry.endpoint,
    status: entry.status,
    jwtVerified: entry.jwtVerified,
    signedWithGeneratedKey: entry.kid === generatedKey.keyName,
  }));
  const fulfillment = {
    exitCode: fulfilled.status,
    kind: textOf(fulfilledOutput?.kind) ?? `exit ${String(fulfilled.status)}`,
    transferOverride: connection.success ? connection.data.transferOverride : null,
    warnings: connection.success ? connection.data.warnings : [],
    connectionState: connection.success ? connection.data.state : null,
    providerAccountRef: connection.success
      ? connection.data.accountBinding.providerAccountRef
      : null,
    accountKind: connection.success ? connection.data.accountBinding.accountKind : null,
    requestState: requestAfter.success ? requestAfter.data.state : null,
    requestConnectionMatches:
      connectionId !== null &&
      requestAfter.success &&
      requestAfter.data.fulfilledConnectionId === connectionId,
  };
  context.writeEvidence(
    'connection-06-fulfillment.json',
    serialized({ ...fulfillment, fixtureRequests }),
  );
  if (connectionId === null) throw new Error('the human fulfillment activated no connection');

  const enrolledAt = await waitForObservationAfter(context, {
    connectionId,
    previousSuccessAt: null,
  });
  const enrollmentBalances = await readBalances(context);
  context.writeEvidence('connection-07-enrollment-balances.json', serialized(enrollmentBalances));

  const idempotent = await refresh(context, { connectionId, previousSuccessAt: enrolledAt });
  context.writeEvidence('connection-08-idempotent-refresh.json', idempotent.evidence);
  const change = await refresh(context, {
    connectionId,
    previousSuccessAt: idempotent.succeededAt,
  });
  context.writeEvidence('connection-09-change-refresh.json', change.evidence);

  const agentRead = recordOf(await agentOutput(session, 'connections.read', { connectionId }));
  const agentView = {
    kind: textOf(agentRead?.kind) ?? 'unparsed',
    view: textOf(agentRead?.view),
    fields: Object.keys(recordOf(agentRead?.connection) ?? {}).sort(),
  };
  context.writeEvidence('connection-10-agent-view.json', serialized(agentView));

  const disconnected = await runHuman(context, ['connections', 'disconnect', connectionId]);
  const requestsAtDisconnect = await fixtureRequestCount(context);
  const { state } = await showConnection(context, connectionId);
  await delay(fiberSettleMilliseconds);
  const requestsAfterSettle = await fixtureRequestCount(context);
  const disconnect = {
    kind: outputKind(disconnected.output, `exit ${String(disconnected.result.status)}`),
    state,
    requestsAtDisconnect,
    requestsAfterSettle,
  };
  context.writeEvidence('connection-11-disconnect.json', serialized(disconnect));

  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'connection-12-audit-final.json',
    serialized({ verified: finalAuditVerified }),
  );

  return connectionEnrollmentObservationInvariants({
    initialAuditVerified,
    request,
    transferRefusal,
    fulfillment,
    enrollmentBalances,
    idempotent: idempotent.observation,
    change: change.observation,
    agentView,
    disconnect,
    finalAuditVerified,
  });
};

const checkCustodyAfterStop = async (context: ScenarioContext): Promise<InvariantResult[]> => {
  const bindings = localRuntimeBindings({
    scratchRoot: context.scratchRoot,
    startupNonce: context.startupNonce,
  });
  const stateDirectory = bindings.STENDAR_LOCAL_RUNTIME_STATE_DIR;
  if (stateDirectory === undefined) {
    throw new Error('the verifier custody profile names no state directory');
  }
  const handles = await Effect.runPromise(
    listVerificationCustodyHandles({
      stateDirectory,
      passphrase: Secret.fromText(verifierUnlockPassphrase),
    }),
  );
  context.writeEvidence('connection-13-custody.json', serialized({ handleCount: handles.length }));
  return [connectionCustodyInvariant(handles.length)];
};

export const connectionEnrollmentObservationScenario: ScenarioModule = {
  name: 'connection-enrollment-observation',
  invariantIds: [
    'connection-request-inert',
    'connection-transfer-key-refused',
    'connection-fulfillment-atomic',
    'connection-transfer-override-recorded',
    'connection-observation-coherent-snapshot',
    'connection-observation-idempotent',
    'connection-observation-change-publishes-once',
    'connection-agent-view-limited',
    'connection-disconnect-removes-key',
    'audit-intact',
    'connection-custody-empty',
  ],
  prerequisites: [],
  entrypoints: [builtVerificationDaemonEntry, builtCliEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'workspace',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    'connection-01-enrollment.json',
    'connection-02-audit-initial.json',
    'connection-03-credential-issue.json',
    'connection-04-request.json',
    'connection-05-transfer-refusal.json',
    'connection-06-fulfillment.json',
    'connection-07-enrollment-balances.json',
    'connection-08-idempotent-refresh.json',
    'connection-09-change-refresh.json',
    'connection-10-agent-view.json',
    'connection-11-disconnect.json',
    'connection-12-audit-final.json',
    'connection-13-custody.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: {
    kind: 'verification-entry',
    venueConfiguration: baseVenueConfiguration(),
    coinbaseConfiguration: connectionCoinbaseConfiguration,
  },
  phases: { mutation: runConnectionEnrollmentObservation, afterStop: checkCustodyAfterStop },
};
