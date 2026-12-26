import Database from 'better-sqlite3';
import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Effect, type Clock } from 'effect';
import { TestClock } from 'effect/testing';
import { WaitRequestSchema } from '@stendar/client-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DiagnosticReferenceSchema,
  OperationIdSchema,
} from '@stendar/control/contracts/domain-envelopes';
import {
  disclosureDiagnosticsLockPath,
  disclosureDiagnosticsPath,
} from '@stendar/control/lifecycle';
import { findDisclosureDiagnostic } from '@stendar/control/lifecycle/assembly';
import { ExchangeQuoteSchema } from '@stendar/feature-exchange';
import { UndeclaredRegistration } from '../../src/composition/daemon.js';
import type { ExchangeLifecycleInput } from '../../src/exchange-lifecycle/assembly.js';
import { testExecutionBinding } from './exchange-lifecycle-binding.js';
import {
  M3_AGENT_SCOPES,
  agentClient,
  approveProposal,
  createIssuance,
  issueAgent,
  numberField,
  planAndPropose,
  venueBindingId,
  type Human,
} from './exchange-lifecycle-flow.js';
import {
  authedClient,
  authenticateHuman,
  cleanupCompositionHarness,
  decideControlChange,
  invokeOperation,
  invokeSecret,
  recordOf,
  registrationInventoryWithout,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type DaemonEndpoints,
} from './composition-harness.js';
import { matching } from '../../../../tests/matchers.js';

const lockHolders: ChildProcess[] = [];

const cardsOnWithoutLimits = {
  kind: 'on',
  cap: { kind: 'none' },
  duration: { kind: 'no_end' },
} as const;

const invokeAgentCardsSet = async (
  daemon: DaemonEndpoints,
  human: Human,
  input: Readonly<Record<string, unknown>>,
  label: string,
) =>
  recordOf(
    recordOf(
      await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'authority.agent-card-approvals.set',
        input,
        `agent-cards-${label}`,
      ),
    )?.output,
  );

const setAgentCards = (
  daemon: DaemonEndpoints,
  human: Human,
  credentialId: string,
  approvals: unknown,
  expectedVersion: number,
  label: string,
) => invokeAgentCardsSet(daemon, human, { credentialId, approvals, expectedVersion }, label);

const listAgentCards = async (
  daemon: DaemonEndpoints,
  human: Human,
  label: string,
  input: Readonly<Record<string, unknown>> = {},
) => {
  const listed = recordOf(
    recordOf(
      await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'authority.agent-card-approvals.list',
        input,
        `agent-cards-${label}`,
      ),
    )?.output,
  );
  if (listed?.kind !== 'listed') throw new Error(`expected a listing ${JSON.stringify(listed)}`);
  return listed.agents;
};

const cardScoped = [...M3_AGENT_SCOPES, 'actions:approve-on-card'];

const changeScopes = async (
  daemon: DaemonEndpoints,
  human: Human,
  credentialId: string,
  scopes: readonly string[],
  expectedCredentialVersion: number,
  label: string,
) => {
  const created = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.control-change.create',
    {
      idempotencyKey: `idem-${label}`,
      callerRequestId: `caller-${label}`,
      proposal: {
        kind: 'change_credential_scopes',
        credentialId,
        scopes: [...scopes],
        expectedCredentialVersion,
      },
    },
    `create-${label}`,
    { idempotencyKey: `idem-${label}`, requestId: `caller-${label}` },
  );
  const decided = await decideControlChange(daemon, human, created, 'accepted', label);
  expect(decided).toMatchObject({ output: { kind: 'decided', outcome: 'accepted' } });
};

const auditEvidenceOf = (row: unknown): unknown => JSON.parse(String(recordOf(row)?.evidence_json));

const agentCardAuditRows = (daemon: DaemonEndpoints) => {
  const database = new Database(path.join(daemon.stateDirectory, 'product.sqlite'), {
    readonly: true,
  });
  try {
    return database
      .prepare(
        "SELECT actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'authority.agent-card-approvals.set' ORDER BY ordinal",
      )
      .all()
      .map((row) => ({ actorId: recordOf(row)?.actor_id, evidence: auditEvidenceOf(row) }));
  } finally {
    database.close();
  }
};

const storedAgentCardRows = (daemon: DaemonEndpoints) => {
  const database = new Database(path.join(daemon.stateDirectory, 'product.sqlite'), {
    readonly: true,
  });
  try {
    return database.prepare('SELECT * FROM stendar_authority_agent_card_approvals').all();
  } finally {
    database.close();
  }
};

const readCard = async (daemon: DaemonEndpoints, credentialSecret: string, actionId: string) =>
  recordOf(
    recordOf(
      await invokeSecret(daemon, credentialSecret, 'authority.proposal-card.read', { actionId }),
    )?.output,
  );

afterEach(() => {
  for (const holder of lockHolders.splice(0)) holder.kill('SIGKILL');
  return cleanupCompositionHarness();
});

const M2_OPERATION_IDS = [
  'action.proposal',
  'audit.export',
  'audit.read',
  'audit.verify',
  'authority.control-change.create',
  'authority.control-change.credential-receipt',
  'authority.control-change.list',
  'authority.control-change.read',
  'authority.control-change.same-terms',
  'authority.control-change.withdraw',
  'authority.decision.accept',
  'authority.decision.begin',
  'authority.decision.decline',
  'authority.grants.read',
  'authority.issuance-secret.reveal',
  'authority.routes.history',
  'authority.routes.list',
  'authority.routes.replace',
  'authority.routing.retry',
  'connector.sync',
  'governance.acknowledgments.list',
  'governance.review',
  'identity.credential.revoke',
  'identity.credentials.list',
  'identity.owner.association.create',
  'identity.owner.association.offer.create',
  'identity.owner.association.offer.preview',
  'identity.owner.association.offer.read',
  'identity.owner.association.offers.list',
  'identity.owner.association.offer.withdraw',
  'identity.owner.association.restrict',
  'identity.owner.association.revoke',
  'identity.owner.associations.list',
  'identity.owner.confirmation.confirm',
  'identity.owner.confirmation.decline',
  'identity.owner.confirmations.list',
  'identity.principals.list',
  'identity.recovery-codes.invalidate',
  'identity.recovery-codes.replace',
  'identity.self.read',
  'identity.session-lifetime.change',
  'identity.session-lifetime.read',
  'lifecycle.status',
  'policy.evaluation',
  'wallet.custody',
  'workflow.run',
];

const REPLACED_PLACEHOLDERS = ['action.proposal', 'policy.evaluation', 'connector.sync'];

const M3_OWNER_DECISION_OPERATION_IDS = [
  'action.restart-hold.read',
  'action.restart-hold.clear',
  'authority.emergency.resume',
  'authority.emergency.self-stop.enable',
  'authority.approval-settings.read',
  'authority.approval-settings.set',
  'authority.card-approval-cap.read',
  'authority.card-approval-cap.set',
  'authority.agent-card-approvals.list',
  'authority.agent-card-approvals.set',
];

const M3_AGENT_OPERATION_IDS = [
  ...M3_OWNER_DECISION_OPERATION_IDS,
  'identity.owner.association.offer.accept',
  'identity.owner.association.offer.inspect',
  'exchange.plan',
  'exchange.quote.read',
  'action.propose',
  'action.read',
  'action.list',
  'action.cancel',
  'action.withdraw',
  'books.orders.list',
  'books.fills.list',
  'books.acquisitions.list',
  'books.fees.list',
  'books.observations.list',
  'authority.emergency.stop',
  'authority.emergency.list',
  'authority.policy.read',
  'authority.standing-authorization.list',
  'authority.proposal-card.read',
  'authority.proposal-card.answer',
];

const M3_HUMAN_ONLY_OPERATION_IDS = [
  'action.restart-hold.set',
  'authority.proposal-decision.begin',
  'authority.proposal-decision.approve',
  'authority.proposal-decision.decline',
  'authority.proposal-routing.retry',
  'authority.proposal-assignments.list',
  'authority.emergency.self-stop.disable',
  'authority.emergency.grant.revoke',
  'authority.standing-authorization.revoke',
];

const M3_AGENT_ONLY_OPERATION_IDS = [
  'identity.owner.association.offer.accept',
  'identity.owner.association.offer.inspect',
  'authority.proposal-card.read',
  'authority.proposal-card.answer',
];

const M3_OPERATION_IDS = [...M3_AGENT_OPERATION_IDS, ...M3_HUMAN_ONLY_OPERATION_IDS];

const MESSAGING_HUMAN_ONLY_OPERATION_IDS = [
  'messaging.channel.connect',
  'messaging.channel.confirm',
  'messaging.channel.cancel',
  'messaging.channel.credential.replace',
  'messaging.channel.disconnect',
  'messaging.channel.decision-settings.change',
  'messaging.channel.decision-settings.reduce',
];

const STATUS_READ_OPERATION_IDS = ['messaging.channels.read', 'relay.status.read'];

const RELAY_HUMAN_ONLY_OPERATION_IDS = [
  'relay.enable',
  'relay.disable',
  'relay.pairing.start',
  'relay.pairing.read',
  'relay.pairing.cancel',
  'relay.device.rename',
  'relay.device.revoke',
];

const DOCTOR_HUMAN_OPERATION_IDS = ['doctor.read'];

const M4_OPERATION_IDS = [
  'connections.enrollment-request.create',
  'connections.enrollment-request.read',
  'connections.enrollment-request.list',
  'connections.enrollment-request.withdraw',
  'connections.enrollment-request.claim',
  'connections.enrollment-request.fulfill',
  'connections.enrollment-request.decline',
  'connections.read',
  'connections.list',
  'connections.observe',
  'connections.disconnect',
  'books.balances.list',
];

const M5_OPERATION_IDS = [
  'authority.capability-controls.read',
  'authority.capability-controls.narrow',
  'authority.valuation-settings.read',
  'authority.valuation-settings.disable-parity',
];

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

const PLANTED_RECOVERY_CODE = 'ABCD-EFGH-JKMN-PQRS-TVWX';

const sorted = (values: readonly string[]) => [...values].sort();

const plantExpiredCardCredentials = (
  daemon: DaemonEndpoints,
  input: { readonly like: string; readonly count: number },
) => {
  const database = new Database(path.join(daemon.stateDirectory, 'product.sqlite'));
  try {
    database.pragma('busy_timeout = 2000');
    database
      .prepare(
        `WITH RECURSIVE planted (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM planted WHERE n < ?)
         INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version)
         SELECT printf('ncr_%032x', n), c.principal_id, c.verifier, c.scopes_json, '2026-01-01T00:00:00.000Z', c.issued_at, 1
         FROM planted, stendar_identity_credentials c WHERE c.id = ?`,
      )
      .run(input.count, input.like);
  } finally {
    database.close();
  }
};

const plantRevokedCredentials = (
  daemon: DaemonEndpoints,
  input: { readonly like: string; readonly count: number },
) => {
  const database = new Database(path.join(daemon.stateDirectory, 'product.sqlite'));
  try {
    database.pragma('busy_timeout = 2000');
    database
      .prepare(
        `WITH RECURSIVE planted (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM planted WHERE n < ?)
         INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version, revoked_at)
         SELECT printf('ncr_%032x', n), c.principal_id, c.verifier, c.scopes_json, c.expires_at, c.issued_at, 1, '2026-01-02T00:00:00.000Z'
         FROM planted, stendar_identity_credentials c WHERE c.id = ?`,
      )
      .run(input.count, input.like);
  } finally {
    database.close();
  }
};

const listCredentials = async (
  daemon: DaemonEndpoints,
  human: Human,
  label: string,
  input: Readonly<Record<string, unknown>> = {},
) => {
  const listed = recordOf(
    recordOf(
      await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'identity.credentials.list',
        input,
        `credentials-${label}`,
      ),
    )?.output,
  );
  if (listed?.kind !== 'credentials' && listed?.kind !== 'credentials-under-name')
    throw new Error(`expected a listing ${JSON.stringify(listed)}`);
  return listed;
};

const ordinary: ExchangeLifecycleInput = { lineagePosture: 'ordinary', executionBindings: [] };

const plantSecretShapedPrincipalName = async (daemon: DaemonEndpoints, human: Human) => {
  const agent = await issueAgent(daemon, human, 'planted', ['audit:read']);
  const database = new Database(path.join(daemon.stateDirectory, 'product.sqlite'));
  try {
    database.pragma('busy_timeout = 2000');
    database
      .prepare(
        'UPDATE stendar_identity_non_human_principals SET display_name = ? WHERE id = (SELECT principal_id FROM stendar_identity_credentials WHERE id = ?)',
      )
      .run(PLANTED_RECOVERY_CODE, agent.credentialId);
  } finally {
    database.close();
  }
};

const humanDiscovery = async (daemon: DaemonEndpoints, human: Human) => {
  const capabilities = await authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from('{}'),
    'human-capabilities',
  ).capabilities();
  return capabilities.operations.map((operation) => operation.operationId);
};

const queryAs = async (
  client: ReturnType<typeof agentClient>,
  queryKind: string,
  describedAs: string,
  queryArguments: unknown,
  requestId: string,
) => {
  const described = await client.describe(OperationIdSchema.parse(describedAs));
  if (described.kind !== 'operation-described') {
    throw new Error(`${describedAs} was not described ${JSON.stringify(described)}`);
  }
  return client.query({
    queryKind: OperationIdSchema.parse(queryKind),
    contractVersion: described.contract.contractVersion,
    contractDigest: described.contract.contractDigest,
    arguments: queryArguments,
    requestId,
  });
};

const queryAsHuman = async (
  daemon: DaemonEndpoints,
  human: Human,
  queryKind: string,
  requestId: string,
) => {
  const described = await authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from('{}'),
    `${requestId}-describe`,
  ).describe(OperationIdSchema.parse(queryKind));
  if (described.kind !== 'operation-described') {
    throw new Error(`${queryKind} was not described ${JSON.stringify(described)}`);
  }
  const query = {
    queryKind: OperationIdSchema.parse(queryKind),
    contractVersion: described.contract.contractVersion,
    contractDigest: described.contract.contractDigest,
    arguments: {},
    requestId,
  };
  return authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from(JSON.stringify(query)),
    requestId,
  ).query(query);
};

const recoveryRequest = (operationId: string, idempotencyKey: string, requestId: string) => ({
  operationId: OperationIdSchema.parse(operationId),
  idempotencyKey,
  requestId,
});

const recoverAsHuman = (
  daemon: DaemonEndpoints,
  human: Human,
  operationId: string,
  idempotencyKey: string,
  requestId: string,
) => {
  const request = recoveryRequest(operationId, idempotencyKey, requestId);
  return authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from(JSON.stringify(request)),
    requestId,
  ).recover(request);
};

const actionWait = (actionId: string, version: number, requestId: string) =>
  WaitRequestSchema.parse({
    record: {
      revision: 'durable-record-reference.v1',
      kind: 'durable-record-reference',
      recordType: 'action',
      recordId: actionId,
    },
    lastObservedVersion: { revision: 'record-version.v1', kind: 'record-version', value: version },
    durationMs: 50,
    requestId,
  });

describe('exchange lifecycle operations', () => {
  it('discovers every M3, M4, and M5 operation for the human in place of the three replaced placeholders', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    expect(sorted(await humanDiscovery(daemon, human))).toStrictEqual(
      sorted([
        ...M2_OPERATION_IDS.filter((operationId) => !REPLACED_PLACEHOLDERS.includes(operationId)),
        ...M3_OPERATION_IDS.filter(
          (operationId) => !M3_AGENT_ONLY_OPERATION_IDS.includes(operationId),
        ),
        ...MESSAGING_HUMAN_ONLY_OPERATION_IDS,
        ...RELAY_HUMAN_ONLY_OPERATION_IDS,
        ...STATUS_READ_OPERATION_IDS,
        ...DOCTOR_HUMAN_OPERATION_IDS,
        ...M4_OPERATION_IDS,
        ...M5_OPERATION_IDS,
      ]),
    );
  }, 120_000);

  it('discovers exactly the agent-visible M3 operations for an agent and hides human-only ones from describe', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'discovery', [
      ...M3_AGENT_SCOPES,
      'actions:approve-on-card',
    ]);
    const client = agentClient(daemon, agent.credentialSecret);
    const discovered = (await client.capabilities()).operations.map(
      (operation) => operation.operationId,
    );
    expect(
      sorted(discovered.filter((operationId) => M3_OPERATION_IDS.includes(operationId))),
    ).toStrictEqual(sorted(M3_AGENT_OPERATION_IDS));
    expect(discovered).not.toContain('action.proposal');
    expect(discovered).not.toContain('policy.evaluation');
    await expect(
      client.describe(OperationIdSchema.parse('authority.emergency.self-stop.disable')),
    ).resolves.toStrictEqual({ kind: 'operation-unavailable' });
    await expect(
      client.describe(OperationIdSchema.parse('authority.emergency.list')),
    ).resolves.toMatchObject({ kind: 'operation-described' });
  }, 120_000);

  it('lets an agent holding messaging:read query relay and channel status, and nothing that changes them', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'status-reader', ['messaging:read']);
    const client = agentClient(daemon, agent.credentialSecret);
    const discovered = (await client.capabilities()).operations.map(
      (operation) => operation.operationId,
    );

    expect(
      sorted(
        discovered.filter(
          (operationId) =>
            MESSAGING_HUMAN_ONLY_OPERATION_IDS.includes(operationId) ||
            RELAY_HUMAN_ONLY_OPERATION_IDS.includes(operationId) ||
            STATUS_READ_OPERATION_IDS.includes(operationId),
        ),
      ),
    ).toStrictEqual(sorted(STATUS_READ_OPERATION_IDS));
    await expect(
      queryAs(client, 'relay.status.read', 'relay.status.read', {}, 'query-relay-status'),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'status', relay: { state: 'disabled' }, phones: [] },
    });
    await expect(
      queryAs(client, 'messaging.channels.read', 'messaging.channels.read', {}, 'query-channels'),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'channels', channels: [] },
    });
    await expect(
      invokeSecret(daemon, agent.credentialSecret, 'relay.disable', {}),
    ).resolves.toStrictEqual({ kind: 'operation-unavailable' });
  }, 120_000);

  it('refuses relay and channel status to an agent without messaging:read', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'status-unscoped', M3_AGENT_SCOPES);
    const client = agentClient(daemon, agent.credentialSecret);

    await expect(
      queryAs(client, 'relay.status.read', 'relay.status.read', {}, 'query-relay-unscoped'),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'MISSING_SCOPE' });
    await expect(
      queryAs(client, 'messaging.channels.read', 'messaging.channels.read', {}, 'query-unscoped'),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'MISSING_SCOPE' });
  }, 120_000);

  it("approves a proposal from the card in the agent's app, under the optional card cap", async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'card', [
      ...M3_AGENT_SCOPES,
      'actions:approve-on-card',
    ]);
    await expect(
      setAgentCards(daemon, human, agent.credentialId, cardsOnWithoutLimits, 0, 'card-on'),
    ).resolves.toMatchObject({ kind: 'set' });
    const capped = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.card-approval-cap.set',
      { cap: { kind: 'bounded', amount: '1' }, expectedVersion: 0 },
      'card-cap-set',
    );
    expect(capped).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'set', setting: { kind: 'set', version: 1 } },
    });
    const proposal = await planAndPropose(daemon, agent.credentialSecret, 'card');
    const read = async () =>
      recordOf(
        recordOf(
          await invokeSecret(daemon, agent.credentialSecret, 'authority.proposal-card.read', {
            actionId: proposal.actionId,
          }),
        )?.output,
      );
    const above = await read();
    expect(above).toMatchObject({ kind: 'asking', card: { approve: 'above_cap' } });
    const card = recordOf(above?.card);
    const answer = (answerValue: 'approve' | 'reject') =>
      invokeSecret(daemon, agent.credentialSecret, 'authority.proposal-card.answer', {
        actionId: proposal.actionId,
        planDigest: textField(card, 'planDigest'),
        materialDigest: textField(card, 'materialDigest'),
        assignmentVersion: numberField(card, 'assignmentVersion'),
        answer: answerValue,
        host: { name: 'card-host', version: '1.0.0' },
      });
    await expect(answer('approve')).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'above_cap', action: { state: 'awaiting_approval' } },
    });
    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.card-approval-cap.set',
      { cap: { kind: 'unbounded' }, expectedVersion: 1 },
      'card-cap-lift',
    );
    await expect(read()).resolves.toMatchObject({
      kind: 'asking',
      card: { approve: 'offered' },
    });
    await expect(answer('approve')).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'decided', outcome: 'approved_once', action: { state: 'scheduled' } },
    });
    await expect(read()).resolves.toMatchObject({ kind: 'not_asking' });
  }, 120_000);

  it("turns an agent's card approvals on and off without a new credential, lists the setting, and the next card follows it", async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'cards', [
      ...M3_AGENT_SCOPES,
      'actions:approve-on-card',
    ]);
    const proposal = await planAndPropose(daemon, agent.credentialSecret, 'cards');
    const read = async () =>
      recordOf(
        recordOf(
          await invokeSecret(daemon, agent.credentialSecret, 'authority.proposal-card.read', {
            actionId: proposal.actionId,
          }),
        )?.output,
      );

    await expect(listAgentCards(daemon, human, 'cards-list-off')).resolves.toStrictEqual([
      {
        credentialId: agent.credentialId,
        displayName: 'cards',
        approvals: { kind: 'off' },
        version: 0,
        state: 'off',
      },
    ]);
    await expect(read()).resolves.toStrictEqual({ kind: 'unknown' });

    const capped = await setAgentCards(
      daemon,
      human,
      agent.credentialId,
      {
        kind: 'on',
        cap: { kind: 'bounded', amount: '1' },
        duration: { kind: 'milliseconds', milliseconds: 3_600_000 },
      },
      0,
      'cards-capped',
    );
    expect(capped).toMatchObject({
      kind: 'set',
      credentialId: agent.credentialId,
      setting: {
        approvals: { kind: 'on', cap: { kind: 'bounded', amount: '1' } },
        version: 1,
      },
    });
    const endsAt = Date.parse(textField(recordOf(recordOf(capped)?.setting)?.approvals, 'endsAt'));
    expect(endsAt - Date.now()).toBeGreaterThan(3_500_000);
    expect(endsAt - Date.now()).toBeLessThanOrEqual(3_600_000);
    await expect(read()).resolves.toMatchObject({
      kind: 'asking',
      card: { approve: 'above_cap' },
    });

    await setAgentCards(daemon, human, agent.credentialId, cardsOnWithoutLimits, 1, 'cards-on');
    await expect(listAgentCards(daemon, human, 'cards-list-on')).resolves.toMatchObject([
      { approvals: { kind: 'on', cap: { kind: 'none' }, endsAt: null }, version: 2, state: 'on' },
    ]);
    await expect(read()).resolves.toMatchObject({ kind: 'asking', card: { approve: 'offered' } });

    await setAgentCards(daemon, human, agent.credentialId, { kind: 'off' }, 2, 'cards-off');
    await expect(read()).resolves.toStrictEqual({ kind: 'unknown' });
  }, 120_000);

  it('lists and turns off one named agent credential after expired card credentials push the whole list past its output bound', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'cards-bound', cardScoped);
    await setAgentCards(daemon, human, agent.credentialId, cardsOnWithoutLimits, 0, 'bound-on');
    plantExpiredCardCredentials(daemon, { like: agent.credentialId, count: 600 });

    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'authority.agent-card-approvals.list',
        {},
        'agent-cards-bound-all',
      ),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'OUTPUT_TOO_LARGE' });
    await expect(
      listAgentCards(daemon, human, 'bound-named', { credentialIds: [agent.credentialId] }),
    ).resolves.toMatchObject([{ credentialId: agent.credentialId, version: 1, state: 'on' }]);
    await expect(
      setAgentCards(daemon, human, agent.credentialId, { kind: 'off' }, 1, 'bound-off'),
    ).resolves.toMatchObject({ kind: 'set', setting: { approvals: { kind: 'off' }, version: 2 } });
    await expect(
      listAgentCards(daemon, human, 'bound-named-off', { credentialIds: [agent.credentialId] }),
    ).resolves.toMatchObject([{ credentialId: agent.credentialId, version: 2, state: 'off' }]);
  }, 120_000);

  it('lists the credentials under one agent name, and one credential by its id, after revoked credentials of another agent push the whole list past its output bound', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const named = await issueAgent(daemon, human, 'named-agent', cardScoped);
    const other = await issueAgent(daemon, human, 'other-agent', cardScoped);
    plantRevokedCredentials(daemon, { like: other.credentialId, count: 600 });

    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'identity.credentials.list',
        {},
        'credentials-all',
      ),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'OUTPUT_TOO_LARGE' });
    await expect(
      listCredentials(daemon, human, 'named', {
        only: { kind: 'agent-name', displayName: 'named-agent', osAccount: null },
      }),
    ).resolves.toMatchObject({
      kind: 'credentials-under-name',
      credentials: [{ id: named.credentialId, revoked: false }],
      revokedCredentialsExist: false,
    });
    await expect(
      listCredentials(daemon, human, 'by-id', {
        only: { kind: 'credential-ids', credentialIds: [other.credentialId] },
      }),
    ).resolves.toMatchObject({
      kind: 'credentials',
      credentials: [{ id: other.credentialId, revoked: false }],
    });
  }, 120_000);

  it('lists only the unrevoked credentials under one agent name and reports that revoked ones exist, after revoked credentials under that same name push the whole list past its output bound', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const named = await issueAgent(daemon, human, 'named-agent', cardScoped);
    plantRevokedCredentials(daemon, { like: named.credentialId, count: 600 });

    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'identity.credentials.list',
        {},
        'credentials-all',
      ),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'OUTPUT_TOO_LARGE' });
    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'identity.credentials.list',
        { only: { kind: 'agent-name', displayName: 'named-agent', osAccount: null } },
        'credentials-named-revoked',
      ),
    ).resolves.toMatchObject({
      output: {
        kind: 'credentials-under-name',
        credentials: [{ id: named.credentialId, revoked: false }],
        revokedCredentialsExist: true,
      },
    });
  }, 120_000);

  it('refuses to carry a card setting to a new credential when the setting of a credential it replaces moved past the version the caller read', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const replaced = await issueAgent(daemon, human, 'cards-replaced', cardScoped);
    const issued = await issueAgent(daemon, human, 'cards-issued', cardScoped);
    await setAgentCards(
      daemon,
      human,
      replaced.credentialId,
      cardsOnWithoutLimits,
      0,
      'replaced-on',
    );

    const carrying = (version: number, label: string) =>
      invokeAgentCardsSet(
        daemon,
        human,
        {
          credentialId: issued.credentialId,
          approvals: cardsOnWithoutLimits,
          expectedVersion: 0,
          carriedFrom: [{ credentialId: replaced.credentialId, version }],
        },
        label,
      );

    await expect(carrying(0, 'carried-stale')).resolves.toMatchObject({
      kind: 'replaced_changed',
    });
    await expect(
      listAgentCards(daemon, human, 'issued-still-off', { credentialIds: [issued.credentialId] }),
    ).resolves.toMatchObject([{ credentialId: issued.credentialId, version: 0, state: 'off' }]);
    await expect(carrying(1, 'carried-read')).resolves.toMatchObject({
      kind: 'set',
      setting: { version: 1 },
    });
  }, 120_000);

  it('records each card approval setting the human sets in the audit log, under that human, with its cap, end time and version', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'cards-audit', cardScoped);
    const cappedForAnHour = {
      kind: 'on',
      cap: { kind: 'bounded', amount: '1' },
      duration: { kind: 'milliseconds', milliseconds: 3_600_000 },
    } as const;

    await setAgentCards(daemon, human, agent.credentialId, cappedForAnHour, 0, 'audit-capped');
    await setAgentCards(daemon, human, agent.credentialId, cardsOnWithoutLimits, 1, 'audit-on');
    await setAgentCards(daemon, human, agent.credentialId, { kind: 'off' }, 2, 'audit-off');

    expect(agentCardAuditRows(daemon)).toMatchObject([
      {
        actorId: human.humanId,
        evidence: {
          credentialId: agent.credentialId,
          state: 'on',
          capKind: 'bounded',
          amount: '1',
          endsAt: matching.any(String),
          version: 1,
        },
      },
      {
        actorId: human.humanId,
        evidence: {
          credentialId: agent.credentialId,
          state: 'on',
          capKind: 'none',
          amount: null,
          endsAt: null,
          version: 2,
        },
      },
      {
        actorId: human.humanId,
        evidence: {
          credentialId: agent.credentialId,
          state: 'off',
          capKind: null,
          amount: null,
          endsAt: null,
          version: 3,
        },
      },
    ]);
  }, 120_000);

  it('refuses to turn card approvals on for a credential without the card scope', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const unscoped = await issueAgent(daemon, human, 'cards-unscoped', M3_AGENT_SCOPES);

    await expect(
      setAgentCards(daemon, human, unscoped.credentialId, cardsOnWithoutLimits, 0, 'unscoped'),
    ).resolves.toStrictEqual({ kind: 'not_eligible' });
  }, 120_000);

  it('answers unknown_credential for card approvals on a credential the daemon never issued', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');

    await expect(
      setAgentCards(daemon, human, `ncr_${'0'.repeat(32)}`, cardsOnWithoutLimits, 0, 'missing'),
    ).resolves.toStrictEqual({ kind: 'unknown_credential' });
  }, 120_000);

  it('answers version_conflict with the stored setting when the human sets card approvals at a stale version', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const scoped = await issueAgent(daemon, human, 'cards-stale', cardScoped);

    await expect(
      setAgentCards(daemon, human, scoped.credentialId, cardsOnWithoutLimits, 3, 'stale'),
    ).resolves.toStrictEqual({
      kind: 'version_conflict',
      credentialId: scoped.credentialId,
      setting: { approvals: { kind: 'off' }, version: 0 },
    });
  }, 120_000);

  it('answers unknown_credential for card approvals on a revoked credential and leaves it out of the list', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const scoped = await issueAgent(daemon, human, 'cards-revoked', cardScoped);
    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.credential.revoke',
      { credentialId: scoped.credentialId },
      'cards-revoke',
    );

    await expect(
      setAgentCards(daemon, human, scoped.credentialId, cardsOnWithoutLimits, 0, 'revoked'),
    ).resolves.toStrictEqual({ kind: 'unknown_credential' });
    await expect(listAgentCards(daemon, human, 'cards-list-none')).resolves.toStrictEqual([]);
  }, 120_000);

  it('turns card approvals off when an accepted scope change takes the card scope away, so adding the scope back leaves them off', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'cards-rescoped', cardScoped);
    await setAgentCards(daemon, human, agent.credentialId, cardsOnWithoutLimits, 0, 'rescoped-on');
    const proposal = await planAndPropose(daemon, agent.credentialSecret, 'rescoped');
    await expect(
      readCard(daemon, agent.credentialSecret, proposal.actionId),
    ).resolves.toMatchObject({ kind: 'asking' });

    await changeScopes(daemon, human, agent.credentialId, M3_AGENT_SCOPES, 1, 'rescoped-without');
    await changeScopes(daemon, human, agent.credentialId, cardScoped, 2, 'rescoped-with');

    await expect(
      readCard(daemon, agent.credentialSecret, proposal.actionId),
    ).resolves.toStrictEqual({ kind: 'unknown' });
    await expect(listAgentCards(daemon, human, 'rescoped-list')).resolves.toStrictEqual([
      {
        credentialId: agent.credentialId,
        displayName: 'cards-rescoped',
        approvals: { kind: 'off' },
        version: 2,
        state: 'off',
      },
    ]);
  }, 120_000);

  it('records in the audit log the card approvals that an accepted scope change turned off, under the human who accepted it', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'cards-rescoped-audit', cardScoped);
    await setAgentCards(daemon, human, agent.credentialId, cardsOnWithoutLimits, 0, 'audit-on');

    await changeScopes(daemon, human, agent.credentialId, M3_AGENT_SCOPES, 1, 'audit-without');

    expect(agentCardAuditRows(daemon)).toMatchObject([
      { actorId: human.humanId, evidence: { credentialId: agent.credentialId, version: 1 } },
      {
        actorId: human.humanId,
        evidence: { credentialId: agent.credentialId, state: 'off', capKind: null, version: 2 },
      },
    ]);
  }, 120_000);

  it('turns card approvals off for an unrevoked credential that has no card scope', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const unscoped = await issueAgent(daemon, human, 'cards-off-unscoped', M3_AGENT_SCOPES);

    await expect(
      setAgentCards(daemon, human, unscoped.credentialId, { kind: 'off' }, 0, 'off-unscoped'),
    ).resolves.toStrictEqual({
      kind: 'set',
      credentialId: unscoped.credentialId,
      setting: { approvals: { kind: 'off' }, version: 0 },
    });
  }, 120_000);

  it('refuses to turn card approvals on while the clock is untrusted, and stores no setting and no audit record', async () => {
    const startWall = Date.now();
    const startMonotonic = Math.round(performance.now());
    let skew = 0;
    const clock: Clock.Clock = Effect.runSync(Effect.scoped(TestClock.make()));
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
      controlledTime: {
        readings: {
          wallClockNow: () => startWall + Math.round(performance.now()) - startMonotonic + skew,
          monotonicNow: () => Math.round(performance.now()),
        },
        clock,
      },
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'cards-untrusted', cardScoped);
    skew = 5_000;

    await expect(
      setAgentCards(daemon, human, agent.credentialId, cardsOnWithoutLimits, 0, 'untrusted-on'),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_REJECTED' });
    expect(storedAgentCardRows(daemon)).toStrictEqual([]);
    expect(agentCardAuditRows(daemon)).toStrictEqual([]);
  }, 120_000);

  it('answers set with the stored setting and no new version when card approvals are already off, whatever version the caller expected', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'cards-already-off', cardScoped);
    await setAgentCards(daemon, human, agent.credentialId, cardsOnWithoutLimits, 0, 'off-on');
    await setAgentCards(daemon, human, agent.credentialId, { kind: 'off' }, 1, 'off-first');

    await expect(
      setAgentCards(daemon, human, agent.credentialId, { kind: 'off' }, 0, 'off-again'),
    ).resolves.toStrictEqual({
      kind: 'set',
      credentialId: agent.credentialId,
      setting: { approvals: { kind: 'off' }, version: 2 },
    });
  }, 120_000);

  it('refuses the approval card read with MISSING_SCOPE to an agent without the card scope', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'card-unscoped', M3_AGENT_SCOPES);
    const proposal = await planAndPropose(daemon, agent.credentialSecret, 'card-unscoped');

    await expect(
      invokeSecret(daemon, agent.credentialSecret, 'authority.proposal-card.read', {
        actionId: proposal.actionId,
      }),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'MISSING_SCOPE' });
  }, 120_000);

  it('plans, proposes an awaiting_approval action, and reads it back through a query of action.read', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    const proposal = await planAndPropose(daemon, agent.credentialSecret, 'read-back');
    expect(proposal.proposed).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'accepted',
        record: { recordType: 'action', recordId: proposal.actionId },
        action: { state: 'awaiting_approval' },
        replayed: false,
      },
    });
    const client = agentClient(daemon, agent.credentialSecret);
    await expect(
      queryAs(client, 'action.read', 'action.read', { actionId: proposal.actionId }, 'query-read'),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'visible',
        action: { id: proposal.actionId, state: 'awaiting_approval' },
      },
    });
    await expect(
      queryAs(
        client,
        'action.cancel',
        'action.cancel',
        { actionId: proposal.actionId },
        'query-cancel',
      ),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
  }, 120_000);

  it('recovers an action proposal by its idempotency key only for a credential holding actions:propose', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    const proposal = await planAndPropose(daemon, agent.credentialSecret, 'recover');
    await expect(
      agentClient(daemon, agent.credentialSecret).recover(
        recoveryRequest('action.propose', proposal.idempotencyKey, 'recover-proposal'),
      ),
    ).resolves.toStrictEqual({
      kind: 'record-recovered',
      record: {
        revision: 'durable-record-reference.v1',
        kind: 'durable-record-reference',
        recordType: 'action',
        recordId: proposal.actionId,
      },
      version: { revision: 'record-version.v1', kind: 'record-version', value: proposal.version },
    });
    const reader = await issueAgent(
      daemon,
      human,
      'reader',
      M3_AGENT_SCOPES.filter((scope) => scope !== 'actions:propose'),
    );
    await expect(
      agentClient(daemon, reader.credentialSecret).recover(
        recoveryRequest('action.propose', proposal.idempotencyKey, 'recover-unscoped'),
      ),
    ).resolves.toStrictEqual({ kind: 'record-unknown' });
  }, 120_000);

  it('recovers a withdrawn proposal by its withdrawal key at the version the withdrawal committed', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    const proposal = await planAndPropose(daemon, agent.credentialSecret, 'withdraw');
    const withdrawal = {
      idempotencyKey: 'withdraw-lost-response',
      callerRequestId: 'caller-withdraw-lost-response',
      actionId: proposal.actionId,
    };
    const withdrawn = recordOf(
      recordOf(
        await invokeSecret(daemon, agent.credentialSecret, 'action.withdraw', withdrawal, {
          idempotencyKey: withdrawal.idempotencyKey,
          requestId: withdrawal.callerRequestId,
        }),
      )?.output,
    );
    expect(withdrawn).toMatchObject({
      kind: 'withdrawn',
      action: { id: proposal.actionId, state: 'cancelled' },
      replayed: false,
    });
    const withdrawnVersion = recordOf(withdrawn?.action)?.version;
    expect(withdrawnVersion).toBeGreaterThan(proposal.version);
    await expect(
      agentClient(daemon, agent.credentialSecret).recover(
        recoveryRequest('action.withdraw', withdrawal.idempotencyKey, 'recover-withdrawal'),
      ),
    ).resolves.toStrictEqual({
      kind: 'record-recovered',
      record: {
        revision: 'durable-record-reference.v1',
        kind: 'durable-record-reference',
        recordType: 'action',
        recordId: proposal.actionId,
      },
      version: { revision: 'record-version.v1', kind: 'record-version', value: withdrawnVersion },
    });
  }, 120_000);

  it('recovers an M2 control-change request by its key only under the operation ID that binds it', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    const created = await createIssuance(daemon, human, 'pending-issue', ['audit:read']);
    const createdOutput = recordOf(recordOf(created)?.output);
    const requestId = textField(createdOutput?.request, 'id');
    expect(createdOutput?.record).toMatchObject({ recordId: requestId });
    await expect(
      recoverAsHuman(
        daemon,
        human,
        'authority.control-change.create',
        'idem-pending-issue',
        'recover-create',
      ),
    ).resolves.toStrictEqual({
      kind: 'record-recovered',
      record: createdOutput?.record,
      version: createdOutput?.version,
    });
    await expect(
      recoverAsHuman(
        daemon,
        human,
        'authority.control-change.read',
        'idem-pending-issue',
        'recover-read',
      ),
    ).resolves.toStrictEqual({ kind: 'record-unknown' });
    await expect(
      recoverAsHuman(daemon, human, 'action.unknown', 'idem-pending-issue', 'recover-unknown'),
    ).resolves.toStrictEqual({ kind: 'record-unknown' });
  }, 120_000);

  it('wakes an agent wait on its action record with record-changed after the human approves the proposal', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    const proposal = await planAndPropose(daemon, agent.credentialSecret, 'wait');
    const client = agentClient(daemon, agent.credentialSecret);
    const proposedVersion = proposal.version;
    await expect(
      client.wait(actionWait(proposal.actionId, proposedVersion, 'wait-before')),
    ).resolves.toMatchObject({ kind: 'record-unchanged' });
    await expect(approveProposal(daemon, human, proposal.actionId)).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'decided', outcome: 'approved_once' },
    });
    const changed = await client.wait(actionWait(proposal.actionId, proposedVersion, 'wait-after'));
    expect(changed).toMatchObject({
      kind: 'record-changed',
      record: { recordType: 'action', recordId: proposal.actionId },
    });
    expect(changed.kind === 'record-changed' && changed.version.value).toBeGreaterThan(
      proposedVersion,
    );
  }, 120_000);

  it('answers a wait on an action record by an agent without actions:read exactly as a wait on an unknown action', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...verificationVenue,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'proposer', M3_AGENT_SCOPES);
    const proposal = await planAndPropose(daemon, agent.credentialSecret, 'unread');
    await approveProposal(daemon, human, proposal.actionId);
    const unscoped = await issueAgent(
      daemon,
      human,
      'unscoped',
      M3_AGENT_SCOPES.filter((scope) => scope !== 'actions:read'),
    );
    const client = agentClient(daemon, unscoped.credentialSecret);
    const unknownActionId = `act_${'0'.repeat(32)}`;
    const unread = await client.wait(actionWait(proposal.actionId, 1, 'wait-unread'));
    const unknown = await client.wait(actionWait(unknownActionId, 1, 'wait-unknown'));
    expect(unread).toStrictEqual({
      ...unknown,
      record: { ...actionWait(proposal.actionId, 1, 'wait-unread').record },
    });
    expect(unread).toMatchObject({ kind: 'record-unchanged', version: { value: 1 } });
  }, 120_000);

  it('fails startup with UndeclaredRegistration when the registration inventory omits one M3 registration', async () => {
    const started = startInProcessDaemon({
      layout: temporaryLayout(),
      registrationInventory: registrationInventoryWithout({
        namespace: 'action.propose',
        registeredByModuleId: 'local-runtime-exchange-lifecycle',
      }),
      ...ordinary,
    });
    const failure: unknown = await started.then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.cause : error),
    );
    expect(failure).toBeInstanceOf(UndeclaredRegistration);
    expect(failure).toMatchObject({ namespace: 'action.propose' });
  }, 120_000);

  it('returns DISCLOSURE_FAILED with a diagnostic reference and no record details when an invocation output fails disclosure', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    await plantSecretShapedPrincipalName(daemon, human);
    const listed = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.principals.list',
      {},
      'list-planted',
      { requestId: 'list-planted' },
    );
    expect(listed).toStrictEqual({
      revision: 'disclosure-failure.v1',
      kind: 'disclosure-failure',
      code: 'DISCLOSURE_FAILED',
      diagnosticReference: matching.stringMatching(/^diagnostic_[0-9a-f]{32}$/),
      trace: matching.objectContaining({ requestId: 'list-planted' }),
    });
    expect(JSON.stringify(listed)).not.toContain(PLANTED_RECOVERY_CODE);
  }, 120_000);

  it('returns DISCLOSURE_FAILED with a diagnostic reference and no record details when a query output fails disclosure', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    await plantSecretShapedPrincipalName(daemon, human);
    const queried = await queryAsHuman(daemon, human, 'identity.principals.list', 'query-planted');
    expect(queried).toStrictEqual({
      revision: 'disclosure-failure.v1',
      kind: 'disclosure-failure',
      code: 'DISCLOSURE_FAILED',
      diagnosticReference: matching.stringMatching(/^diagnostic_[0-9a-f]{32}$/),
      trace: matching.objectContaining({ requestId: 'query-planted' }),
    });
    expect(JSON.stringify(queried)).not.toContain(PLANTED_RECOVERY_CODE);
  }, 120_000);

  it('records the disclosure failure under its reference in the owner-only diagnostics file and the runtime log without the rejected value', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    await plantSecretShapedPrincipalName(daemon, human);
    const listed = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.principals.list',
      {},
      'list-recorded',
      { requestId: 'list-recorded' },
    );
    const diagnosticReference = DiagnosticReferenceSchema.parse(
      textField(listed, 'diagnosticReference'),
    );

    expect(
      findDisclosureDiagnostic({ stateDirectory: daemon.stateDirectory, diagnosticReference }),
    ).toMatchObject({
      kind: 'found',
      diagnostic: {
        diagnosticReference,
        operationId: 'identity.principals.list',
        phase: 'secret-scan',
        fieldPaths: [matching.arrayContaining(['output'])],
      },
    });
    const diagnosticsFile = disclosureDiagnosticsPath(daemon.stateDirectory);
    expect(lstatSync(diagnosticsFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(diagnosticsFile, 'utf8')).not.toContain(PLANTED_RECOVERY_CODE);
    const logged = daemon.logLines().filter((line) => line.includes(diagnosticReference));
    expect(logged).toHaveLength(1);
    expect(daemon.logLines().join('\n')).not.toContain(PLANTED_RECOVERY_CODE);
  }, 120_000);

  it('returns the same DISCLOSURE_FAILED result and keeps serving when the diagnostics file cannot be written', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    await plantSecretShapedPrincipalName(daemon, human);
    const diagnosticsFile = disclosureDiagnosticsPath(daemon.stateDirectory);
    mkdirSync(diagnosticsFile);
    writeFileSync(path.join(diagnosticsFile, 'occupied'), '');

    const first = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.principals.list',
      {},
      'list-unrecorded',
      { requestId: 'list-unrecorded' },
    );
    const second = await queryAsHuman(
      daemon,
      human,
      'identity.principals.list',
      'query-unrecorded',
    );

    for (const result of [first, second]) {
      expect(result).toStrictEqual({
        revision: 'disclosure-failure.v1',
        kind: 'disclosure-failure',
        code: 'DISCLOSURE_FAILED',
        diagnosticReference: matching.stringMatching(/^diagnostic_[0-9a-f]{32}$/),
        trace: matching.any(Object),
      });
      const reference = textField(result, 'diagnosticReference');
      expect(
        daemon.logLines().some((line) => line.includes('not recorded') && line.includes(reference)),
      ).toBe(true);
    }
    expect(lstatSync(diagnosticsFile).isDirectory()).toBe(true);
  }, 120_000);

  it('returns the same DISCLOSURE_FAILED result and warns that the diagnostic was not recorded while another running process holds the diagnostics lock', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    await plantSecretShapedPrincipalName(daemon, human);
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000_000)'], {
      stdio: 'ignore',
    });
    lockHolders.push(holder);
    const lockFile = disclosureDiagnosticsLockPath(daemon.stateDirectory);
    const held = `${JSON.stringify({ pid: holder.pid })}\n`;
    writeFileSync(lockFile, held, { mode: 0o600 });

    const result = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.principals.list',
      {},
      'list-locked',
      { requestId: 'list-locked' },
    );

    expect(result).toStrictEqual({
      revision: 'disclosure-failure.v1',
      kind: 'disclosure-failure',
      code: 'DISCLOSURE_FAILED',
      diagnosticReference: matching.stringMatching(/^diagnostic_[0-9a-f]{32}$/),
      trace: matching.any(Object),
    });
    const reference = textField(result, 'diagnosticReference');
    expect(
      daemon
        .logLines()
        .some(
          (line) =>
            line.includes('disclosure diagnostic was not recorded') &&
            line.includes(reference) &&
            line.includes('DIAGNOSTICS_LOCK_HELD'),
        ),
    ).toBe(true);
    expect(readFileSync(lockFile, 'utf8')).toBe(held);
    expect(
      readdirSync(daemon.stateDirectory).filter((file) => file.includes('diagnostics')),
    ).toEqual([path.basename(lockFile)]);
  }, 120_000);

  it('accepts the human issuing an agent credential with every M3 agent scope, keeps the scopes in sorted order, and the credential authenticates', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'm3-scopes', M3_AGENT_SCOPES);
    expect(agent.decided).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'decided',
        outcome: 'accepted',
        credentialId: agent.credentialId,
        request: {
          state: 'accepted',
          proposal: {
            scopes: [
              'actions:cancel',
              'actions:propose',
              'actions:read',
              'books:read',
              'exchange:plan',
              'standing-authorizations:read',
            ],
          },
        },
      },
    });
    const self = await invokeSecret(daemon, agent.credentialSecret, 'identity.self.read', {});
    expect(self).toMatchObject({
      kind: 'normalized-result',
      output: { principal: { principalKind: 'agent' } },
    });
  }, 120_000);
});
