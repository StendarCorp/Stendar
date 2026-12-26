import { Effect, Logger } from 'effect';
import type {
  ActionAttempt,
  ActionClaim,
  ActionCoverage,
  EffectExecutionPort,
  ProviderEvidence,
} from '@stendar/control/actions';
import { readActionRow, transitionAction } from '@stendar/control/actions/assembly';
import {
  APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
  setApprovalSetting,
} from '@stendar/control/authority/approval-settings/assembly';
import { CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/capability-controls/assembly';
import { CapabilityControlsDocumentSchema } from '@stendar/control/authority/capability-controls';
import {
  ControlChangeProposalV2Schema,
  controlChangeRequestId,
} from '@stendar/control/authority/control-changes';
import {
  capabilityControlCapacityRef,
  type Capacity,
} from '@stendar/control/authority/reservations';
import { capacityTotals } from '@stendar/control/authority/reservations/assembly';
import { BUILT_IN_POLICY_REVISION } from '@stendar/control/authority/policy';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import type { DecisionMaterialBuilder } from '@stendar/control/authority/proposals';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
} from '@stendar/control/authority/standing-authorizations';
import {
  applyAcceptedStandingAuthorization,
  revokeStandingAuthorization,
} from '@stendar/control/authority/standing-authorizations/assembly';
import { VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/valuation-settings/assembly';
import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import { DecimalSchema } from '@stendar/control/contracts';
import { makeCancellation } from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeExpiry } from '@stendar/control/coordination/expiry';
import {
  makeInFlightPortCalls,
  makeOutcomeRecording,
} from '@stendar/control/coordination/outcome-recording';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import { makeReconciliation } from '@stendar/control/coordination/reconciliation';
import { makeRestartClassification } from '@stendar/control/coordination/restart-classification';
import {
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
  exchangeEvidence,
  exchangePlanDigestV2,
  interpretExchangeEvidence,
  type ExchangeEnvelopeV2,
} from '@stendar/feature-exchange';
import {
  enrolledHuman,
  financialStart,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import {
  agent,
  dependencies,
  globalScope,
  grantHumanResume,
  grantHumanStop,
  human,
  installGlobalRoute,
  iso,
  resumeAnswer,
  startWorker,
  stop,
  stopInput,
  workerInstance,
  type Fence,
} from '../../../../control/tests/support/emergency-stop-fixtures.js';
import type { AlterableTestDatabase } from '../../../../control/tests/support/sqlite-test-database.js';

export type Database = FinancialHarness<AlterableTestDatabase>;

const minute = 60_000;
const PLAN_LASTS = 15 * minute;
const month = 30 * 24 * 60 * minute;
const FAR_AWAY = '1000000';
const posture = 'verification_fixture';
const recordedAt = iso(financialStart);
const liveBinding = 'con_0123456789abcdef0123456789abcdef';
const appendNothing = () => undefined;

export const ORDER_KINDS = {
  granted: { account: 'venue-account-1', bindingId: 'verification-venue' },
  forgiven: { account: 'venue-account-2', bindingId: 'verification-venue' },
  allowed: { account: 'venue-account-3', bindingId: 'verification-venue' },
  approved: { account: 'venue-account-4', bindingId: 'verification-venue' },
  live: { account: 'venue-account-5', bindingId: liveBinding },
  unlimited: { account: 'venue-account-6', bindingId: 'verification-venue' },
} as const;

export type OrderKind = keyof typeof ORDER_KINDS;

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(Logger.layer([]))));

const material: DecisionMaterialBuilder = (source) => ({
  revision: 'decision-material.v1',
  effectType: source.effectType,
  title: 'Buy VTK',
  lines: [{ label: 'Account', value: source.effectFacts.accountId, disclosureClass: 'identifier' }],
  consequences: 'Debits the account',
  feeExplanation: 'No fee',
  expiresAt: source.validUntil,
});

const envelopeOf = (kind: OrderKind, now: number): ExchangeEnvelopeV2 => {
  const { account, bindingId } = ORDER_KINDS[kind];
  return ExchangeEnvelopeV2Schema.parse({
    schemaVersion: 2,
    workspaceId: 'default',
    accountId: account,
    baseAsset: 'VTK',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: '10',
    orderType: 'limit',
    limitPrice: '1',
    worstPrice: null,
    timeInForce: 'good_til_cancelled',
    feeAsset: 'USD',
    feeSource: 'binding_schedule',
    feeBound: '1',
    feeRate: null,
    completion: { kind: 'exact', quantity: '10' },
    executionBinding: {
      bindingId,
      revision: 1,
      capabilityDigest: 'ab'.repeat(32),
      connectorId: null,
    },
    executionPosture: posture,
    requiredRecoveryStrength: 'conclusive_lookup',
    validUntil: iso(now + PLAN_LASTS),
    permittedVariation: { kind: 'within_price_bound' },
    valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
  });
};

export const HELD_BY_AN_ORDER = 11;

const acceptedRequest = (digit: string, category: string) => ({
  id: controlChangeRequestId(`ccr_${digit.repeat(32)}`),
  requester: { kind: 'agent' as const, id: 'agent-1' },
  requesterDisplayName: null,
  workspaceId: 'default',
  category,
  revisionDigest: 'ab'.repeat(32),
  disclosureDigest: 'cd'.repeat(32),
  expiresAt: iso(financialStart + month),
  state: 'accepted' as const,
  pendingReason: null,
  decisionEpoch: 1,
  recordVersion: 2,
  callerRequestId: `caller-${digit}`,
  assignment: null,
});

const createGrant = (
  db: Database,
  digit: string,
  account: string,
  uncertainty: { readonly kind: 'none' } | { readonly kind: 'unbounded' },
) =>
  db.write((context) =>
    applyAcceptedStandingAuthorization(context, {
      appendAudit: appendNothing,
      access: db.access,
      humanId: enrolledHuman,
      recordedAt,
      request: {
        ...acceptedRequest(digit, 'financial_authority'),
        category: 'financial_authority',
        proposal: {
          kind: 'create_standing_authorization',
          document: StandingAuthorizationDocumentSchema.parse({
            subject: { principalKind: 'agent', principalId: 'agent-1' },
            workspaceId: 'default',
            effectType: 'exchange',
            accounts: { kind: 'list', values: [account] },
            instruments: { kind: 'any' },
            sides: { kind: 'any' },
            executionPostures: { kind: 'any' },
            executionBindings: { kind: 'any' },
            perActionNotional: { kind: 'bounded', amount: FAR_AWAY },
            rollingNotional: { kind: 'bounded', amount: FAR_AWAY, windowMilliseconds: month },
            rollingCount: { kind: 'bounded', count: 1_000, windowMilliseconds: month },
            expiry: { kind: 'no_expiry' },
            composition: { kind: 'standalone_only' },
            uncertainty,
          }),
        },
      },
    }),
  );

const forAccount = (account: string) => ({
  effectTypes: { kind: 'any' },
  accounts: { kind: 'list', values: [account] },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
});

const acceptPolicy = (db: Database) =>
  db.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_policy',
      expectedRevision: 1,
      document: {
        ...BUILT_IN_POLICY_REVISION.document,
        rules: [
          ...BUILT_IN_POLICY_REVISION.document.rules,
          {
            kind: 'effect_rule',
            name: 'allowed',
            match: forAccount(ORDER_KINDS.allowed.account),
            result: 'allow',
          },
          ...(['allowed', 'approved'] as const).map((kind) => ({
            kind: 'rolling_budget',
            name: `${kind}-budget`,
            match: forAccount(ORDER_KINDS[kind].account),
            windowMilliseconds: month,
            maximumNotional: FAR_AWAY,
            onExceed: 'deny',
          })),
        ],
      },
    });
    if (proposal.kind !== 'change_policy') throw new Error('expected a policy change');
    applyAcceptedPolicyChange(context, {
      appendAudit: appendNothing,
      access: db.access,
      humanId: enrolledHuman,
      recordedAt,
      request: { ...acceptedRequest('5', 'policy'), category: 'policy', proposal },
    });
  });

const liveControlsDocument = CapabilityControlsDocumentSchema.parse({
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['limit'],
  instruments: { kind: 'any' },
  limits: {
    perOrderNotional: { kind: 'value', notional: FAR_AWAY },
    rollingNotional: { kind: 'value', notional: FAR_AWAY, windowMilliseconds: month },
    rollingOrderCount: { kind: 'value', count: 1_000, windowMilliseconds: month },
  },
  weakRecovery: 'accepted',
  worstPriceMargin: '0.01',
});

export const prepareAmounts = async (db: Database): Promise<Fence> => {
  await db.write((context) => {
    for (const { createStatement } of [
      ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
      ...CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
      ...VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
      ...BOOKS_PERSISTENCE_DEFINITIONS,
    ]) {
      db.access.execute(context, createStatement);
    }
    setApprovalSetting(context, {
      access: db.access,
      humanId: enrolledHuman,
      settingKey: 'global',
      value: { kind: 'milliseconds', milliseconds: 10 * minute },
      expectedVersion: 0,
      recordedAt,
      appendAudit: appendNothing,
    });
  });
  await installGlobalRoute(db);
  await createGrant(db, '1', ORDER_KINDS.granted.account, { kind: 'none' });
  await createGrant(db, '6', ORDER_KINDS.granted.account, { kind: 'none' });
  await createGrant(db, '2', ORDER_KINDS.forgiven.account, { kind: 'unbounded' });
  await acceptPolicy(db);
  await db.execute(
    'INSERT INTO stendar_authority_capability_controls (binding_id, workspace_id, document_json, version, updated_at) VALUES (?, ?, ?, 1, ?)',
    [liveBinding, 'default', JSON.stringify(liveControlsDocument), recordedAt],
  );
  await grantHumanStop(db, globalScope, '4');
  await grantHumanResume(db, globalScope);
  return startWorker(db);
};

export const programsOf = (db: Database, neverArrived: ReadonlySet<string>) => {
  const base = dependencies(db);
  const never = () => Effect.die(new Error('no step of this test does this'));
  const portOf = (bindingId: string): EffectExecutionPort => ({
    effectType: 'exchange',
    bindingId,
    prepare: never,
    submit: never,
    cancel: never,
    lookup: (_plan, _access, correlationId) =>
      Effect.succeed(
        neverArrived.has(correlationId)
          ? { kind: 'not_found', acceptanceClosed: true }
          : { kind: 'unavailable' },
      ),
    observe: () => Effect.succeed(null),
    interpret: (plan, evidence) =>
      interpretExchangeEvidence({
        plan,
        envelope: ExchangeEnvelopeV2Schema.parse(plan.envelope),
        evidence,
        facts: { ordering: 'source_sequence', maximumFillsPerOrder: 10 },
      }),
  });
  const ports = [portOf('verification-venue'), portOf(liveBinding)];
  const liveControls: NonNullable<Parameters<typeof makeExecutionStart>[0]['liveControls']> = {
    factsFor: ({ effectFacts }) =>
      effectFacts.bindingId === liveBinding
        ? {
            bindingId: liveBinding,
            bindingWorkspaceId: 'default',
            connectorId: 'coinbase-advanced-trade',
            orderType: 'limit',
            instrumentId: 'VTK-USD',
            quoteAsset: 'USD',
            feeAsset: 'USD',
            worstCaseNotional: DecimalSchema.parse(effectFacts.worstCaseNotional),
            requiredRecoveryStrength: 'conclusive_lookup',
            valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
          }
        : null,
  };
  const { commitOutcome } = makeOutcomeRecording({ ...base, ports });
  const deciding = {
    ...base,
    liveControls,
    materialBuilders: { exchange: material },
    runtimeInstanceId: 'runtime-damaged-amounts',
  };
  return {
    storePlan: makePlanStorage(base),
    acceptance: makeProposalAcceptance(deciding),
    executionStart: makeExecutionStart(deciding),
    commitment: makeCommitment({ ...base, liveControls }),
    commitOutcome,
    cancellation: makeCancellation(base),
    stop: makeEmergencyStop(base),
    expiry: makeExpiry(base),
    restart: makeRestartClassification(base),
    authority: makeFinancialAuthorityPrograms(base),
    reconciliation: makeReconciliation({
      ...base,
      ports,
      inFlight: makeInFlightPortCalls(),
      commitOutcome,
    }),
  };
};

const TABLES = ['stendar_authority_reservations', 'stendar_authority_usage'] as const;
export const UNREADABLE = '?! not a value';

export const damagedCells = (db: Database): number =>
  db.resource.alter((database) =>
    TABLES.reduce((total, table) => {
      const columns = columnNamesOf(database, table).map((name) => `coalesce(${name}, 0)`);
      const rows = database
        .prepare(`SELECT count(*) FROM ${table} WHERE '${UNREADABLE}' IN (${columns.join(', ')})`)
        .pluck()
        .get();
      return total + Number(rows);
    }, 0),
  );

type Alterable = Parameters<Parameters<AlterableTestDatabase['alter']>[0]>[0];

const columnNamesOf = (database: Alterable, table: string): readonly string[] =>
  database.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all().map(String);

interface Damage {
  readonly cell: string;
  readonly repair: () => void;
}

export const damageAnAmount = (
  db: Database,
  pick: (count: number) => number,
  ofAction: string | null,
): Damage | null =>
  db.resource.alter((database) => {
    const cells = TABLES.flatMap((table) =>
      database
        .prepare(
          `SELECT rowid FROM ${table} WHERE coalesce(?, action_id) = action_id ORDER BY rowid`,
        )
        .pluck()
        .all(ofAction)
        .flatMap((row) => columnNamesOf(database, table).map((column) => ({ table, row, column }))),
    );
    const cell = cells[pick(cells.length)];
    if (cell === undefined) return null;
    const { table, row, column } = cell;
    const good = database
      .prepare(`SELECT ${column} FROM ${table} WHERE rowid = ?`)
      .pluck()
      .get(row);
    database.exec('PRAGMA ignore_check_constraints = ON');
    database.prepare(`UPDATE ${table} SET ${column} = '${UNREADABLE}' WHERE rowid = ?`).run(row);
    database.exec('PRAGMA ignore_check_constraints = OFF');
    return {
      cell: `${table}.${column}`,
      repair: () => {
        db.resource.alter((repaired) => {
          repaired.exec('PRAGMA ignore_check_constraints = ON');
          repaired
            .prepare(
              `UPDATE OR IGNORE ${table} SET ${column} = ? WHERE rowid = ? AND ${column} = ?`,
            )
            .run(good, row, UNREADABLE);
          repaired
            .prepare(`DELETE FROM ${table} WHERE rowid = ? AND ${column} = ?`)
            .run(row, UNREADABLE);
          repaired.exec('PRAGMA ignore_check_constraints = OFF');
        });
      },
    };
  });

type Programs = ReturnType<typeof programsOf>;

export interface Order {
  readonly name: string;
  readonly kind: OrderKind;
  isPlannedToWait: boolean | null;
  actionId: string | null;
  claim: ActionClaim | null;
  attempt: Pick<ActionAttempt, 'id' | 'correlationId'> | null;
  evidence: number;
  filled: number;
  spent: number;
  grant: string | null;
  counts: boolean;
  holds: boolean;
  isForgiven: boolean;
  isClosed: boolean;
}

export interface Life {
  readonly db: Database;
  readonly programs: Programs;
  readonly orders: readonly Order[];
  readonly neverArrived: Set<string>;
  fence: Fence;
  instanceId: string;
  stops: number;
}

export const beginLife = (db: Database, fence: Fence, kinds: readonly OrderKind[]): Life => {
  const neverArrived = new Set<string>();
  return {
    db,
    neverArrived,
    programs: programsOf(db, neverArrived),
    fence,
    instanceId: workerInstance,
    stops: 0,
    orders: kinds.map((kind, index) => ({
      name: `${kind}-${String(index)}`,
      kind,
      isPlannedToWait: null,
      actionId: null,
      claim: null,
      attempt: null,
      evidence: 0,
      filled: 0,
      spent: 0,
      grant: null,
      counts: false,
      holds: false,
      isForgiven: false,
      isClosed: false,
    })),
  };
};

export const NOT_NOW = 'not now';

export const stateOf = async ({ db }: Life, { actionId }: Order) => {
  if (actionId === null) {
    return { state: 'not proposed', cause: null, blocker: null, coverage: null };
  }
  const [row] = await db.query(
    'SELECT state, terminal_cause, blocker_json, coverage_kind FROM stendar_actions_records WHERE id = ?',
    [actionId],
  );
  const blocker = row?.['blocker_json'];
  return {
    state: String(row?.['state']),
    cause: row?.['terminal_cause'] ?? null,
    blocker: typeof blocker === 'string' ? blocker : null,
    coverage: row?.['coverage_kind'] ?? null,
  };
};

export const isToldToWait = async ({ db }: Life, { actionId }: Order): Promise<boolean> => {
  const [row] = await db.query(
    'SELECT material_json FROM stendar_authority_proposal_assignments WHERE action_id = ? ORDER BY assignment_version DESC LIMIT 1',
    [actionId],
  );
  return String(row?.['material_json']).includes('this order waits even if you approve it');
};

const nowOf = ({ db }: Life): number => db.readings.wallClockMilliseconds;

const passTime = ({ db }: Life, milliseconds: number) => {
  db.readings.wallClockMilliseconds += milliseconds;
  db.readings.monotonicMilliseconds += milliseconds;
};

const grantIn = (coverage: ActionCoverage): string | null =>
  coverage.kind === 'standing_authorization' ? coverage.standingAuthorizationId : null;

const accept = async (life: Life, order: Order): Promise<string> => {
  if (order.actionId !== null) return NOT_NOW;
  const envelope = envelopeOf(order.kind, nowOf(life));
  const stored = await run(
    life.programs.storePlan(agent, () => ({
      kind: 'plan',
      draft: {
        effectType: 'exchange',
        envelope,
        digest: exchangePlanDigestV2(envelope),
        effectFacts: exchangeEffectFactsV2(envelope),
        preview: { summary: 'Buy VTK' },
        executionPosture: posture,
        validUntil: envelope.validUntil,
      },
      countsUnderConnection: order.kind === 'live',
    })),
  );
  if (stored.kind !== 'stored') return stored.kind;
  order.isPlannedToWait = stored.waitsForLimits;
  const accepted = await run(
    life.programs.acceptance.acceptProposal({
      principal: agent,
      body: {
        planId: stored.plan.id,
        planDigest: stored.plan.digest,
        idempotencyKey: order.name,
        callerRequestId: order.name,
        explanation: null,
        operationContractDigest: 'e'.repeat(64),
      },
    }),
  );
  if (accepted.kind !== 'accepted') return accepted.kind;
  const { record } = accepted.action;
  order.actionId = record.id;
  order.grant = grantIn(record.coverage);
  order.counts = record.state === 'scheduled' && accepted.action.blocker === null;
  order.holds = order.counts;
  return accepted.kind;
};

const approve = async (life: Life, { actionId }: Order): Promise<string> =>
  life.db.write((context) => {
    const { access } = life.db;
    const action = actionId === null ? null : readActionRow(context, access, actionId);
    if (action?.record.state !== 'awaiting_approval') return NOT_NOW;
    transitionAction(context, {
      access,
      actionId: action.record.id,
      expectedVersion: action.record.version,
      next: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: { kind: 'human_approval' },
        approvalValidity: { kind: 'no_expiry' },
      },
      recordedAt: iso(nowOf(life)),
    });
    return 'approved';
  });

const start = async (life: Life, order: Order): Promise<string> => {
  if (order.actionId === null || order.claim !== null) return NOT_NOW;
  const started = await run(
    life.programs.executionStart.startExecution({
      actionId: order.actionId,
      ...life.fence,
      instanceId: life.instanceId,
    }),
  );
  if (started.kind === 'reserved') {
    order.claim = started.claim;
    order.grant = grantIn(started.action.record.coverage);
    order.counts = order.grant !== null || ORDERS_UNDER_OTHER_LIMITS.includes(order.kind);
    order.holds = order.counts;
  }
  if (started.kind === 'blocked' || started.kind === 'rerouted') order.holds = false;
  return started.kind;
};

export const ORDERS_UNDER_OTHER_LIMITS: readonly OrderKind[] = ['allowed', 'approved', 'live'];

const claimed =
  (step: (life: Life, order: Order, actionId: string, claim: ActionClaim) => Promise<string>) =>
  async (life: Life, order: Order): Promise<string> => {
    const { actionId, claim } = order;
    if (actionId === null || claim === null) return NOT_NOW;
    order.claim = null;
    return step(life, order, actionId, claim);
  };

const giveUp = claimed(async ({ programs }, order, actionId) => {
  const released = await run(programs.executionStart.releaseExecutionStart({ actionId }));
  if (released.kind === 'released') order.holds = false;
  return released.kind;
});

const abandon = claimed(async ({ programs }, _order, actionId, claim) => {
  const abandoned = await run(programs.commitment.abandonBeforeAttempt({ actionId, claim }));
  return abandoned.kind;
});

const commit = claimed(async ({ programs }, order, actionId, claim) => {
  const { bindingId } = ORDER_KINDS[order.kind];
  const committed = await run(programs.commitment.commitAttempt({ actionId, claim, bindingId }));
  if (committed.kind === 'committed') order.attempt = committed.attempt;
  if (committed.kind === 'blocked' || committed.kind === 'restart_execution') order.holds = false;
  return committed.kind;
});

type Stamp = Pick<
  Parameters<typeof exchangeEvidence>[0],
  'sourceSequence' | 'observedAt' | 'executionPosture'
>;
type Observed = (stamp: Stamp) => ProviderEvidence;

const report = async (life: Life, order: Order, observed: readonly Observed[]): Promise<string> => {
  const { actionId, attempt } = order;
  if (actionId === null || attempt === null) return NOT_NOW;
  const acceptance: Observed = (stamp) =>
    exchangeEvidence({
      ...stamp,
      kind: 'submission_accepted',
      payload: { orderRef: order.name, correlationId: attempt.correlationId },
    });
  const evidence = [...(order.evidence === 0 ? [acceptance] : []), ...observed].map((observe) => {
    order.evidence += 1;
    return observe({
      sourceSequence: order.evidence,
      observedAt: iso(nowOf(life)),
      executionPosture: posture,
    });
  });
  const outcome = await run(
    life.programs.commitOutcome({
      actionId,
      attemptId: attempt.id,
      evidence,
      uncertain: false,
      executionGeneration: life.fence.executionGeneration,
    }),
  );
  return outcome.kind;
};

const fillOf = (order: Order, quantity: number, price: number): Observed => {
  order.filled += quantity;
  order.spent += quantity * price;
  const payload = {
    orderRef: order.name,
    fillRef: `${order.name}-${String(order.filled)}`,
    quantity: String(quantity),
    price: String(price),
    fee: '0',
    feeAsset: 'USD',
  };
  return (stamp) => exchangeEvidence({ ...stamp, kind: 'fill', payload });
};

const statusOf =
  (order: Order, status: 'filled' | 'cancelled'): Observed =>
  (stamp) =>
    exchangeEvidence({
      ...stamp,
      kind: 'order_status',
      payload: {
        orderRef: order.name,
        status,
        filledQuantity: String(order.filled),
        remainingQuantity: String(10 - order.filled),
      },
    });

const isAtTheVenue = (order: Order): boolean => order.attempt !== null && !order.isClosed;

const fillSome =
  (price: number, quantity: number) =>
  async (life: Life, order: Order): Promise<string> =>
    isAtTheVenue(order) && order.filled + quantity < 10
      ? report(life, order, [fillOf(order, quantity, price)])
      : NOT_NOW;

const finish = async (life: Life, order: Order): Promise<string> => {
  if (!isAtTheVenue(order)) return NOT_NOW;
  order.isClosed = true;
  const last = fillOf(order, 10 - order.filled, 1);
  return report(life, order, [last, statusOf(order, 'filled')]);
};

const close = async (life: Life, order: Order): Promise<string> => {
  if (!isAtTheVenue(order)) return NOT_NOW;
  order.isClosed = true;
  return report(life, order, [statusOf(order, 'cancelled')]);
};

const fillLate = async (life: Life, order: Order): Promise<string> =>
  order.isClosed && order.filled < 10 ? report(life, order, [fillOf(order, 1, 1)]) : NOT_NOW;

const loseTheAnswer = async (life: Life, order: Order): Promise<string> => {
  const { actionId, attempt } = order;
  if (actionId === null || attempt === null || order.evidence > 0) return NOT_NOW;
  const outcome = await run(
    life.programs.commitOutcome({
      actionId,
      attemptId: attempt.id,
      evidence: [],
      uncertain: true,
      executionGeneration: life.fence.executionGeneration,
    }),
  );
  return outcome.kind;
};

const neverArrive = async (life: Life, order: Order): Promise<string> => {
  const { executionGeneration } = life.fence;
  if (order.attempt !== null && order.evidence === 0 && !order.isClosed) {
    life.neverArrived.add(order.attempt.correlationId);
    order.isClosed = true;
  }
  await run(life.programs.reconciliation.reconcileOnce({ executionGeneration }));
  return 'looked up';
};

const cancel = async (life: Life, order: Order): Promise<string> => {
  if (order.actionId === null) return NOT_NOW;
  life.stops += 1;
  const key = `cancel-${String(life.stops)}`;
  const cancelled = await run(
    life.programs.cancellation.requestCancellation({
      principal: { ...agent, scopes: [...agent.scopes, 'actions:cancel'] },
      actionId: order.actionId,
      idempotencyKey: key,
      callerRequestId: key,
      operationContractDigest: 'f'.repeat(64),
    }),
  );
  return cancelled.kind;
};

const waitUntilExpired = (milliseconds: number) => async (life: Life) => {
  passTime(life, milliseconds);
  const isOpen = damagedCells(life.db) === 0;
  await run(life.programs.expiry.expireOnce());
  for (const order of isOpen ? life.orders : []) {
    if (order.kind !== 'forgiven') continue;
    const { state } = await stateOf(life, order);
    if (state === 'reconciliation_required') order.isForgiven = true;
  }
};

const restart = async (life: Life) => {
  life.stops += 1;
  life.instanceId = `worker-${String(life.stops)}`;
  life.fence = await startWorker(life.db, life.instanceId);
  await run(life.programs.restart.classifyAtStartup(life.fence));
  for (const order of life.orders) order.claim = null;
};

const stopAndLift = async (life: Life) => {
  life.stops += 1;
  const key = String(life.stops);
  await stop(life.db, stopInput(human, globalScope, `stop-${key}`));
  await resumeAnswer(life.db, globalScope, `lift-${key}`);
};

const readEverything = async (life: Life) => {
  await run(life.programs.authority.readClosedLimits());
  await listGrants(life);
};

export const listGrants = async (life: Life) => {
  const listed = await run(
    life.programs.authority.listStandingAuthorizations({
      principal: human,
      beforeSequence: null,
      limit: 10,
    }),
  );
  if (listed.kind !== 'listed') throw new Error(`expected a list, got ${listed.kind}`);
  return listed.grants;
};

const revokeGrants = (atMost: number) => async (life: Life) => {
  const { db } = life;
  const rows = await db.query(
    "SELECT id, version FROM stendar_authority_standing_authorizations WHERE status = 'active' ORDER BY sequence LIMIT ?",
    [atMost],
  );
  await db.write((context) => {
    for (const { id, version } of rows) {
      revokeStandingAuthorization(context, {
        access: db.access,
        id: standingAuthorizationId(String(id)),
        expectedVersion: Number(version),
        humanId: enrolledHuman,
        recordedAt: iso(nowOf(life)),
        appendAudit: appendNothing,
      });
    }
  });
};

export const ORDER_STEPS = {
  accept,
  approve,
  start,
  commit,
  giveUp,
  abandon,
  fillSome: fillSome(1, 4),
  fillDear: fillSome(100, 1),
  finish,
  close,
  fillLate,
  loseTheAnswer,
  neverArrive,
  cancel,
} satisfies Readonly<Record<string, (life: Life, order: Order) => Promise<string>>>;

export const COMMON_STEPS = {
  waitAMinute: waitUntilExpired(minute),
  waitForThePlansToEnd: waitUntilExpired(2 * PLAN_LASTS),
  restart,
  stopAndLift,
  revokeTheFirstGrant: revokeGrants(1),
  revokeEveryGrant: revokeGrants(10),
  readEverything,
} satisfies Readonly<Record<string, (life: Life) => Promise<void>>>;

const ENDED = ['cancelled', 'denied', 'failed', 'partially_succeeded', 'plan_stale', 'succeeded'];

export const settle = async (life: Life) => {
  for (const order of life.orders) {
    const { state } = await stateOf(life, order);
    if (ENDED.includes(state)) order.holds = false;
  }
};

const grantsOf = async (db: Database, account: string): Promise<readonly Capacity[]> => {
  const rows = await db.query(
    'SELECT id FROM stendar_authority_standing_authorizations WHERE document_json LIKE ? ORDER BY sequence',
    [`%${account}%`],
  );
  return rows.map((row) => ({
    kind: 'standing_authorization',
    ref: standingAuthorizationId(String(row['id'])),
  }));
};

export const limitsOf = async (db: Database) =>
  ({
    granted: await grantsOf(db, ORDER_KINDS.granted.account),
    forgiven: await grantsOf(db, ORDER_KINDS.forgiven.account),
    allowed: [{ kind: 'policy_rule', ref: 'allowed-budget' }],
    approved: [{ kind: 'policy_rule', ref: 'approved-budget' }],
    live: (['rollingNotional', 'rollingOrderCount'] as const).map((limit) => ({
      kind: 'capability_control',
      ref: capabilityControlCapacityRef(liveBinding, limit),
    })),
    unlimited: [],
  }) satisfies Readonly<Record<OrderKind, readonly Capacity[]>>;

const usedBy = ({ holds, isForgiven, spent }: Order) => {
  if (!holds) return { notional: spent, count: spent > 0 ? 1 : 0 };
  const notional = isForgiven
    ? Math.max(spent - HELD_BY_AN_ORDER, 0)
    : Math.max(spent, HELD_BY_AN_ORDER);
  return { notional, count: 1 };
};

export const isUnderALimit = async ({ db }: Life, { kind }: Order): Promise<boolean> => {
  if (ORDERS_UNDER_OTHER_LIMITS.includes(kind)) return true;
  const active = await db.query(
    "SELECT id FROM stendar_authority_standing_authorizations WHERE status = 'active' AND document_json LIKE ?",
    [`%${ORDER_KINDS[kind].account}%`],
  );
  return active.length > 0;
};

export const usedUnder = (orders: readonly Order[], kind: OrderKind, limit: Capacity) =>
  orders
    .filter(
      (order) =>
        order.kind === kind &&
        order.counts &&
        (limit.kind !== 'standing_authorization' || order.grant === limit.ref),
    )
    .map(usedBy)
    .reduce(
      (total, used) => ({
        notional: total.notional + used.notional,
        count: total.count + used.count,
      }),
      { notional: 0, count: 0 },
    );

export const countedUnder = (db: Database, limits: readonly Capacity[]) =>
  run(
    db.resource.read((context) =>
      Effect.sync(() =>
        limits.map((capacity) =>
          capacityTotals(context, {
            access: db.access,
            capacity,
            windowMilliseconds: month,
            now: db.readings.wallClockMilliseconds,
          }),
        ),
      ),
    ),
  );

export const FILL_STEPS: readonly string[] = [
  'fillSome',
  'fillDear',
  'finish',
  'fillLate',
] satisfies readonly (keyof typeof ORDER_STEPS)[];

export const recordedFor = async ({ db }: Life, { actionId }: Order) => {
  const rows = await db.query(
    "SELECT capacity_kind || ' ' || capacity_ref AS name, CASE WHEN ? IN (id, capacity_kind, capacity_ref, notional, count, coalesce(limit_notional, 0), coalesce(notional_window_milliseconds, 0), coalesce(limit_count, 0), coalesce(count_window_milliseconds, 0), status, allowance_applied, created_at, coalesce(resolved_at, 0)) OR status <> 'active' THEN '0' ELSE notional END AS notional FROM stendar_authority_reservations WHERE action_id = ? UNION ALL SELECT capacity_kind || ' ' || capacity_ref, CASE WHEN ? IN (capacity_kind, capacity_ref, sequence, notional, count, above_limit, source, recorded_at) THEN '0' ELSE notional END FROM stendar_authority_usage WHERE action_id = ?",
    [UNREADABLE, actionId, UNREADABLE, actionId],
  );
  const totals = new Map<string, number>();
  for (const { name, notional } of rows) {
    const limit = String(name);
    if (limit.includes(UNREADABLE)) continue;
    totals.set(limit, (totals.get(limit) ?? 0) + Number(notional));
  }
  return totals;
};
