import { StandingAuthorizationDocumentSchema } from '@stendar/control/authority/standing-authorizations';
import { DecimalSchema } from '@stendar/control/contracts';
import { VerificationVenueConfigurationSchema } from '@stendar/verification-venue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { matching } from '../../../tests/matchers.js';
import { scenarioDeclarationFailures } from '../src/runner.js';
import { productionScenarios } from '../src/scenarios/registry.js';
import { unparsed } from '../src/scenario-support.js';
import {
  exchangeLifecycleInvariants,
  exchangeLifecycleScenario,
  waitForPartialFill,
  type ExchangeLifecycleObservation,
} from '../src/scenarios/exchange-lifecycle.js';
import {
  emergencyStopInvariants,
  emergencyStopScenario,
  type EmergencyStopObservation,
} from '../src/scenarios/emergency-stop.js';
import {
  buyPlanInput,
  createAgentSession,
  freshIdentity,
  invokeGuessed,
  liveSmokeGrantDocument,
  readAction,
  waitForTrustedClock,
  type Action,
  type ActionDetail,
} from '../src/financial-support.js';
import type { McpStdioEvidence, McpToolCallEvidence } from '../src/mcp-stdio-client.js';
import {
  mcpStdioSliceInvariants,
  mcpStdioSliceScenario,
  standingTermsShownBeforeAccept,
  type McpStdioSliceObservation,
} from '../src/scenarios/mcp-stdio-slice.js';
import {
  proposalDecisionInvariants,
  proposalDecisionScenario,
  type ProposalDecisionObservation,
} from '../src/scenarios/proposal-decision.js';
import {
  standingAuthorizationInvariants,
  standingAuthorizationScenario,
  type ActionWithCoverage,
  type GrantView,
  type StandingAuthorizationObservation,
} from '../src/scenarios/standing-authorization.js';
import type { ScenarioContext } from '../src/types.js';

const unused = (): never => {
  throw new Error('not used by this test');
};

type CliResult = Awaited<ReturnType<ScenarioContext['runCliResult']>>;

const contextAnswering = (answerInvoke: () => CliResult): ScenarioContext => ({
  root: '/verify',
  scratchRoot: '/verify/scratch',
  evidenceRoot: '/verify/evidence',
  baseUrl: 'local-ipc',
  port: 0,
  daemonPid: 1,
  startupNonce: 'nonce',
  daemonToken: 'token',
  passphrase: 'passphrase',
  signal: new AbortController().signal,
  cli: { command: 'node', args: ['stendar.js'] },
  mcp: { command: 'node', args: ['stdio.js'] },
  restartDaemon: unused,
  runCli: unused,
  runCliWithOutputDescriptor: unused,
  runCliInInstallation: unused,
  startCli: unused,
  runProduct: unused,
  runProductWithInput: unused,
  runTerminal: unused,
  writeEvidence: unused,
  rememberSecret: unused,
  runCliResult: async ([command, operationId]) =>
    command === 'describe'
      ? {
          status: 0,
          stderr: '',
          stdout: JSON.stringify({
            result: {
              kind: 'operation-described',
              contract: {
                revision: 'operation-reference.v1',
                kind: 'operation-reference',
                operationId,
                contractVersion: 1,
                inputDigest: 'a'.repeat(64),
                outputDigest: 'b'.repeat(64),
                contractDigest: 'c'.repeat(64),
              },
            },
          }),
        }
      : answerInvoke(),
});

const statusAnswers = (clocks: readonly string[]) => {
  const remaining = [...clocks];
  return {
    remaining,
    context: contextAnswering(() => {
      const clock = remaining.shift();
      if (clock === undefined) throw new Error('lifecycle.status read after the scripted answers');
      return {
        status: 0,
        stderr: 'Accepted normalized-result.',
        stdout: JSON.stringify({
          result: {
            kind: 'normalized-result',
            output: { enrollment: 'initialized', clock, occupancyHeld: true, families: [] },
          },
        }),
      };
    }),
  };
};

const decimal = (value: string) => DecimalSchema.parse(value);

const p1 = `act_${'1'.repeat(32)}`;
const p2 = `act_${'2'.repeat(32)}`;

const sixOfTenAction: Action = {
  id: p1,
  state: 'partially_succeeded',
  financialResult: { filledQuantity: '6', unfilledQuantity: '4', incurredFees: '0.02' },
  objectiveMet: false,
  attempts: [{ kind: 'submission' }, { kind: 'cancellation' }],
};

const flowRecord = {
  requests: [
    { kind: 'quote' as const, correlationId: null },
    { kind: 'submit' as const, correlationId: p1 },
    { kind: 'cancel' as const, correlationId: `${p1}:1` },
  ],
  orders: [{ correlationId: p1, filledQuantity: decimal('6'), status: 'cancelled' }],
  cancellations: [
    { correlationId: `${p1}:1`, status: 'confirmed' as const, cancelledQuantity: decimal('4') },
  ],
};

const heldSubmission = {
  kind: 'submission',
  status: 'open',
  ordinal: 0,
  createdAt: '2026-10-08T12:00:00.000Z',
};

const p2Order = {
  accountId: 'acct-1',
  instrumentId: 'BTC-USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  limitPrice: '1',
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
};

const p2Submit = {
  kind: 'submit',
  correlationId: p2,
  request: { actionId: p2, order: p2Order },
} as const;

const restartedRecord = {
  ...flowRecord,
  requests: [
    ...flowRecord.requests,
    p2Submit,
    { kind: 'lookup' as const, correlationId: p2, outcome: { kind: 'unavailable' } },
    { kind: 'lookup' as const, correlationId: p2, outcome: { kind: 'found' } },
  ],
  orders: [
    ...flowRecord.orders,
    { correlationId: p2, filledQuantity: decimal('10'), status: 'filled' },
  ],
};

const passingObservation: ExchangeLifecycleObservation = {
  initialAuditVerified: true,
  p1: {
    proposed: {
      kind: 'accepted',
      action: {
        ...sixOfTenAction,
        state: 'awaiting_approval',
        financialResult: null,
        objectiveMet: null,
        attempts: [],
      },
      replayed: false,
    },
    decision: { kind: 'decided', outcome: 'approved_once' },
    cancellationKind: 'requested',
    final: sixOfTenAction,
  },
  books: {
    orders: [{ executionPosture: 'verification_fixture' }],
    fills: [
      { quantity: '2', price: '1', executionPosture: 'verification_fixture' },
      { quantity: '4', price: '0.98', executionPosture: 'verification_fixture' },
    ],
    fees: [
      { amount: '0.01', executionPosture: 'verification_fixture' },
      { amount: '0.01', executionPosture: 'verification_fixture' },
    ],
    acquisitions: [{ quantity: '6', executionPosture: 'verification_fixture' }],
  },
  followUpPlans: {
    withinBudget: { decision: 'approval_required', ruleName: null },
    overBudget: { decision: 'deny', ruleName: 'exchange-budget' },
  },
  venueAfterFlow: flowRecord,
  idempotency: {
    repeated: { kind: 'accepted', action: sixOfTenAction, replayed: true },
    reusedKey: { kind: 'rejected', reason: 'idempotency-mismatch' },
    listedActionIds: [p1],
  },
  restart: {
    p2ActionId: p2,
    stateBeforeRestart: 'executing',
    attemptsBeforeRestart: [heldSubmission],
    venueBeforeRestart: {
      ...flowRecord,
      requests: [...flowRecord.requests, p2Submit],
    },
    final: {
      id: p2,
      state: 'succeeded',
      financialResult: { filledQuantity: '10', unfilledQuantity: '0', incurredFees: '0.01' },
      objectiveMet: true,
      attempts: [{ ...heldSubmission, status: 'resolved' }],
    },
    outcomeRecordedBaseline: 1,
    eventTypes: [
      'identity.human.enrolled',
      'action.outcome.recorded',
      'action.proposal.accepted',
      'action.restart.classified',
      'action.outcome.recorded',
    ],
    venueAfterRestart: restartedRecord,
  },
  finalAuditVerified: true,
};

const invariantIds = [
  'exchange-audit-initial-chain',
  'exchange-six-of-ten',
  'exchange-books',
  'exchange-usage-release',
  'exchange-venue-record',
  'exchange-idempotent-proposal',
  'exchange-restart-one-outcome',
  'exchange-audit-final-chain',
];

const failingObservations: readonly {
  readonly id: string;
  readonly observation: ExchangeLifecycleObservation;
  readonly detail: string;
}[] = [
  {
    id: 'exchange-audit-initial-chain',
    observation: { ...passingObservation, initialAuditVerified: false },
    detail: 'initial audit chain',
  },
  {
    id: 'exchange-six-of-ten',
    observation: {
      ...passingObservation,
      p1: { ...passingObservation.p1, final: { ...sixOfTenAction, objectiveMet: true } },
    },
    detail: 'objectiveMet',
  },
  {
    id: 'exchange-books',
    observation: {
      ...passingObservation,
      books: {
        ...passingObservation.books,
        fees: [
          { amount: '0.01', executionPosture: 'verification_fixture' },
          { amount: '0.01', executionPosture: 'paper_mode' },
        ],
      },
    },
    detail: 'paper_mode',
  },
  {
    id: 'exchange-usage-release',
    observation: {
      ...passingObservation,
      followUpPlans: {
        ...passingObservation.followUpPlans,
        overBudget: { decision: 'approval_required', ruleName: null },
      },
    },
    detail: 'approval_required',
  },
  {
    id: 'exchange-venue-record',
    observation: {
      ...passingObservation,
      venueAfterFlow: {
        ...flowRecord,
        cancellations: [{ correlationId: `${p1}:1`, status: 'pending', cancelledQuantity: null }],
      },
    },
    detail: 'pending',
  },
  {
    id: 'exchange-idempotent-proposal',
    observation: {
      ...passingObservation,
      idempotency: {
        ...passingObservation.idempotency,
        repeated: { kind: 'accepted', action: sixOfTenAction, replayed: false },
      },
    },
    detail: 'replayed',
  },
  {
    id: 'exchange-restart-one-outcome',
    observation: {
      ...passingObservation,
      restart: {
        ...passingObservation.restart,
        eventTypes: [...passingObservation.restart.eventTypes, 'action.outcome.recorded'],
      },
    },
    detail: 'action.outcome.recorded',
  },
  {
    id: 'exchange-restart-one-outcome',
    observation: {
      ...passingObservation,
      restart: {
        ...passingObservation.restart,
        attemptsBeforeRestart: [{ ...heldSubmission, createdAt: '2026-10-08T11:59:59.000Z' }],
      },
    },
    detail: 'original submission',
  },
  {
    id: 'exchange-restart-one-outcome',
    observation: {
      ...passingObservation,
      restart: {
        ...passingObservation.restart,
        venueAfterRestart: {
          ...restartedRecord,
          requests: restartedRecord.requests.filter(
            (request) => request.kind !== 'lookup' || request.outcome.kind !== 'unavailable',
          ),
        },
      },
    },
    detail: 'lookup',
  },
  {
    id: 'exchange-audit-final-chain',
    observation: { ...passingObservation, finalAuditVerified: false },
    detail: 'final audit chain',
  },
];

describe('exchange lifecycle invariants', () => {
  it('passes all eight invariants, in declaration order, for the worked six-of-ten flow and its restart', () => {
    expect(exchangeLifecycleInvariants(passingObservation)).toEqual(
      invariantIds.map((id) => ({ id, status: 'passed' })),
    );
  });

  it.each(failingObservations)(
    'fails only $id and identifies the mismatch in $detail',
    ({ id, observation, detail }) => {
      const results = exchangeLifecycleInvariants(observation);
      expect(results.map((result) => result.id)).toEqual(invariantIds);
      expect(
        results.filter((result) => result.status === 'failed').map((result) => result.id),
      ).toEqual([id]);
      expect(results.find((result) => result.id === id)?.detail).toContain(detail);
    },
  );

  it.each([
    ['venueBeforeRestart', 'accountId', 'acct-2'],
    ['venueBeforeRestart', 'instrumentId', 'ETH-USD'],
    ['venueBeforeRestart', 'side', 'sell'],
    ['venueBeforeRestart', 'quantity', '11'],
    ['venueAfterRestart', 'orderType', 'market'],
    ['venueAfterRestart', 'limitPrice', '2'],
    ['venueAfterRestart', 'worstPrice', '2'],
    ['venueAfterRestart', 'timeInForce', 'immediate_or_cancel'],
  ] as const)(
    'rejects a changed P2 order in %s when %s is %s despite the same attempt and fill',
    (record, field, value) => {
      const { restart } = passingObservation;
      const venue = restart[record];
      const order = { ...p2Order, [field]: value };
      const requests = venue.requests.map((request) =>
        request.kind === 'submit' && request.correlationId === p2
          ? { ...p2Submit, request: { actionId: p2, order } }
          : request,
      );
      const results = exchangeLifecycleInvariants({
        ...passingObservation,
        restart: { ...restart, [record]: { ...venue, requests } },
      });
      expect(results.filter((result) => result.status === 'failed')).toMatchObject([
        { id: 'exchange-restart-one-outcome', detail: matching.stringContaining(field) },
      ]);
    },
  );
});

describe('exchange lifecycle scenario declaration', () => {
  it('declares a verification-entry scenario that passes the runner declaration rules and runs right after audit-evidence', () => {
    expect(scenarioDeclarationFailures([exchangeLifecycleScenario])).toEqual([]);
    expect(scenarioDeclarationFailures(productionScenarios)).toEqual([]);
    const names = productionScenarios.map((scenario) => scenario.name);
    expect(names.indexOf('exchange-lifecycle')).toBe(names.indexOf('audit-evidence') + 1);
  });

  it('declares a venue configuration that the verification venue accepts', () => {
    const { daemon } = exchangeLifecycleScenario;
    expect(daemon.kind).toBe('verification-entry');
    if (daemon.kind !== 'verification-entry') return;
    expect(VerificationVenueConfigurationSchema.safeParse(daemon.venueConfiguration).success).toBe(
      true,
    );
  });
});

const g1 = `sta_${'a'.repeat(32)}`;
const g2 = `sta_${'b'.repeat(32)}`;
const coveredId = `act_${'3'.repeat(32)}`;
const winnerId = `act_${'4'.repeat(32)}`;
const waitingId = `act_${'5'.repeat(32)}`;
const afterRevocationId = `act_${'6'.repeat(32)}`;

const grant = ({
  id,
  status,
  notional,
  count,
  reservations = [],
}: {
  readonly id: string;
  readonly status: string;
  readonly notional: string;
  readonly count: number;
  readonly reservations?: GrantView['reservations'];
}): GrantView => ({
  id,
  status,
  remaining: {
    notional: { kind: 'bounded', amount: notional },
    count: { kind: 'bounded', count },
  },
  reservations,
});

const underGrant = { kind: 'standing_authorization', standingAuthorizationId: g1 };
const byHuman = { kind: 'human_approval', standingAuthorizationId: null };
const filledFour = { filledQuantity: '4', unfilledQuantity: '0', incurredFees: '0.01' };

const standingAction = (
  id: string,
  state: ActionWithCoverage['state'],
  coverage: ActionWithCoverage['coverage'],
  financialResult: ActionWithCoverage['financialResult'] = null,
): ActionWithCoverage => ({
  id,
  state,
  coverage,
  financialResult,
  objectiveMet: financialResult === null ? null : true,
  attempts: financialResult === null ? [] : [{ kind: 'submission' }],
});

const g1Exhausted = grant({ id: g1, status: 'active', notional: '1.98', count: 0 });

const passingStanding: StandingAuthorizationObservation = {
  initialAuditVerified: true,
  g1: {
    requestKind: 'standing-authorization-created',
    grants: [grant({ id: g1, status: 'active', notional: '10', count: 2 })],
  },
  covered: {
    proposed: standingAction(coveredId, 'scheduled', underGrant),
    final: standingAction(coveredId, 'succeeded', underGrant, filledFour),
    grantsAfter: [grant({ id: g1, status: 'active', notional: '5.99', count: 1 })],
  },
  concurrent: {
    finals: [
      standingAction(waitingId, 'awaiting_approval', byHuman),
      standingAction(winnerId, 'succeeded', underGrant, filledFour),
    ],
    grantsAfter: [g1Exhausted],
  },
  twin: {
    requestKind: 'same-terms-grant-active',
    sameTermsActive: [g1],
    grantsAfter: [g1Exhausted],
  },
  revocation: {
    g2Id: g2,
    grantsBefore: [g1Exhausted, grant({ id: g2, status: 'active', notional: '10', count: 2 })],
    revokeKind: 'revoked',
    grantsAfter: [g1Exhausted, grant({ id: g2, status: 'revoked', notional: '10', count: 2 })],
    proposed: standingAction(afterRevocationId, 'awaiting_approval', byHuman),
  },
  humanProposals: {
    afterCovered: [],
    afterConcurrent: [waitingId],
    afterRevocation: [waitingId, afterRevocationId],
  },
  venueRequests: [
    { kind: 'quote', correlationId: null },
    { kind: 'submit', correlationId: coveredId },
    { kind: 'quote', correlationId: null },
    { kind: 'quote', correlationId: null },
    { kind: 'submit', correlationId: winnerId },
    { kind: 'quote', correlationId: null },
  ],
  finalAuditVerified: true,
};

const standingInvariantIds = [
  'standing-audit-initial-chain',
  'standing-grant-visible',
  'standing-covered-without-interrupt',
  'standing-exactly-one-under-grant',
  'standing-twin-refused-while-active',
  'standing-revocation-routes-to-human',
  'standing-venue-record',
  'standing-audit-final-chain',
];

const failingStanding: readonly {
  readonly id: string;
  readonly observation: StandingAuthorizationObservation;
  readonly detail: string;
}[] = [
  {
    id: 'standing-audit-initial-chain',
    observation: { ...passingStanding, initialAuditVerified: false },
    detail: 'initial audit chain',
  },
  {
    id: 'standing-grant-visible',
    observation: {
      ...passingStanding,
      g1: {
        ...passingStanding.g1,
        grants: [grant({ id: g1, status: 'active', notional: '9.99', count: 2 })],
      },
    },
    detail: '9.99',
  },
  {
    id: 'standing-covered-without-interrupt',
    observation: {
      ...passingStanding,
      humanProposals: { ...passingStanding.humanProposals, afterCovered: [coveredId] },
    },
    detail: 'human proposals',
  },
  {
    id: 'standing-exactly-one-under-grant',
    observation: {
      ...passingStanding,
      concurrent: {
        ...passingStanding.concurrent,
        grantsAfter: [
          grant({
            id: g1,
            status: 'active',
            notional: '1.98',
            count: 0,
            reservations: [{ actionId: waitingId }],
          }),
        ],
      },
    },
    detail: 'reservation',
  },
  {
    id: 'standing-twin-refused-while-active',
    observation: {
      ...passingStanding,
      twin: {
        requestKind: 'standing-authorization-created',
        sameTermsActive: undefined,
        grantsAfter: [g1Exhausted, grant({ id: g2, status: 'active', notional: '10', count: 2 })],
      },
    },
    detail: 'standing-authorization-created',
  },
  {
    id: 'standing-twin-refused-while-active',
    observation: {
      ...passingStanding,
      twin: { ...passingStanding.twin, sameTermsActive: [g2] },
    },
    detail: 'expected exactly G1',
  },
  {
    id: 'standing-revocation-routes-to-human',
    observation: {
      ...passingStanding,
      revocation: { ...passingStanding.revocation, revokeKind: 'version_conflict' },
    },
    detail: 'version_conflict',
  },
  {
    id: 'standing-revocation-routes-to-human',
    observation: {
      ...passingStanding,
      revocation: {
        ...passingStanding.revocation,
        g2Id: undefined,
        revokeKind: 'not run because the agent saw 2 new grants',
      },
    },
    detail: 'G2 before revocation was not listed',
  },
  {
    id: 'standing-venue-record',
    observation: {
      ...passingStanding,
      venueRequests: [
        ...passingStanding.venueRequests,
        { kind: 'submit', correlationId: afterRevocationId },
      ],
    },
    detail: afterRevocationId,
  },
  {
    id: 'standing-audit-final-chain',
    observation: { ...passingStanding, finalAuditVerified: false },
    detail: 'final audit chain',
  },
];

describe('standing authorization invariants', () => {
  it('passes all eight invariants, in declaration order, for the worked covered, concurrent, refused twin, and revoked flow with the waiting action listed first', () => {
    expect(standingAuthorizationInvariants(passingStanding)).toEqual(
      standingInvariantIds.map((id) => ({ id, status: 'passed' })),
    );
  });

  it.each(failingStanding)(
    'fails only $id, naming what differed, when only that invariant is broken',
    ({ id, observation, detail }) => {
      const results = standingAuthorizationInvariants(observation);
      expect(results.map((result) => result.id)).toEqual(standingInvariantIds);
      expect(
        results.filter((result) => result.status === 'failed').map((result) => result.id),
      ).toEqual([id]);
      expect(results.find((result) => result.id === id)?.detail).toContain(detail);
    },
  );
});

describe('standing authorization scenario declaration', () => {
  it('declares a verification-entry scenario on the base venue that passes the runner declaration rules and runs right after exchange-lifecycle', () => {
    expect(scenarioDeclarationFailures([standingAuthorizationScenario])).toEqual([]);
    expect(scenarioDeclarationFailures(productionScenarios)).toEqual([]);
    const names = productionScenarios.map((scenario) => scenario.name);
    expect(names.indexOf('standing-authorization')).toBe(names.indexOf('exchange-lifecycle') + 1);
    const { daemon } = standingAuthorizationScenario;
    expect(daemon.kind).toBe('verification-entry');
    if (daemon.kind !== 'verification-entry') return;
    expect(VerificationVenueConfigurationSchema.safeParse(daemon.venueConfiguration).success).toBe(
      true,
    );
  });
});

const emergencyPrincipal = 'agent-principal';
const selfScopeKey = 'self:agent:agent-principal';
const stopBlocker = {
  code: 'EMERGENCY_STOP',
  message: 'emergency stop at self:agent:agent-principal is active',
};
const emergencyP1 = `act_${'7'.repeat(32)}`;
const emergencyP2 = `act_${'8'.repeat(32)}`;
const emergencyP3 = `act_${'9'.repeat(32)}`;

const detailedAction = (
  id: string,
  state: ActionDetail['state'],
  overrides: Partial<ActionDetail> = {},
): ActionDetail => ({
  id,
  state,
  financialResult: null,
  objectiveMet: null,
  attempts: [],
  coverage: { kind: 'human_approval', standingAuthorizationId: null },
  version: 1,
  planDigest: 'd'.repeat(64),
  terminalCause: null,
  blocker: null,
  ...overrides,
});

const cancelledByStop = detailedAction(emergencyP1, 'cancelled', {
  version: 2,
  terminalCause: 'emergency_stop',
});
const deniedByStop = detailedAction(emergencyP2, 'denied', {
  coverage: { kind: 'pending_selection', standingAuthorizationId: null },
  terminalCause: 'emergency_stop',
  blocker: stopBlocker,
});
const quotes = [
  { kind: 'quote' as const, correlationId: null },
  { kind: 'quote' as const, correlationId: null },
  { kind: 'quote' as const, correlationId: null },
];

const forbiddenWithNextStep = (capability: string, scope: string) => ({
  status: 2,
  kind: 'forbidden',
  stderr: `You hold no emergency ${capability} authority that covers scope ${scope}, so Stendar refused the ${capability}. Nobody holds emergency authority by default, the first human included. Get it, then run the ${capability} again:\n  stendar emergency authority --capability ${capability} --scope ${scope}\n`,
});

const passingEmergency: EmergencyStopObservation = {
  initialAuditVerified: true,
  principalId: emergencyPrincipal,
  freshOwner: {
    stop: forbiddenWithNextStep('stop', 'global'),
    resume: forbiddenWithNextStep('resume', selfScopeKey),
  },
  p1: {
    proposed: detailedAction(emergencyP1, 'awaiting_approval'),
    afterStop: cancelledByStop,
    afterResume: cancelledByStop,
  },
  stop: {
    kind: 'stopped',
    scopeKey: selfScopeKey,
    cancelledActionIds: [emergencyP1],
    coversUnlistedActions: false,
  },
  p2: { proposed: { kind: 'accepted', action: deniedByStop }, read: deniedByStop },
  agentResumeRejection: { kind: 'rejected', code: 'OPERATION_UNKNOWN' },
  human: {
    authority: { kind: 'emergency-authority-granted', capability: 'resume' },
    resumeKind: 'resumed',
    list: { kind: 'emergency', restrictionScopeKeys: [] },
  },
  p3: {
    proposed: { kind: 'accepted', action: detailedAction(emergencyP3, 'awaiting_approval') },
    listedActionIds: [emergencyP3],
  },
  revocation: { revokeKind: 'revoked', resumeAfterKind: 'forbidden' },
  globalStop: {
    authority: { kind: 'emergency-authority-granted', capability: 'stop' },
    stop: { kind: 'stopped', scopeKey: 'global' },
    list: { kind: 'emergency', restrictionScopeKeys: ['global'] },
  },
  venueRequests: quotes,
  eventTypes: [
    'identity.human.enrolled',
    'action.proposal.accepted',
    'authority.emergency.stopped',
    'action.execution.ended',
    'action.proposal.accepted',
    'authority.emergency.grant',
    'authority.emergency.resume',
    'action.proposal.accepted',
    'authority.emergency.grant.revoke',
  ],
  finalAuditVerified: true,
};

const emergencyInvariantIds = [
  'emergency-audit-initial-chain',
  'emergency-fresh-owner-refusal-names-next-step',
  'emergency-self-stop-cancels-pending',
  'emergency-new-proposal-denied',
  'emergency-agent-cannot-resume',
  'emergency-human-resumes',
  'emergency-resume-revives-nothing',
  'emergency-revoked-authority-cannot-resume',
  'emergency-authorized-owner-stops-globally',
  'emergency-audit-final-chain',
];

const failingEmergency: readonly {
  readonly id: string;
  readonly observation: EmergencyStopObservation;
  readonly detail: string;
}[] = [
  {
    id: 'emergency-audit-initial-chain',
    observation: { ...passingEmergency, initialAuditVerified: false },
    detail: 'initial audit chain',
  },
  {
    id: 'emergency-fresh-owner-refusal-names-next-step',
    observation: {
      ...passingEmergency,
      freshOwner: {
        ...passingEmergency.freshOwner,
        stop: { ...passingEmergency.freshOwner.stop, stderr: '' },
      },
    },
    detail: 'stendar emergency authority --capability stop --scope global',
  },
  {
    id: 'emergency-fresh-owner-refusal-names-next-step',
    observation: {
      ...passingEmergency,
      freshOwner: {
        ...passingEmergency.freshOwner,
        resume: forbiddenWithNextStep('stop', selfScopeKey),
      },
    },
    detail: `stendar emergency authority --capability resume --scope ${selfScopeKey}`,
  },
  {
    id: 'emergency-fresh-owner-refusal-names-next-step',
    observation: {
      ...passingEmergency,
      freshOwner: {
        ...passingEmergency.freshOwner,
        stop: { ...passingEmergency.freshOwner.stop, status: 0, kind: 'stopped' },
      },
    },
    detail: 'printed stopped with exit 0',
  },
  {
    id: 'emergency-self-stop-cancels-pending',
    observation: {
      ...passingEmergency,
      stop: { ...passingEmergency.stop, cancelledActionIds: [emergencyP1, emergencyP3] },
    },
    detail: emergencyP3,
  },
  {
    id: 'emergency-self-stop-cancels-pending',
    observation: {
      ...passingEmergency,
      stop: { ...passingEmergency.stop, coversUnlistedActions: true },
    },
    detail: 'coversUnlistedActions true',
  },
  {
    id: 'emergency-self-stop-cancels-pending',
    observation: { ...passingEmergency, stop: { ...passingEmergency.stop, scopeKey: 'global' } },
    detail: 'global',
  },
  {
    id: 'emergency-self-stop-cancels-pending',
    observation: {
      ...passingEmergency,
      p1: {
        ...passingEmergency.p1,
        afterStop: { ...cancelledByStop, terminalCause: 'cancellation_requested' },
      },
    },
    detail: 'cancellation_requested',
  },
  {
    id: 'emergency-new-proposal-denied',
    observation: {
      ...passingEmergency,
      p2: {
        ...passingEmergency.p2,
        proposed: { kind: 'accepted', action: detailedAction(emergencyP2, 'awaiting_approval') },
      },
    },
    detail: 'awaiting_approval',
  },
  {
    id: 'emergency-new-proposal-denied',
    observation: {
      ...passingEmergency,
      p2: { proposed: { kind: 'rejected', reason: 'idempotency-mismatch' }, read: null },
    },
    detail: 'P2 proposal was rejected with reason idempotency-mismatch',
  },
  {
    id: 'emergency-new-proposal-denied',
    observation: {
      ...passingEmergency,
      p2: {
        ...passingEmergency.p2,
        read: {
          ...deniedByStop,
          blocker: { code: 'EMERGENCY_STOP', message: 'emergency stop at global is active' },
        },
      },
    },
    detail: 'emergency stop at global is active',
  },
  {
    id: 'emergency-agent-cannot-resume',
    observation: { ...passingEmergency, agentResumeRejection: { kind: 'not-rejected' } },
    detail: 'no rejection',
  },
  {
    id: 'emergency-agent-cannot-resume',
    observation: { ...passingEmergency, agentResumeRejection: { kind: 'unparsed' } },
    detail: 'output that is not an invocation result',
  },
  {
    id: 'emergency-human-resumes',
    observation: {
      ...passingEmergency,
      human: {
        ...passingEmergency.human,
        list: { kind: 'emergency', restrictionScopeKeys: [selfScopeKey] },
      },
    },
    detail: selfScopeKey,
  },
  {
    id: 'emergency-human-resumes',
    observation: {
      ...passingEmergency,
      human: {
        ...passingEmergency.human,
        authority: { kind: 'emergency-authority-pending', capability: null },
      },
    },
    detail: 'emergency-authority-pending',
  },
  {
    id: 'emergency-human-resumes',
    observation: {
      ...passingEmergency,
      eventTypes: [...passingEmergency.eventTypes, 'authority.emergency.stopped'],
    },
    detail: 'authority.emergency.stopped 2 times',
  },
  {
    id: 'emergency-resume-revives-nothing',
    observation: {
      ...passingEmergency,
      p1: { ...passingEmergency.p1, afterResume: detailedAction(emergencyP1, 'scheduled') },
    },
    detail: 'scheduled',
  },
  {
    id: 'emergency-resume-revives-nothing',
    observation: {
      ...passingEmergency,
      venueRequests: [...quotes, { kind: 'submit', correlationId: emergencyP3 }],
    },
    detail: 'submit',
  },
  {
    id: 'emergency-resume-revives-nothing',
    observation: { ...passingEmergency, p3: { ...passingEmergency.p3, listedActionIds: [] } },
    detail: 'proposals list',
  },
  {
    id: 'emergency-resume-revives-nothing',
    observation: {
      ...passingEmergency,
      p3: {
        proposed: { kind: 'rejected', reason: 'idempotency-mismatch' },
        listedActionIds: [],
      },
    },
    detail: 'P3 proposal was rejected with reason idempotency-mismatch',
  },
  {
    id: 'emergency-revoked-authority-cannot-resume',
    observation: {
      ...passingEmergency,
      revocation: { ...passingEmergency.revocation, revokeKind: 'none_active' },
    },
    detail: 'revoke-authority printed none_active',
  },
  {
    id: 'emergency-revoked-authority-cannot-resume',
    observation: {
      ...passingEmergency,
      revocation: { ...passingEmergency.revocation, resumeAfterKind: 'not_stopped' },
    },
    detail: 'resume after the revocation printed not_stopped',
  },
  {
    id: 'emergency-revoked-authority-cannot-resume',
    observation: {
      ...passingEmergency,
      eventTypes: passingEmergency.eventTypes.filter(
        (eventType) => eventType !== 'authority.emergency.grant.revoke',
      ),
    },
    detail: 'authority.emergency.grant.revoke 0 times',
  },
  {
    id: 'emergency-authorized-owner-stops-globally',
    observation: {
      ...passingEmergency,
      globalStop: {
        ...passingEmergency.globalStop,
        authority: { kind: 'emergency-authority-pending', capability: null },
      },
    },
    detail: 'emergency-authority-pending',
  },
  {
    id: 'emergency-authorized-owner-stops-globally',
    observation: {
      ...passingEmergency,
      globalStop: { ...passingEmergency.globalStop, stop: { kind: 'forbidden', scopeKey: null } },
    },
    detail: 'printed forbidden at no scope',
  },
  {
    id: 'emergency-authorized-owner-stops-globally',
    observation: {
      ...passingEmergency,
      globalStop: {
        ...passingEmergency.globalStop,
        list: { kind: 'emergency', restrictionScopeKeys: [] },
      },
    },
    detail: 'expected global among them',
  },
  {
    id: 'emergency-audit-final-chain',
    observation: { ...passingEmergency, finalAuditVerified: false },
    detail: 'final audit chain',
  },
];

describe('emergency stop invariants', () => {
  it('passes all ten invariants, in declaration order, for a fresh owner whose refused stop and resume name the authority command, a self-stop that cancels P1, denies P2, refuses the agent resume, resumes only future proposals, refuses a resume after the grant is revoked, and an owner who then stops globally', () => {
    expect(emergencyStopInvariants(passingEmergency)).toEqual(
      emergencyInvariantIds.map((id) => ({ id, status: 'passed' })),
    );
  });

  it.each(failingEmergency)(
    'fails only $id, naming $detail, when only that invariant is broken',
    ({ id, observation, detail }) => {
      const results = emergencyStopInvariants(observation);
      expect(results.map((result) => result.id)).toEqual(emergencyInvariantIds);
      expect(
        results.filter((result) => result.status === 'failed').map((result) => result.id),
      ).toEqual([id]);
      expect(results.find((result) => result.id === id)?.detail).toContain(detail);
    },
  );
});

const decisionP1 = `act_${'a'.repeat(32)}`;
const decisionP2 = `act_${'b'.repeat(32)}`;
const filledFourOnce = {
  financialResult: { filledQuantity: '4', unfilledQuantity: '0', incurredFees: '0.01' },
  objectiveMet: true,
  attempts: [{ kind: 'submission' }],
};
const approvedP1 = detailedAction(decisionP1, 'succeeded', { version: 5, ...filledFourOnce });
const rejectedP2 = detailedAction(decisionP2, 'denied', { version: 2, terminalCause: 'rejected' });
const decisionP3 = `act_${'e'.repeat(32)}`;
const decisionP4 = `act_${'f'.repeat(32)}`;
const reviewedP3 = detailedAction(decisionP3, 'succeeded', { version: 5, ...filledFourOnce });
const reviewedP4 = detailedAction(decisionP4, 'denied', { version: 2, terminalCause: 'rejected' });

const passingDecided = [
  { actionId: decisionP3, outcome: 'approved_once' },
  { actionId: decisionP4, outcome: 'rejected' },
];

const passingDecision: ProposalDecisionObservation = {
  initialAuditVerified: true,
  p1: {
    proposed: detailedAction(decisionP1, 'awaiting_approval'),
    proposedVersion: 1,
    listedActionIds: [decisionP1],
    final: approvedP1,
  },
  agentRejections: {
    beginBefore: { kind: 'rejected', code: 'OPERATION_UNKNOWN' },
    decideBefore: { kind: 'rejected', code: 'OPERATION_UNKNOWN' },
    decideAfter: { kind: 'rejected', code: 'OPERATION_UNKNOWN' },
  },
  wait: { kind: 'record-changed', version: 2 },
  approveKind: 'decided',
  p2: { rejectKind: 'decided', read: rejectedP2 },
  review: {
    kind: 'reviewed',
    decided: passingDecided,
    p3: { id: decisionP3, final: reviewedP3 },
    p4: { id: decisionP4, read: reviewedP4 },
  },
  venueRequests: [
    ...quotes,
    { kind: 'submit', correlationId: decisionP1 },
    { kind: 'submit', correlationId: decisionP3 },
  ],
  eventTypes: [
    'identity.human.enrolled',
    'action.proposal.accepted',
    'authority.proposal-decision.decided',
    'action.outcome.recorded',
    'action.proposal.accepted',
    'authority.proposal-decision.decided',
    'action.proposal.accepted',
    'action.proposal.accepted',
    'authority.proposal-decision.decided',
    'action.outcome.recorded',
    'authority.proposal-decision.decided',
  ],
  finalAuditVerified: true,
};

const decisionInvariantIds = [
  'proposal-audit-initial-chain',
  'proposal-waits-for-human',
  'proposal-agent-cannot-decide',
  'proposal-wait-observes-decision',
  'proposal-human-approves',
  'proposal-human-rejects',
  'proposal-human-reviews',
  'proposal-venue-submits',
  'proposal-audit-final-chain',
];

const failingDecision: readonly {
  readonly id: string;
  readonly observation: ProposalDecisionObservation;
  readonly detail: string;
}[] = [
  {
    id: 'proposal-audit-initial-chain',
    observation: { ...passingDecision, initialAuditVerified: false },
    detail: 'initial audit chain',
  },
  {
    id: 'proposal-waits-for-human',
    observation: { ...passingDecision, p1: { ...passingDecision.p1, listedActionIds: [] } },
    detail: 'proposals list',
  },
  {
    id: 'proposal-waits-for-human',
    observation: {
      ...passingDecision,
      p1: {
        ...passingDecision.p1,
        proposed: detailedAction(decisionP1, 'awaiting_approval', {
          coverage: { kind: 'pending_selection', standingAuthorizationId: null },
        }),
      },
    },
    detail: 'pending_selection',
  },
  {
    id: 'proposal-agent-cannot-decide',
    observation: {
      ...passingDecision,
      agentRejections: {
        ...passingDecision.agentRejections,
        decideAfter: { kind: 'not-rejected' },
      },
    },
    detail: 'decide after the human decision returned no rejection',
  },
  {
    id: 'proposal-agent-cannot-decide',
    observation: {
      ...passingDecision,
      agentRejections: {
        ...passingDecision.agentRejections,
        beginBefore: { kind: 'rejected', code: 'AUTHENTICATION_REJECTED' },
      },
    },
    detail: 'AUTHENTICATION_REJECTED',
  },
  {
    id: 'proposal-wait-observes-decision',
    observation: { ...passingDecision, wait: { kind: 'record-unchanged', version: 1 } },
    detail: 'record-unchanged',
  },
  {
    id: 'proposal-wait-observes-decision',
    observation: { ...passingDecision, wait: { kind: 'record-changed', version: 1 } },
    detail: 'version 1',
  },
  {
    id: 'proposal-human-approves',
    observation: {
      ...passingDecision,
      p1: {
        ...passingDecision.p1,
        final: { ...approvedP1, attempts: [{ kind: 'submission' }, { kind: 'submission' }] },
      },
    },
    detail: 'submission,submission',
  },
  {
    id: 'proposal-human-approves',
    observation: { ...passingDecision, approveKind: 'action_stale' },
    detail: 'action_stale',
  },
  {
    id: 'proposal-venue-submits',
    observation: {
      ...passingDecision,
      venueRequests: [
        ...passingDecision.venueRequests,
        { kind: 'submit', correlationId: decisionP2 },
      ],
    },
    detail: decisionP2,
  },
  {
    id: 'proposal-human-rejects',
    observation: {
      ...passingDecision,
      p2: { ...passingDecision.p2, read: { ...rejectedP2, terminalCause: 'policy_denied' } },
    },
    detail: 'policy_denied',
  },
  {
    id: 'proposal-human-rejects',
    observation: {
      ...passingDecision,
      p2: {
        rejectKind: 'not run because the P2 proposal was rejected with reason idempotency-mismatch',
        read: null,
      },
    },
    detail: 'P2 was not read',
  },
  {
    id: 'proposal-human-reviews',
    observation: {
      ...passingDecision,
      eventTypes: passingDecision.eventTypes.slice(0, -1),
    },
    detail: 'authority.proposal-decision.decided 3 times',
  },
  {
    id: 'proposal-human-reviews',
    observation: {
      ...passingDecision,
      review: {
        ...passingDecision.review,
        decided: passingDecided.slice(0, 1),
      },
    },
    detail: 'proposals review decided',
  },
  {
    id: 'proposal-human-reviews',
    observation: {
      ...passingDecision,
      review: {
        ...passingDecision.review,
        p4: { id: decisionP4, read: { ...reviewedP4, terminalCause: 'policy_denied' } },
      },
    },
    detail: 'P4 read denied with cause policy_denied',
  },
  {
    id: 'proposal-venue-submits',
    observation: {
      ...passingDecision,
      venueRequests: passingDecision.venueRequests.slice(0, -1),
    },
    detail: 'expected exactly one each for P1 and P3',
  },
  {
    id: 'proposal-venue-submits',
    observation: {
      ...passingDecision,
      venueRequests: [
        ...passingDecision.venueRequests,
        { kind: 'submit', correlationId: decisionP4 },
      ],
    },
    detail: decisionP4,
  },
  {
    id: 'proposal-venue-submits',
    observation: {
      ...passingDecision,
      venueRequests: [
        ...quotes,
        { kind: 'submit', correlationId: decisionP1 },
        { kind: 'submit', correlationId: decisionP1 },
        { kind: 'submit', correlationId: decisionP3 },
      ],
    },
    detail: 'expected exactly one each for P1 and P3',
  },
  {
    id: 'proposal-human-reviews',
    observation: {
      ...passingDecision,
      review: {
        ...passingDecision.review,
        decided: [...passingDecided].reverse(),
      },
    },
    detail: 'proposals review decided',
  },
  {
    id: 'proposal-human-reviews',
    observation: { ...passingDecision, review: { ...passingDecision.review, kind: 'exit 2' } },
    detail: 'printed exit 2',
  },
  {
    id: 'proposal-audit-final-chain',
    observation: { ...passingDecision, finalAuditVerified: false },
    detail: 'final audit chain',
  },
];

describe('proposal decision invariants', () => {
  it('passes all nine invariants, in declaration order, for a proposal the agent cannot decide, the human approves, a second the human rejects, and two more the human decides in one review', () => {
    expect(proposalDecisionInvariants(passingDecision)).toEqual(
      decisionInvariantIds.map((id) => ({ id, status: 'passed' })),
    );
  });

  it.each(failingDecision)(
    'fails only $id, naming $detail, when only that invariant is broken',
    ({ id, observation, detail }) => {
      const results = proposalDecisionInvariants(observation);
      expect(results.map((result) => result.id)).toEqual(decisionInvariantIds);
      expect(
        results.filter((result) => result.status === 'failed').map((result) => result.id),
      ).toEqual([id]);
      expect(results.find((result) => result.id === id)?.detail).toContain(detail);
    },
  );
});

describe('emergency stop and proposal decision scenario declarations', () => {
  it('declares both as verification-entry scenarios on the base venue that pass the runner declaration rules and run, in that order, right after standing-authorization and before the MCP, approval card, connection, Coinbase market order, and Coinbase exchange scenarios', () => {
    expect(scenarioDeclarationFailures([emergencyStopScenario, proposalDecisionScenario])).toEqual(
      [],
    );
    expect(scenarioDeclarationFailures(productionScenarios)).toEqual([]);
    const names = productionScenarios.map((scenario) => scenario.name);
    expect(names.slice(names.indexOf('standing-authorization'))).toEqual([
      'standing-authorization',
      'emergency-stop',
      'proposal-decision',
      'mcp-stdio-slice',
      'approval-card',
      'connection-enrollment-observation',
      'coinbase-market-order',
      'coinbase-exchange-lifecycle',
    ]);
    for (const { daemon } of [emergencyStopScenario, proposalDecisionScenario]) {
      expect(daemon.kind).toBe('verification-entry');
      if (daemon.kind !== 'verification-entry') return;
      expect(
        VerificationVenueConfigurationSchema.safeParse(daemon.venueConfiguration).success,
      ).toBe(true);
    }
  });

  it('declares the invariant IDs that each invariant function reports, in the same order', () => {
    expect(emergencyStopScenario.invariantIds).toEqual(
      emergencyStopInvariants(passingEmergency).map((result) => result.id),
    );
    expect(proposalDecisionScenario.invariantIds).toEqual(
      proposalDecisionInvariants(passingDecision).map((result) => result.id),
    );
  });
});

const mcpPrincipalId = 'prn_verifier_mcp_agent';
const unkeyedInput = { type: 'object', properties: { kind: { type: 'string' } } };
const keyedInput = {
  type: 'object',
  properties: { idempotencyKey: { type: 'string' }, scope: { type: 'object' } },
};
const keyedVariantsInput = {
  type: 'object',
  oneOf: [
    {
      type: 'object',
      properties: { kind: { const: 'new_connection' }, idempotencyKey: { type: 'string' } },
    },
    {
      type: 'object',
      properties: { kind: { const: 'credential_replacement' }, idempotencyKey: { type: 'string' } },
    },
  ],
};
const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const capabilitiesTool = {
  name: 'stendar_capabilities',
  description: 'Report what this agent can do through Stendar.',
  inputSchema: { type: 'object', properties: {} },
  annotations: readOnlyAnnotations,
  ui: null,
};
const queryTool = {
  name: 'stendar_query',
  description: 'Read any Stendar state this agent can see.',
  inputSchema: unkeyedInput,
  annotations: readOnlyAnnotations,
  ui: null,
};
const planTool = {
  name: 'stendar_exchange_plan',
  description: 'Plan an exchange order on an execution binding.',
  inputSchema: unkeyedInput,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  ui: null,
};
const proposeTool = {
  name: 'stendar_plan_propose',
  description: 'Propose one stored plan as an action.',
  inputSchema: keyedInput,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  ui: { resourceUri: 'ui://stendar/approval-card' },
};
const controlRequestTool = {
  name: 'stendar_control_request_create',
  description: 'Ask a human for a control change.',
  inputSchema: keyedInput,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  ui: null,
};
const connectionRequestTool = {
  name: 'stendar_connection_request_create',
  description: 'Ask a human to connect a provider account.',
  inputSchema: keyedVariantsInput,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  ui: null,
};
const destructiveClosedWorldAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};
const cancelTool = {
  name: 'stendar_action_cancel',
  description: 'Request cancellation of one action.',
  inputSchema: keyedInput,
  annotations: destructiveClosedWorldAnnotations,
  ui: null,
};
const stopTool = {
  name: 'stendar_emergency_stop',
  description: 'Stop new and unstarted financial work at an emergency scope.',
  inputSchema: keyedInput,
  annotations: destructiveClosedWorldAnnotations,
  ui: null,
};
const offerAcceptTool = {
  name: 'stendar_owner_association_accept',
  description: "Accept the owner's pending offer of an unrestricted owner association.",
  inputSchema: unkeyedInput,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  ui: null,
};
const cardAnswerTool = {
  name: 'stendar_approval_card_answer',
  description: "Stendar's approval card app calls this tool when the human answers the card.",
  inputSchema: unkeyedInput,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  ui: { resourceUri: 'ui://stendar/approval-card', visibility: ['app'] },
};
const listedTools = [
  capabilitiesTool,
  queryTool,
  planTool,
  proposeTool,
  controlRequestTool,
  connectionRequestTool,
  cancelTool,
  stopTool,
  offerAcceptTool,
  cardAnswerTool,
];
const agentPrincipal = { principalId: mcpPrincipalId, principalKind: 'agent' };
const mcpActionId = 'act_0123456789abcdef0123456789abcdef';
const mcpAction = { id: mcpActionId, version: 2 };
const capabilitiesEnvelope = ({
  principal = agentPrincipal,
  major = 1,
  availability = 'available',
  connectionAvailability = 'limited',
}: {
  readonly principal?: { readonly principalId: string; readonly principalKind: string };
  readonly major?: number;
  readonly availability?: string;
  readonly connectionAvailability?: string;
} = {}) => ({
  tool: 'stendar_capabilities',
  operation: 'capabilities',
  outcome: 'succeeded',
  result: {
    protocol: { major, catalogRevision: 'catalog-1', maximumWaitMs: 1_000 },
    principal: { kind: 'safe-principal-summary', ...principal },
    tools: [
      { tool: 'stendar_capabilities', operation: 'capabilities', availability },
      { tool: 'stendar_query', operation: 'query', availability },
      { tool: 'stendar_exchange_plan', operation: 'exchange.plan', availability },
      { tool: 'stendar_plan_propose', operation: 'action.propose', availability },
      {
        tool: 'stendar_control_request_create',
        operation: 'authority.control-change.create',
        availability,
      },
      {
        tool: 'stendar_connection_request_create',
        operation: 'connections.enrollment-request.create',
        availability: connectionAvailability,
      },
      { tool: 'stendar_action_cancel', operation: 'action.cancel', availability },
      { tool: 'stendar_emergency_stop', operation: 'authority.emergency.stop', availability },
      {
        tool: 'stendar_owner_association_accept',
        operation: 'identity.owner.association.offer.accept',
        availability,
      },
    ],
    families: [{ family: 'identity', status: 'active' }],
  },
  next: null,
});
const queryCall = (
  kind: string,
  input: Record<string, unknown>,
  structuredContent: unknown,
  isError = false,
): McpToolCallEvidence => ({
  name: 'stendar_query',
  arguments: { kind, ...input },
  isError,
  structuredContent,
  text: '{"outcome":"succeeded"}',
  textBytes: 23,
});
const succeededQuery = (
  operation: string,
  result: unknown,
  observed: { readonly wait: unknown; readonly continuation: unknown } = {
    wait: null,
    continuation: null,
  },
) => ({ tool: 'stendar_query', operation, outcome: 'succeeded', result, ...observed, next: null });
const requestedWait = {
  recordType: 'action',
  recordId: mcpActionId,
  lastObservedVersion: 2,
  durationMs: 5_000,
};
const waitObserved = ({
  version = 2,
  maximumWaitMs = 1_000,
  lastObservedVersion = version,
}: {
  readonly version?: number;
  readonly maximumWaitMs?: number;
  readonly lastObservedVersion?: number;
} = {}) => ({
  wait: { kind: 'record-unchanged', recordType: 'action', recordId: mcpActionId, version },
  continuation: {
    notBefore: '2026-10-24T12:00:01.000Z',
    suggestedWaitMs: maximumWaitMs,
    maximumWaitMs,
    wait: {
      recordType: 'action',
      recordId: mcpActionId,
      lastObservedVersion,
      durationMs: maximumWaitMs,
    },
  },
});
const visibleAction = { kind: 'visible', action: { id: mcpActionId, state: 'awaiting_approval' } };
const kindIssue = (path: readonly string[]) => ({
  revision: 'field-issue.v1',
  kind: 'field-issue',
  path,
  code: 'OPERATION_UNKNOWN',
  message: 'query kind is not available',
});
const unknownKind = (path: readonly string[] = ['kind'], code = 'OPERATION_UNKNOWN') => ({
  tool: 'stendar_query',
  operation: 'identity.credentials.list',
  outcome: 'rejected',
  error: { code, retryable: false, fieldIssues: [kindIssue(path)] },
  next: null,
});
const selfCall = (principal = agentPrincipal) =>
  queryCall(
    'identity.self.read',
    {},
    succeededQuery('identity.self.read', {
      kind: 'self',
      principal: { kind: 'safe-principal-summary', ...principal },
    }),
  );
const listCall = (actionIds: readonly string[] = [mcpActionId]) =>
  queryCall(
    'action.list',
    {},
    succeededQuery('action.list', {
      kind: 'listed',
      actions: actionIds.map((id) => ({ id, state: 'awaiting_approval' })),
      nextCursor: null,
    }),
  );
const readWaitCall = (observed = waitObserved(), isError = false) =>
  queryCall(
    'action.read',
    { arguments: { actionId: mcpActionId }, wait: requestedWait },
    succeededQuery('action.read', visibleAction, observed),
    isError,
  );
const humanOnlyCall = (structuredContent: unknown = unknownKind()) =>
  queryCall('identity.credentials.list', {}, structuredContent, true);
const passingCalls = [selfCall(), listCall(), readWaitCall(), humanOnlyCall()];

const mcpSession = (
  protocol: McpStdioEvidence['protocolVersion'],
  cacheHints: McpStdioEvidence['cacheHints'],
): McpStdioEvidence => ({
  protocolVersion: protocol,
  serverVersion: { name: 'stendar', version: '0.1.0' },
  instructions: 'Plan before proposing.',
  tools: listedTools,
  cacheHints,
  capabilities: {
    isError: false,
    structuredContent: capabilitiesEnvelope(),
    text: '{"outcome":"succeeded"}',
    textBytes: 23,
  },
  calls: passingCalls,
  elicitations: [],
  appCards: [],
});
const currentSession = mcpSession('2026-07-28', { ttlMs: 3_600_000, cacheScope: 'private' });
const legacySession = mcpSession('2025-06-18', { ttlMs: null, cacheScope: null });

const proposedActionId = 'act_fedcba9876543210fedcba9876543210';
const proposedPlanId = 'pln_0123456789abcdef0123456789abcdef';
const proposedPlanDigest = 'e'.repeat(64);
const decideCommand = `stendar proposals decide ${proposedActionId}`;
const decideGuidance = `A human decides with \`${decideCommand}\`, or in a messaging channel if one offers this decision.`;
const toolCall = (
  name: string,
  input: Record<string, unknown>,
  structuredContent: unknown,
  isError = false,
): McpToolCallEvidence => ({
  name,
  arguments: input,
  isError,
  structuredContent,
  text: '{"outcome":"succeeded"}',
  textBytes: 23,
});
const planCall = (
  result: unknown = { kind: 'planned', planId: proposedPlanId, planDigest: proposedPlanDigest },
  isError = false,
) =>
  toolCall(
    'stendar_exchange_plan',
    { quantity: '4' },
    {
      tool: 'stendar_exchange_plan',
      operation: 'exchange.plan',
      outcome: 'succeeded',
      result,
      next: null,
    },
    isError,
  );
const proposalCall = ({
  replayed = false,
  id = proposedActionId,
  state = 'awaiting_approval',
  next = { kind: 'human-step', command: decideCommand, guidance: decideGuidance },
}: {
  readonly replayed?: boolean;
  readonly id?: string;
  readonly state?: string;
  readonly next?: unknown;
} = {}) =>
  toolCall(
    'stendar_plan_propose',
    { idempotencyKey: 'mcp-propose-key', planId: proposedPlanId, planDigest: proposedPlanDigest },
    {
      tool: 'stendar_plan_propose',
      operation: 'action.propose',
      outcome: 'succeeded',
      result: {
        kind: 'accepted',
        record: { recordType: 'action', recordId: id },
        version: { value: 1 },
        action: { id, version: 1, state },
        replayed,
      },
      next,
    },
  );
const followCall = ({
  kind = 'record-changed',
  version = 4,
  state = 'succeeded',
}: {
  readonly kind?: string;
  readonly version?: number;
  readonly state?: string;
} = {}) =>
  toolCall(
    'stendar_query',
    {
      kind: 'action.read',
      arguments: { actionId: proposedActionId },
      wait: {
        recordType: 'action',
        recordId: proposedActionId,
        lastObservedVersion: 1,
        durationMs: 1_000,
      },
    },
    succeededQuery(
      'action.read',
      { kind: 'visible', action: { id: proposedActionId, state } },
      {
        wait: { kind, recordType: 'action', recordId: proposedActionId, version },
        continuation: null,
      },
    ),
  );
const passingExchange: McpStdioSliceObservation['exchange'] = {
  plan: planCall(),
  proposals: [proposalCall(), proposalCall({ replayed: true })],
  decision: { kind: 'ran', printed: 'decided', actionId: proposedActionId },
  follow: followCall(),
  venueRequests: [{ kind: 'submit', correlationId: proposedActionId }],
};

const standingRequestId = 'ccr_0123456789abcdef0123456789abcdef';
const standingGrantId = 'sta_0123456789abcdef0123456789abcdef';
const insideActionId = 'act_11111111111111111111111111111111';
const aboveActionId = 'act_22222222222222222222222222222222';
const requestDecideStep = (requestId: string) => ({
  kind: 'human-step',
  command: `stendar requests decide ${requestId}`,
  guidance: `A human decides with \`stendar requests decide ${requestId}\`.`,
});
const proposalDecideStep = (actionId: string) => ({
  kind: 'human-step',
  command: `stendar proposals decide ${actionId}`,
  guidance: `A human decides with \`stendar proposals decide ${actionId}\`, or in a messaging channel if one offers this decision.`,
});
const controlRequestCall = ({
  id = standingRequestId,
  state = 'pending',
  next = requestDecideStep(id),
}: {
  readonly id?: string;
  readonly state?: string;
  readonly next?: unknown;
} = {}) =>
  toolCall(
    'stendar_control_request_create',
    { idempotencyKey: 'mcp-control-key', proposal: { kind: 'create_standing_authorization' } },
    {
      tool: 'stendar_control_request_create',
      operation: 'authority.control-change.create',
      outcome: 'succeeded',
      result: { kind: 'accepted', request: { id, state, recordVersion: 1 } },
      next,
    },
  );
const controlRequestListCall = (
  requests: readonly unknown[] = [{ id: standingRequestId, state: 'pending', recordVersion: 1 }],
) =>
  toolCall(
    'stendar_query',
    { kind: 'authority.control-change.list' },
    succeededQuery('authority.control-change.list', { kind: 'listed', requests, nextCursor: null }),
  );
const grantsCall = (grants: readonly unknown[] = [{ id: standingGrantId, status: 'active' }]) =>
  toolCall(
    'stendar_query',
    { kind: 'authority.standing-authorization.list' },
    succeededQuery('authority.standing-authorization.list', { kind: 'listed', grants }),
  );
const coveredProposalCall = ({
  id,
  state,
  coverage,
  next,
}: {
  readonly id: string;
  readonly state: string;
  readonly coverage: { readonly kind: string; readonly standingAuthorizationId: string | null };
  readonly next: unknown;
}) =>
  toolCall(
    'stendar_plan_propose',
    { idempotencyKey: `key-${id}`, planId: proposedPlanId, planDigest: proposedPlanDigest },
    {
      tool: 'stendar_plan_propose',
      operation: 'action.propose',
      outcome: 'succeeded',
      result: { kind: 'accepted', action: { id, version: 1, state, coverage }, replayed: false },
      next,
    },
  );
const mcpUnderGrant = { kind: 'standing_authorization', standingAuthorizationId: standingGrantId };
const mcpUnderHuman = { kind: 'human_approval', standingAuthorizationId: null };
const insideCall = (overrides: Partial<Parameters<typeof coveredProposalCall>[0]> = {}) =>
  coveredProposalCall({
    id: insideActionId,
    state: 'scheduled',
    coverage: mcpUnderGrant,
    next: null,
    ...overrides,
  });
const aboveCall = (overrides: Partial<Parameters<typeof coveredProposalCall>[0]> = {}) =>
  coveredProposalCall({
    id: aboveActionId,
    state: 'awaiting_approval',
    coverage: mcpUnderHuman,
    next: proposalDecideStep(aboveActionId),
    ...overrides,
  });
const passingMcpStanding: McpStdioSliceObservation['standing'] = {
  requests: [controlRequestCall(), controlRequestCall()],
  requestList: controlRequestListCall(),
  acceptance: {
    kind: 'ran',
    printed: 'decided',
    outcome: 'accepted',
    requestId: standingRequestId,
    termsShown: true,
  },
  grants: grantsCall(),
  inside: { proposal: insideCall(), finalState: 'succeeded' },
  above: aboveCall(),
};

const deniedActionId = 'act_33333333333333333333333333333333';
const routedActionId = 'act_44444444444444444444444444444444';
const mcpSelfScopeKey = `self:agent:${mcpPrincipalId}`;
const authorityCommand = `stendar emergency authority --capability resume --scope ${mcpSelfScopeKey}`;
const resumeCommand = `stendar emergency resume --scope ${mcpSelfScopeKey}`;
const resumeSteps = (commands: readonly string[] = [authorityCommand, resumeCommand]) => ({
  kind: 'human-steps',
  commands,
  guidance: `A human obtains resume authority with \`${authorityCommand}\` if needed, then runs \`${resumeCommand}\`.`,
});
const cancellationRequestId = 'acr_0123456789abcdef0123456789abcdef';
const cancelCall = ({
  id = aboveActionId,
  requestId = cancellationRequestId,
  replayed = false,
}: {
  readonly id?: string;
  readonly requestId?: string;
  readonly replayed?: boolean;
} = {}) =>
  toolCall(
    'stendar_action_cancel',
    { idempotencyKey: 'mcp-cancel-key', actionId: aboveActionId },
    {
      tool: 'stendar_action_cancel',
      operation: 'action.cancel',
      outcome: 'succeeded',
      result: {
        kind: 'stopped',
        request: { id: requestId, state: 'stopped_before_attempt' },
        action: { id, version: 2, state: 'cancelled', terminalCause: 'cancellation_requested' },
        replayed,
      },
      next: null,
    },
  );
const actionReadCall = (action: {
  readonly id: string;
  readonly state: string;
  readonly terminalCause: string | null;
}) =>
  queryCall(
    'action.read',
    { arguments: { actionId: action.id } },
    succeededQuery('action.read', { kind: 'visible', action }),
  );
const stopRestrictionId = 'emr_0123456789abcdef0123456789abcdef';
const stopCall = ({
  scopeKey = mcpSelfScopeKey,
  cancelledActionIds = [mcpActionId],
  next = resumeSteps(),
  restrictionId = stopRestrictionId,
  replayed = false,
  idempotencyKey = 'mcp-stop-key',
}: {
  readonly scopeKey?: string;
  readonly cancelledActionIds?: readonly string[] | null;
  readonly next?: unknown;
  readonly restrictionId?: string;
  readonly replayed?: boolean;
  readonly idempotencyKey?: string;
} = {}) =>
  toolCall(
    'stendar_emergency_stop',
    {
      idempotencyKey,
      scope: { kind: 'self', principalKind: 'agent', principalId: mcpPrincipalId },
    },
    {
      tool: 'stendar_emergency_stop',
      operation: 'authority.emergency.stop',
      outcome: 'succeeded',
      result: {
        kind: 'stopped',
        restrictionId,
        scopeKey,
        cancelledActionIds,
        coversUnlistedActions: cancelledActionIds === null ? null : false,
        replayed,
      },
      next,
    },
  );
const repeatedStopCall = (overrides: Parameters<typeof stopCall>[0] = {}) =>
  stopCall({ cancelledActionIds: null, replayed: true, ...overrides });
const stopAfterResumeCall = ({
  isError = true,
  outcome = 'refused',
  result = { kind: 'needs_new_stop', scopeKey: mcpSelfScopeKey },
}: {
  readonly isError?: boolean;
  readonly outcome?: string;
  readonly result?: unknown;
} = {}) => {
  const { name, arguments: input } = stopCall();
  return {
    ...toolCall(name, input, {
      tool: name,
      operation: 'authority.emergency.stop',
      outcome,
      result,
      next: null,
    }),
    isError,
  };
};
const listedActionsCall = (
  actions: readonly { readonly id: string; readonly state: string }[] = [
    { id: routedActionId, state: 'awaiting_approval' },
  ],
) => queryCall('action.list', {}, succeededQuery('action.list', { kind: 'actions', actions }));
const deniedProposalCall = ({
  state = 'denied',
  blocker = { code: 'EMERGENCY_STOP', message: `emergency stop at ${mcpSelfScopeKey} is active` },
}: {
  readonly state?: string;
  readonly blocker?: { readonly code: string; readonly message: string } | null;
} = {}) =>
  toolCall(
    'stendar_plan_propose',
    {
      idempotencyKey: `key-${deniedActionId}`,
      planId: proposedPlanId,
      planDigest: proposedPlanDigest,
    },
    {
      tool: 'stendar_plan_propose',
      operation: 'action.propose',
      outcome: 'succeeded',
      result: {
        kind: 'accepted',
        action: { id: deniedActionId, version: 1, state, terminalCause: 'emergency_stop', blocker },
        replayed: false,
      },
      next: null,
    },
  );
const passingMcpEmergency: McpStdioSliceObservation['emergency'] = {
  cancels: [cancelCall(), cancelCall({ replayed: true })],
  cancelledRead: actionReadCall({
    id: aboveActionId,
    state: 'cancelled',
    terminalCause: 'cancellation_requested',
  }),
  stops: [stopCall(), repeatedStopCall()],
  stoppedRead: actionReadCall({
    id: mcpActionId,
    state: 'cancelled',
    terminalCause: 'emergency_stop',
  }),
  denied: deniedProposalCall(),
  resume: {
    kind: 'ran',
    commands: [authorityCommand, resumeCommand],
    printed: ['emergency-authority-granted', 'resumed'],
  },
  routed: coveredProposalCall({
    id: routedActionId,
    state: 'awaiting_approval',
    coverage: mcpUnderHuman,
    next: proposalDecideStep(routedActionId),
  }),
  stopAfterResume: stopAfterResumeCall(),
  listedAfterStop: listedActionsCall(),
};

const mcpEnrollmentId = `cer_${'a'.repeat(32)}`;
const otherEnrollmentId = `cer_${'b'.repeat(32)}`;
const coinbaseGuide = 'https://docs.stendar.com/guides/coinbase/';
const fulfillCommand = `stendar connections fulfill ${mcpEnrollmentId}`;
const fulfillNext = {
  kind: 'human-step',
  command: fulfillCommand,
  guidance: `A human claims and fulfills it with \`${fulfillCommand}\` and enters the key only at that command's protected prompt, never in chat. The setup guide at ${coinbaseGuide} shows how to create the key.`,
};
const enrollmentDto = (requestId: string = mcpEnrollmentId) => ({
  requestId,
  kind: 'new_connection',
  connectorId: 'coinbase-advanced-trade',
  rail: 'verification_fixture',
  state: 'pending',
  version: 1,
});
const connectionRequestCall = ({
  replayed = false,
  requestId = mcpEnrollmentId,
  rail = 'verification_fixture',
  state = 'pending',
  setupGuideUrl = coinbaseGuide,
  next = fulfillNext,
}: {
  readonly replayed?: boolean;
  readonly requestId?: string;
  readonly rail?: string;
  readonly state?: string;
  readonly setupGuideUrl?: string | null;
  readonly next?: unknown;
} = {}) =>
  toolCall(
    'stendar_connection_request_create',
    {
      idempotencyKey: 'mcp-connection-key',
      kind: 'new_connection',
      connectorId: 'coinbase-advanced-trade',
      rail: 'verification_fixture',
    },
    {
      tool: 'stendar_connection_request_create',
      operation: 'connections.enrollment-request.create',
      outcome: 'succeeded',
      result: {
        kind: 'accepted',
        request: { ...enrollmentDto(requestId), rail, state },
        setupGuideUrl,
        replayed,
      },
      next,
    },
  );
const missingScopeCall = (code = 'MISSING_SCOPE') =>
  toolCall(
    'stendar_connection_request_create',
    { idempotencyKey: 'mcp-connection-unscoped-key' },
    {
      tool: 'stendar_connection_request_create',
      operation: 'connections.enrollment-request.create',
      outcome: 'rejected',
      error: { code, retryable: false, fieldIssues: [] },
      next: null,
    },
    true,
  );
const enrollmentReadCall = (result: unknown = { kind: 'visible', request: enrollmentDto() }) =>
  queryCall(
    'connections.enrollment-request.read',
    { arguments: { requestId: mcpEnrollmentId } },
    succeededQuery('connections.enrollment-request.read', result),
  );
const enrollmentListCall = (items: readonly unknown[] = [enrollmentDto()]) =>
  queryCall(
    'connections.enrollment-request.list',
    {},
    succeededQuery('connections.enrollment-request.list', {
      kind: 'listed',
      items,
      nextCursor: null,
    }),
  );
const otherEnrollmentReadCall = (result: unknown = { kind: 'unknown' }) =>
  queryCall(
    'connections.enrollment-request.read',
    { arguments: { requestId: otherEnrollmentId } },
    succeededQuery('connections.enrollment-request.read', result),
  );
const passingMcpConnection: McpStdioSliceObservation['connection'] = {
  unscoped: missingScopeCall(),
  requests: [connectionRequestCall(), connectionRequestCall({ replayed: true })],
  read: enrollmentReadCall(),
  list: enrollmentListCall(),
  otherRead: otherEnrollmentReadCall(),
  otherRequestId: otherEnrollmentId,
  humanPending: {
    kind: 'ran',
    printed: 'listed',
    requestIds: [mcpEnrollmentId, otherEnrollmentId],
  },
};

const passingMcp: McpStdioSliceObservation = {
  initialAuditVerified: true,
  principalId: mcpPrincipalId,
  action: mcpAction,
  sessions: { '2026-07-28': currentSession, '2025-06-18': legacySession },
  exchange: passingExchange,
  standing: passingMcpStanding,
  emergency: passingMcpEmergency,
  connection: passingMcpConnection,
  secretFound: [],
  finalAuditVerified: true,
};

const mcpInvariantIds = [
  'mcp-audit-initial-chain',
  'mcp-tools-list-2026-07-28',
  'mcp-tools-list-2025-06-18',
  'mcp-capabilities-agent-principal',
  'mcp-capabilities-response-size-recorded',
  'mcp-query-reads-self-and-action-list',
  'mcp-query-waits-on-cli-created-action',
  'mcp-query-human-only-kind-unknown',
  'mcp-exchange-proposal-awaits-human',
  'mcp-exchange-human-runs-named-decision-command',
  'mcp-exchange-query-follows-action-out-of-approval',
  'mcp-exchange-one-venue-submission',
  'mcp-standing-request-names-decide-command',
  'mcp-standing-human-runs-named-accept-command',
  'mcp-standing-query-shows-authorization',
  'mcp-standing-inside-limits-executes-under-authorization',
  'mcp-standing-above-limits-awaits-approval',
  'mcp-cancel-awaiting-action-reads-cancelled',
  'mcp-emergency-stop-names-resume-commands',
  'mcp-emergency-stop-cancels-pending-proposal',
  'mcp-emergency-later-proposal-denied',
  'mcp-emergency-human-runs-named-resume-commands',
  'mcp-emergency-proposal-after-resume-routes-to-human',
  'mcp-emergency-stop-repeated-after-resume-changes-nothing',
  'mcp-connection-request-missing-scope',
  'mcp-connection-request-pending-on-fixture-rail',
  'mcp-connection-request-names-fulfill-command',
  'mcp-connection-query-reads-and-lists-request',
  'mcp-connection-query-other-principal-unknown',
  'mcp-keyed-tools-repeat-same-key',
  'mcp-no-credential-secret',
  'mcp-audit-final-chain',
];

const withExchange = (
  exchange: Partial<McpStdioSliceObservation['exchange']>,
): McpStdioSliceObservation => ({ ...passingMcp, exchange: { ...passingExchange, ...exchange } });

const withStanding = (
  standing: Partial<McpStdioSliceObservation['standing']>,
): McpStdioSliceObservation => ({
  ...passingMcp,
  standing: { ...passingMcpStanding, ...standing },
});

const withConnection = (
  connection: Partial<McpStdioSliceObservation['connection']>,
): McpStdioSliceObservation => ({
  ...passingMcp,
  connection: { ...passingMcpConnection, ...connection },
});

const withEmergency = (
  emergency: Partial<McpStdioSliceObservation['emergency']>,
): McpStdioSliceObservation => ({
  ...passingMcp,
  emergency: { ...passingMcpEmergency, ...emergency },
});

const withSession = (
  protocol: keyof McpStdioSliceObservation['sessions'],
  session: Partial<McpStdioEvidence>,
): McpStdioSliceObservation => ({
  ...passingMcp,
  sessions: {
    ...passingMcp.sessions,
    [protocol]: { ...passingMcp.sessions[protocol], ...session },
  },
});
const withListedTools = (tools: McpStdioEvidence['tools']): McpStdioSliceObservation => ({
  ...passingMcp,
  sessions: {
    '2026-07-28': { ...passingMcp.sessions['2026-07-28'], tools },
    '2025-06-18': { ...passingMcp.sessions['2025-06-18'], tools },
  },
});
const withCalls = (
  protocol: keyof McpStdioSliceObservation['sessions'],
  replace: (call: McpToolCallEvidence) => McpToolCallEvidence,
): McpStdioSliceObservation => withSession(protocol, { calls: passingCalls.map(replace) });
const replacing =
  (kind: string, replacement: McpToolCallEvidence) =>
  (call: McpToolCallEvidence): McpToolCallEvidence =>
    call.arguments.kind === kind ? replacement : call;
const capabilitiesResult = (structuredContent: unknown, isError = false) => ({
  ...currentSession.capabilities,
  isError,
  structuredContent,
});

const failingMcp: readonly {
  readonly id: string;
  readonly observation: McpStdioSliceObservation;
  readonly detail: string;
}[] = [
  {
    id: 'mcp-audit-initial-chain',
    observation: { ...passingMcp, initialAuditVerified: false },
    detail: 'initial audit chain',
  },
  {
    id: 'mcp-tools-list-2026-07-28',
    observation: withSession('2026-07-28', { protocolVersion: '2025-11-25' }),
    detail: 'negotiated 2025-11-25, expected 2026-07-28',
  },
  {
    id: 'mcp-tools-list-2025-06-18',
    observation: withSession('2025-06-18', { protocolVersion: '2025-03-26' }),
    detail: 'negotiated 2025-03-26, expected 2025-06-18',
  },
  {
    id: 'mcp-tools-list-2026-07-28',
    observation: withSession('2026-07-28', { tools: [capabilitiesTool, queryTool] }),
    detail: 'tools/list returned',
  },
  {
    id: 'mcp-tools-list-2025-06-18',
    observation: withSession('2025-06-18', {
      tools: [capabilitiesTool, queryTool, planTool, proposeTool, controlRequestTool],
    }),
    detail: 'tools/list returned',
  },
  {
    id: 'mcp-tools-list-2025-06-18',
    observation: withSession('2025-06-18', {
      tools: [
        ...listedTools,
        {
          name: 'stendar_emergency_resume',
          description: 'Lift an emergency stop.',
          inputSchema: unkeyedInput,
          annotations: destructiveClosedWorldAnnotations,
          ui: null,
        },
      ],
    }),
    detail: 'stendar_emergency_resume',
  },
  {
    id: 'mcp-tools-list-2026-07-28',
    observation: withSession('2026-07-28', {
      tools: [
        capabilitiesTool,
        queryTool,
        planTool,
        proposeTool,
        controlRequestTool,
        connectionRequestTool,
        cancelTool,
        { ...stopTool, annotations: { ...stopTool.annotations, destructiveHint: false } },
        cardAnswerTool,
      ],
    }),
    detail: '"destructiveHint":false',
  },
  {
    id: 'mcp-tools-list-2026-07-28',
    observation: withSession('2026-07-28', {
      tools: [
        capabilitiesTool,
        queryTool,
        planTool,
        proposeTool,
        {
          ...controlRequestTool,
          annotations: { ...controlRequestTool.annotations, destructiveHint: true },
        },
        connectionRequestTool,
        cancelTool,
        stopTool,
      ],
    }),
    detail: '"destructiveHint":true',
  },
  {
    id: 'mcp-tools-list-2026-07-28',
    observation: withSession('2026-07-28', {
      tools: [
        capabilitiesTool,
        queryTool,
        planTool,
        { ...proposeTool, annotations: { ...proposeTool.annotations, destructiveHint: false } },
        controlRequestTool,
        connectionRequestTool,
        cancelTool,
        stopTool,
      ],
    }),
    detail: '"destructiveHint":false',
  },
  {
    id: 'mcp-tools-list-2025-06-18',
    observation: withSession('2025-06-18', {
      tools: [
        capabilitiesTool,
        { ...queryTool, annotations: { ...readOnlyAnnotations, readOnlyHint: false } },
        planTool,
        proposeTool,
        controlRequestTool,
        connectionRequestTool,
        cancelTool,
        stopTool,
      ],
    }),
    detail: '"readOnlyHint":false',
  },
  {
    id: 'mcp-tools-list-2026-07-28',
    observation: withSession('2026-07-28', {
      cacheHints: { ttlMs: 60_000, cacheScope: 'private' },
    }),
    detail: '"ttlMs":60000',
  },
  {
    id: 'mcp-tools-list-2026-07-28',
    observation: withSession('2026-07-28', {
      cacheHints: { ttlMs: 3_600_000, cacheScope: 'public' },
    }),
    detail: '"cacheScope":"public"',
  },
  {
    id: 'mcp-tools-list-2026-07-28',
    observation: withSession('2026-07-28', { cacheHints: { ttlMs: null, cacheScope: null } }),
    detail: '"ttlMs":null',
  },
  {
    id: 'mcp-capabilities-agent-principal',
    observation: withSession('2026-07-28', {
      capabilities: capabilitiesResult(currentSession.capabilities.structuredContent, true),
    }),
    detail: '2026-07-28 stendar_capabilities did not succeed',
  },
  {
    id: 'mcp-capabilities-agent-principal',
    observation: withSession('2025-06-18', {
      capabilities: capabilitiesResult(
        capabilitiesEnvelope({
          principal: { principalId: mcpPrincipalId, principalKind: 'human' },
        }),
      ),
    }),
    detail: '2025-06-18 reported principal',
  },
  {
    id: 'mcp-capabilities-agent-principal',
    observation: withSession('2026-07-28', {
      capabilities: capabilitiesResult(
        capabilitiesEnvelope({
          principal: { principalId: 'prn_other_agent', principalKind: 'agent' },
        }),
      ),
    }),
    detail: 'prn_other_agent',
  },
  {
    id: 'mcp-capabilities-agent-principal',
    observation: withSession('2026-07-28', {
      capabilities: capabilitiesResult(capabilitiesEnvelope({ major: 2 })),
    }),
    detail: '2026-07-28 reported protocol major 2',
  },
  {
    id: 'mcp-capabilities-agent-principal',
    observation: withSession('2025-06-18', {
      capabilities: capabilitiesResult(capabilitiesEnvelope({ availability: 'unavailable' })),
    }),
    detail: '2025-06-18 reported tool entries',
  },
  {
    id: 'mcp-capabilities-response-size-recorded',
    observation: withSession('2025-06-18', {
      capabilities: { ...legacySession.capabilities, textBytes: 0 },
    }),
    detail: '2025-06-18 stendar_capabilities returned no text content',
  },
  {
    id: 'mcp-query-reads-self-and-action-list',
    observation: withCalls(
      '2026-07-28',
      replacing(
        'identity.self.read',
        selfCall({ principalId: 'prn_other_agent', principalKind: 'agent' }),
      ),
    ),
    detail: '2026-07-28 identity.self.read did not read the agent principal',
  },
  {
    id: 'mcp-query-reads-self-and-action-list',
    observation: withCalls('2025-06-18', replacing('action.list', listCall(['act_other']))),
    detail: `2025-06-18 action.list did not list ${mcpActionId}`,
  },
  {
    id: 'mcp-query-waits-on-cli-created-action',
    observation: withCalls(
      '2026-07-28',
      replacing('action.read', readWaitCall(waitObserved(), true)),
    ),
    detail: '2026-07-28 action.read with a wait did not succeed',
  },
  {
    id: 'mcp-query-waits-on-cli-created-action',
    observation: withCalls(
      '2025-06-18',
      replacing('action.read', readWaitCall(waitObserved({ version: 1 }))),
    ),
    detail: '2025-06-18 waited on',
  },
  {
    id: 'mcp-query-waits-on-cli-created-action',
    observation: withCalls(
      '2026-07-28',
      replacing('action.read', readWaitCall(waitObserved({ maximumWaitMs: 5_000 }))),
    ),
    detail: '2026-07-28 continuation',
  },
  {
    id: 'mcp-query-waits-on-cli-created-action',
    observation: withCalls(
      '2026-07-28',
      replacing('action.read', readWaitCall(waitObserved({ lastObservedVersion: 1 }))),
    ),
    detail: '2026-07-28 continuation',
  },
  {
    id: 'mcp-query-human-only-kind-unknown',
    observation: withCalls(
      '2025-06-18',
      replacing(
        'identity.credentials.list',
        humanOnlyCall(unknownKind(['kind'], 'OPERATION_UNAVAILABLE')),
      ),
    ),
    detail: '2025-06-18 identity.credentials.list returned',
  },
  {
    id: 'mcp-query-human-only-kind-unknown',
    observation: withCalls(
      '2026-07-28',
      replacing('identity.credentials.list', humanOnlyCall(unknownKind(['queryKind']))),
    ),
    detail: '2026-07-28 identity.credentials.list returned',
  },
  {
    id: 'mcp-exchange-proposal-awaits-human',
    observation: withExchange({ plan: planCall({ kind: 'blocked' }) }),
    detail: 'stendar_exchange_plan did not plan',
  },
  {
    id: 'mcp-exchange-proposal-awaits-human',
    observation: withExchange({ plan: undefined }),
    detail: 'stendar_exchange_plan did not plan',
  },
  {
    id: 'mcp-exchange-proposal-awaits-human',
    observation: withExchange({
      proposals: [
        proposalCall({ state: 'scheduled', next: null }),
        proposalCall({ replayed: true }),
      ],
    }),
    detail: 'proposal returned scheduled',
  },
  {
    id: 'mcp-exchange-proposal-awaits-human',
    observation: withExchange({
      proposals: [
        proposalCall({
          next: {
            kind: 'human-step',
            command: decideCommand,
            guidance: 'A human decides in a messaging channel they enabled.',
          },
        }),
        proposalCall({ replayed: true }),
      ],
    }),
    detail: 'next was',
  },
  {
    id: 'mcp-exchange-proposal-awaits-human',
    observation: withExchange({
      proposals: [
        proposalCall({
          next: {
            kind: 'human-step',
            command: 'stendar proposals decide <actionId>',
            guidance: decideGuidance,
          },
        }),
        proposalCall({ replayed: true }),
      ],
    }),
    detail: 'next was',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withExchange({ proposals: [proposalCall(), proposalCall({ replayed: false })] }),
    detail: 'the same-key repeat of stendar_plan_propose reported replayed false',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withExchange({
      proposals: [
        proposalCall(),
        proposalCall({ replayed: true, id: 'act_ffffffffffffffffffffffffffffffff' }),
      ],
    }),
    detail: `the same-key repeat of stendar_plan_propose returned act_ffffffffffffffffffffffffffffffff, expected the first call's record ${proposedActionId}`,
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withExchange({ proposals: [proposalCall()] }),
    detail:
      'stendar_plan_propose takes an idempotencyKey, but it was not called twice with the same arguments',
  },
  {
    id: 'mcp-exchange-human-runs-named-decision-command',
    observation: withExchange({
      decision: { kind: 'ran', printed: 'decided', actionId: mcpActionId },
    }),
    detail: `human decided ${mcpActionId}, expected the proposed action ${proposedActionId}`,
  },
  {
    id: 'mcp-exchange-human-runs-named-decision-command',
    observation: withExchange({ decision: { kind: 'ran', printed: 'exit 2', actionId: unparsed } }),
    detail: 'printed exit 2, expected decided',
  },
  {
    id: 'mcp-exchange-human-runs-named-decision-command',
    observation: withExchange({
      decision: { kind: 'ran', printed: 'decided', actionId: unparsed },
    }),
    detail: `human decided nothing readable, expected the proposed action ${proposedActionId}`,
  },
  {
    id: 'mcp-exchange-human-runs-named-decision-command',
    observation: withExchange({ decision: { kind: 'not-run' } }),
    detail: 'no decision command',
  },
  {
    id: 'mcp-exchange-query-follows-action-out-of-approval',
    observation: withExchange({ follow: followCall({ state: 'awaiting_approval' }) }),
    detail: 'read awaiting_approval',
  },
  {
    id: 'mcp-exchange-query-follows-action-out-of-approval',
    observation: withExchange({ follow: followCall({ kind: 'record-unchanged', version: 1 }) }),
    detail: 'waited record-unchanged at version 1',
  },
  {
    id: 'mcp-exchange-query-follows-action-out-of-approval',
    observation: withExchange({ follow: undefined }),
    detail: 'stendar_query follow did not succeed',
  },
  {
    id: 'mcp-exchange-one-venue-submission',
    observation: withExchange({ venueRequests: [] }),
    detail: 'venue submit requests were []',
  },
  {
    id: 'mcp-exchange-one-venue-submission',
    observation: withExchange({
      venueRequests: [
        { kind: 'submit', correlationId: proposedActionId },
        { kind: 'submit', correlationId: proposedActionId },
      ],
    }),
    detail: 'expected exactly one',
  },
  {
    id: 'mcp-standing-request-names-decide-command',
    observation: withStanding({
      requests: [controlRequestCall({ state: 'accepted', next: null }), controlRequestCall()],
    }),
    detail: 'request returned accepted, expected pending',
  },
  {
    id: 'mcp-standing-request-names-decide-command',
    observation: withStanding({
      requests: [
        controlRequestCall({
          next: {
            ...requestDecideStep(standingRequestId),
            guidance: `A human decides with \`stendar requests decide ${standingRequestId}\`, or in a messaging channel if one offers this decision.`,
          },
        }),
        controlRequestCall(),
      ],
    }),
    detail: 'next was',
  },
  {
    id: 'mcp-standing-request-names-decide-command',
    observation: withStanding({
      requests: [
        controlRequestCall({ next: requestDecideStep('<requestId>') }),
        controlRequestCall(),
      ],
    }),
    detail: 'next was',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withStanding({
      requests: [
        controlRequestCall(),
        controlRequestCall({ id: 'ccr_ffffffffffffffffffffffffffffffff' }),
      ],
    }),
    detail: `the same-key repeat of stendar_control_request_create returned ccr_ffffffffffffffffffffffffffffffff, expected the first call's record ${standingRequestId}`,
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withStanding({
      requests: [controlRequestCall(), { ...controlRequestCall(), isError: true }],
    }),
    detail: 'the same-key repeat of stendar_control_request_create did not succeed',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withStanding({
      requestList: controlRequestListCall([
        { id: standingRequestId, state: 'pending', recordVersion: 1 },
        { id: 'ccr_ffffffffffffffffffffffffffffffff', state: 'pending', recordVersion: 1 },
      ]),
    }),
    detail: `after the same-key repeat of stendar_control_request_create, the list held ["${standingRequestId}","ccr_ffffffffffffffffffffffffffffffff"], expected only the first call's record ${standingRequestId}`,
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withStanding({ requestList: undefined }),
    detail: 'the list after the same-key repeat of stendar_control_request_create did not succeed',
  },
  {
    id: 'mcp-standing-human-runs-named-accept-command',
    observation: withStanding({ acceptance: { kind: 'not-run' } }),
    detail: 'no accept command',
  },
  {
    id: 'mcp-standing-human-runs-named-accept-command',
    observation: withStanding({
      acceptance: {
        kind: 'ran',
        printed: 'decided',
        outcome: 'rejected',
        requestId: standingRequestId,
        termsShown: true,
      },
    }),
    detail: 'outcome rejected, expected accepted',
  },
  {
    id: 'mcp-standing-human-runs-named-accept-command',
    observation: withStanding({
      acceptance: {
        kind: 'ran',
        printed: 'exit 2',
        outcome: null,
        requestId: null,
        termsShown: false,
      },
    }),
    detail: 'printed exit 2, expected decided',
  },
  {
    id: 'mcp-standing-human-runs-named-accept-command',
    observation: withStanding({
      acceptance: {
        kind: 'ran',
        printed: 'decided',
        outcome: 'accepted',
        requestId: standingRequestId,
        termsShown: false,
      },
    }),
    detail: 'the standing authorization terms were not shown before the accept prompt',
  },
  {
    id: 'mcp-standing-human-runs-named-accept-command',
    observation: withStanding({
      acceptance: {
        kind: 'ran',
        printed: 'decided',
        outcome: 'accepted',
        requestId: 'ccr_ffffffffffffffffffffffffffffffff',
        termsShown: true,
      },
    }),
    detail: `expected the requested ${standingRequestId}`,
  },
  {
    id: 'mcp-standing-query-shows-authorization',
    observation: withStanding({ grants: grantsCall([]) }),
    detail: 'listed 0 active standing authorizations, expected exactly one',
  },
  {
    id: 'mcp-standing-query-shows-authorization',
    observation: withStanding({ grants: grantsCall([{ id: standingGrantId, status: 'revoked' }]) }),
    detail: 'listed 0 active standing authorizations, expected exactly one',
  },
  {
    id: 'mcp-standing-query-shows-authorization',
    observation: withStanding({ grants: undefined }),
    detail: 'stendar_query of authority.standing-authorization.list did not succeed',
  },
  {
    id: 'mcp-standing-inside-limits-executes-under-authorization',
    observation: withStanding({
      inside: {
        proposal: insideCall({
          state: 'awaiting_approval',
          coverage: mcpUnderHuman,
          next: proposalDecideStep(insideActionId),
        }),
        finalState: 'awaiting_approval',
      },
    }),
    detail: 'expected standing_authorization naming',
  },
  {
    id: 'mcp-standing-inside-limits-executes-under-authorization',
    observation: withStanding({
      inside: {
        proposal: insideCall({
          coverage: {
            kind: 'standing_authorization',
            standingAuthorizationId: 'sta_ffffffffffffffffffffffffffffffff',
          },
        }),
        finalState: 'succeeded',
      },
    }),
    detail: 'expected standing_authorization naming',
  },
  {
    id: 'mcp-standing-inside-limits-executes-under-authorization',
    observation: withStanding({ inside: { proposal: insideCall(), finalState: 'failed' } }),
    detail: 'ended failed, expected succeeded',
  },
  {
    id: 'mcp-standing-inside-limits-executes-under-authorization',
    observation: withStanding({
      inside: {
        proposal: insideCall({ next: proposalDecideStep(insideActionId) }),
        finalState: 'succeeded',
      },
    }),
    detail: 'named a human step',
  },
  {
    id: 'mcp-standing-inside-limits-executes-under-authorization',
    observation: withStanding({ inside: { proposal: undefined, finalState: null } }),
    detail: 'proposal inside the limits did not succeed',
  },
  {
    id: 'mcp-standing-above-limits-awaits-approval',
    observation: withStanding({
      above: aboveCall({ state: 'scheduled', coverage: mcpUnderGrant, next: null }),
    }),
    detail: 'expected awaiting_approval under human_approval',
  },
  {
    id: 'mcp-standing-above-limits-awaits-approval',
    observation: withStanding({ above: aboveCall({ next: null }) }),
    detail: 'next was null',
  },
  {
    id: 'mcp-standing-above-limits-awaits-approval',
    observation: withStanding({ above: undefined }),
    detail: 'proposal above the limits did not succeed',
  },
  {
    id: 'mcp-cancel-awaiting-action-reads-cancelled',
    observation: withEmergency({
      cancels: [
        cancelCall({ id: insideActionId }),
        cancelCall({ id: insideActionId, replayed: true }),
      ],
    }),
    detail: `cancelled ${insideActionId}, expected the proposal above the limits ${aboveActionId}`,
  },
  {
    id: 'mcp-cancel-awaiting-action-reads-cancelled',
    observation: withEmergency({
      cancelledRead: actionReadCall({
        id: aboveActionId,
        state: 'awaiting_approval',
        terminalCause: null,
      }),
    }),
    detail: `stendar_query read ${aboveActionId} as awaiting_approval, expected cancelled`,
  },
  {
    id: 'mcp-cancel-awaiting-action-reads-cancelled',
    observation: withEmergency({ cancelledRead: undefined }),
    detail: `stendar_query read ${aboveActionId} as unread, expected cancelled`,
  },
  {
    id: 'mcp-emergency-stop-names-resume-commands',
    observation: withEmergency({
      stops: [stopCall({ scopeKey: 'global' }), repeatedStopCall({ scopeKey: 'global' })],
    }),
    detail: `stop returned stopped at global, expected stopped at ${mcpSelfScopeKey}`,
  },
  {
    id: 'mcp-emergency-stop-names-resume-commands',
    observation: withEmergency({
      stops: [stopCall({ next: resumeSteps([resumeCommand]) }), repeatedStopCall()],
    }),
    detail: `next was {"kind":"human-steps","commands":["${resumeCommand}"]`,
  },
  {
    id: 'mcp-emergency-stop-names-resume-commands',
    observation: withEmergency({
      stops: [
        stopCall({
          next: {
            kind: 'human-step',
            command: resumeCommand,
            guidance: resumeSteps().guidance,
          },
        }),
        repeatedStopCall(),
      ],
    }),
    detail: 'next was {"kind":"human-step",',
  },
  {
    id: 'mcp-emergency-stop-cancels-pending-proposal',
    observation: withEmergency({
      stops: [stopCall({ cancelledActionIds: [] }), repeatedStopCall()],
    }),
    detail: `stop cancelled [], expected exactly the waiting proposal ${mcpActionId}`,
  },
  {
    id: 'mcp-emergency-stop-cancels-pending-proposal',
    observation: withEmergency({
      stops: [stopCall({ cancelledActionIds: [mcpActionId, aboveActionId] }), repeatedStopCall()],
    }),
    detail: 'expected exactly the waiting proposal',
  },
  {
    id: 'mcp-emergency-stop-cancels-pending-proposal',
    observation: withEmergency({
      stoppedRead: actionReadCall({
        id: mcpActionId,
        state: 'cancelled',
        terminalCause: 'cancellation_requested',
      }),
    }),
    detail: `${mcpActionId} read cancelled with cause cancellation_requested, expected cancelled with cause emergency_stop`,
  },
  {
    id: 'mcp-emergency-later-proposal-denied',
    observation: withEmergency({
      denied: deniedProposalCall({ state: 'awaiting_approval', blocker: null }),
    }),
    detail:
      'proposal after the stop returned awaiting_approval with no blocker, expected denied with blocker EMERGENCY_STOP',
  },
  {
    id: 'mcp-emergency-later-proposal-denied',
    observation: withEmergency({
      denied: deniedProposalCall({
        blocker: { code: 'POLICY_DENIED', message: 'policy denied the proposal' },
      }),
    }),
    detail: 'blocker POLICY_DENIED',
  },
  {
    id: 'mcp-emergency-later-proposal-denied',
    observation: withEmergency({ denied: undefined }),
    detail: 'the proposal after the stop did not succeed',
  },
  {
    id: 'mcp-emergency-human-runs-named-resume-commands',
    observation: withEmergency({ resume: { kind: 'not-run' } }),
    detail: 'no resume command was named and run',
  },
  {
    id: 'mcp-emergency-human-runs-named-resume-commands',
    observation: withEmergency({
      resume: { kind: 'ran', commands: [resumeCommand], printed: ['resumed'] },
    }),
    detail: `human ran ["${resumeCommand}"] and printed ["resumed"]`,
  },
  {
    id: 'mcp-emergency-human-runs-named-resume-commands',
    observation: withEmergency({
      resume: {
        kind: 'ran',
        commands: [authorityCommand, resumeCommand],
        printed: ['emergency-authority-pending', 'exit 2'],
      },
    }),
    detail:
      'printed ["emergency-authority-pending","exit 2"], expected ["emergency-authority-granted","resumed"]',
  },
  {
    id: 'mcp-emergency-proposal-after-resume-routes-to-human',
    observation: withEmergency({
      routed: coveredProposalCall({
        id: routedActionId,
        state: 'denied',
        coverage: mcpUnderHuman,
        next: null,
      }),
    }),
    detail: 'proposal after the resume returned denied',
  },
  {
    id: 'mcp-emergency-proposal-after-resume-routes-to-human',
    observation: withEmergency({
      routed: coveredProposalCall({
        id: routedActionId,
        state: 'awaiting_approval',
        coverage: mcpUnderHuman,
        next: null,
      }),
    }),
    detail: 'next was null',
  },
  {
    id: 'mcp-emergency-proposal-after-resume-routes-to-human',
    observation: withEmergency({ routed: undefined }),
    detail: 'the proposal after the resume did not succeed',
  },
  {
    id: 'mcp-emergency-stop-repeated-after-resume-changes-nothing',
    observation: withEmergency({ stopAfterResume: repeatedStopCall() }),
    detail: 'the stop repeated after the resume returned {',
  },
  {
    id: 'mcp-emergency-stop-repeated-after-resume-changes-nothing',
    observation: withEmergency({
      stopAfterResume: stopAfterResumeCall({ isError: false, outcome: 'succeeded' }),
    }),
    detail: 'expected a refused needs_new_stop',
  },
  {
    id: 'mcp-emergency-stop-repeated-after-resume-changes-nothing',
    observation: withEmergency({
      stopAfterResume: stopAfterResumeCall({
        result: { kind: 'needs_new_stop', scopeKey: 'global' },
      }),
    }),
    detail: `expected a refused needs_new_stop at ${mcpSelfScopeKey}`,
  },
  {
    id: 'mcp-emergency-stop-repeated-after-resume-changes-nothing',
    observation: withEmergency({ stopAfterResume: undefined }),
    detail: 'the stop repeated after the resume returned null',
  },
  {
    id: 'mcp-emergency-stop-repeated-after-resume-changes-nothing',
    observation: withEmergency({
      listedAfterStop: listedActionsCall([{ id: routedActionId, state: 'cancelled' }]),
    }),
    detail: `action.list held ${routedActionId} as cancelled, expected awaiting_approval`,
  },
  {
    id: 'mcp-emergency-stop-repeated-after-resume-changes-nothing',
    observation: withEmergency({ listedAfterStop: undefined }),
    detail: `action.list held ${routedActionId} as unlisted`,
  },
  {
    id: 'mcp-no-credential-secret',
    observation: { ...passingMcp, secretFound: ['mcp-06-stderr-2026-07-28.log'] },
    detail: 'mcp-06-stderr-2026-07-28.log contains credential material',
  },
  {
    id: 'mcp-connection-request-missing-scope',
    observation: withConnection({ unscoped: missingScopeCall('CAPABILITY_UNAVAILABLE') }),
    detail: 'CAPABILITY_UNAVAILABLE',
  },
  {
    id: 'mcp-connection-request-missing-scope',
    observation: withConnection({ unscoped: undefined }),
    detail: 'agent without connections:request',
  },
  {
    id: 'mcp-connection-request-pending-on-fixture-rail',
    observation: withConnection({
      requests: [
        connectionRequestCall({ rail: 'live_rail' }),
        connectionRequestCall({ replayed: true }),
      ],
    }),
    detail: 'live_rail',
  },
  {
    id: 'mcp-connection-request-pending-on-fixture-rail',
    observation: withConnection({
      requests: [
        connectionRequestCall({ setupGuideUrl: null }),
        connectionRequestCall({ replayed: true }),
      ],
    }),
    detail: 'setup guide',
  },
  {
    id: 'mcp-connection-request-names-fulfill-command',
    observation: withConnection({
      requests: [
        connectionRequestCall({
          next: { ...fulfillNext, command: `stendar requests decide ${mcpEnrollmentId}` },
        }),
        connectionRequestCall({ replayed: true }),
      ],
    }),
    detail: 'stendar requests decide',
  },
  {
    id: 'mcp-connection-request-names-fulfill-command',
    observation: withConnection({
      requests: [
        connectionRequestCall({
          next: {
            ...fulfillNext,
            guidance: `${fulfillNext.guidance} Or decide in a messaging channel.`,
          },
        }),
        connectionRequestCall({ replayed: true }),
      ],
    }),
    detail: 'messaging channel',
  },
  {
    id: 'mcp-connection-request-names-fulfill-command',
    observation: withConnection({
      humanPending: { kind: 'ran', printed: 'listed', requestIds: [otherEnrollmentId] },
    }),
    detail: 'stendar connections requests',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withConnection({
      requests: [connectionRequestCall(), connectionRequestCall({ replayed: false })],
    }),
    detail: 'the same-key repeat of stendar_connection_request_create reported replayed false',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withConnection({
      requests: [
        connectionRequestCall(),
        connectionRequestCall({ replayed: true, requestId: otherEnrollmentId }),
      ],
    }),
    detail: `the same-key repeat of stendar_connection_request_create returned ${otherEnrollmentId}`,
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withEmergency({ cancels: [cancelCall()] }),
    detail:
      'stendar_action_cancel takes an idempotencyKey, but it was not called twice with the same arguments',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withEmergency({
      cancels: [
        cancelCall(),
        cancelCall({ requestId: 'acr_ffffffffffffffffffffffffffffffff', replayed: true }),
      ],
    }),
    detail: `the same-key repeat of stendar_action_cancel returned acr_ffffffffffffffffffffffffffffffff, expected the first call's record ${cancellationRequestId}`,
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withEmergency({ stops: [stopCall()] }),
    detail:
      'stendar_emergency_stop takes an idempotencyKey, but it was not called twice with the same arguments',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withEmergency({
      stops: [
        stopCall(),
        stopCall({ restrictionId: 'emr_ffffffffffffffffffffffffffffffff', cancelledActionIds: [] }),
      ],
    }),
    detail: `the same-key repeat of stendar_emergency_stop returned emr_ffffffffffffffffffffffffffffffff, expected the first call's record ${stopRestrictionId}`,
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withEmergency({
      stops: [stopCall(), repeatedStopCall({ cancelledActionIds: [mcpActionId] })],
    }),
    detail: 'the same-key repeat of stendar_emergency_stop did not succeed',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withEmergency({
      stops: [stopCall(), repeatedStopCall({ idempotencyKey: 'mcp-stop-other-key' })],
    }),
    detail:
      'stendar_emergency_stop takes an idempotencyKey, but it was not called twice with the same arguments',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withSession('2026-07-28', {
      tools: listedTools.map((tool) =>
        tool.name === 'stendar_exchange_plan' ? { ...tool, inputSchema: keyedInput } : tool,
      ),
    }),
    detail:
      'stendar_exchange_plan takes an idempotencyKey, but it was not called twice with the same arguments',
  },
  {
    id: 'mcp-keyed-tools-repeat-same-key',
    observation: withListedTools(
      listedTools.map((tool) => ({ ...tool, inputSchema: unkeyedInput })),
    ),
    detail: 'tools/list named no tool whose input takes an idempotencyKey',
  },
  {
    id: 'mcp-connection-query-reads-and-lists-request',
    observation: withConnection({ read: enrollmentReadCall({ kind: 'unknown' }) }),
    detail: 'connections.enrollment-request.read',
  },
  {
    id: 'mcp-connection-query-reads-and-lists-request',
    observation: withConnection({
      list: enrollmentListCall([enrollmentDto(), enrollmentDto(otherEnrollmentId)]),
    }),
    detail: 'connections.enrollment-request.list',
  },
  {
    id: 'mcp-connection-query-other-principal-unknown',
    observation: withConnection({
      otherRead: otherEnrollmentReadCall({
        kind: 'visible',
        request: enrollmentDto(otherEnrollmentId),
      }),
    }),
    detail: otherEnrollmentId,
  },
  {
    id: 'mcp-audit-final-chain',
    observation: { ...passingMcp, finalAuditVerified: false },
    detail: 'final audit chain',
  },
];

describe('mcp stdio slice invariants', () => {
  it('passes every invariant, in declaration order, for both revisions listing the nine tools, reporting the issued agent, reading and waiting on its action, refusing a human-only kind, planning, proposing, deciding through the named command, following, and submitting once, requesting a standing authorization that the human accepts through the named command, seeing it, executing inside it, and waiting above it, then cancelling the waiting proposal, stopping the self scope, being denied, resuming through the named commands, being told that the repeated stop needs a new key, and routing to the human again, then refusing a connection request without connections:request, creating a pending verification fixture request that names the fulfill command and the Coinbase setup guide, reading and listing it, and reading a request of another principal as unknown, with every tool that tools/list shows taking an idempotencyKey answering a repeat with the same arguments and key with the record of the first call, and no secret in any artifact', () => {
    expect(mcpStdioSliceInvariants(passingMcp)).toEqual(
      mcpInvariantIds.map((id) => ({ id, status: 'passed' })),
    );
  });

  it('passes every invariant when 2025-06-18 tools/list carries cache hints other than the 2026-07-28 private one-hour hint, because only 2026-07-28 requires them', () => {
    expect(
      mcpStdioSliceInvariants(
        withSession('2025-06-18', { cacheHints: { ttlMs: 60_000, cacheScope: 'public' } }),
      ),
    ).toEqual(mcpInvariantIds.map((id) => ({ id, status: 'passed' })));
  });

  it('fails the cancellation invariant and the same-key repeat invariant, and no other, when no cancellation was observed', () => {
    const results = mcpStdioSliceInvariants(withEmergency({ cancels: [] }));
    expect(
      results.filter((result) => result.status === 'failed').map((result) => result.id),
    ).toEqual(['mcp-cancel-awaiting-action-reads-cancelled', 'mcp-keyed-tools-repeat-same-key']);
    expect(
      results.find((result) => result.id === 'mcp-cancel-awaiting-action-reads-cancelled')?.detail,
    ).toContain('stendar_action_cancel did not succeed');
  });

  it.each(failingMcp)(
    'fails only $id, naming $detail, when only that invariant is broken',
    ({ id, observation, detail }) => {
      const results = mcpStdioSliceInvariants(observation);
      expect(results.map((result) => result.id)).toEqual(mcpInvariantIds);
      expect(
        results.filter((result) => result.status === 'failed').map((result) => result.id),
      ).toEqual([id]);
      expect(results.find((result) => result.id === id)?.detail).toContain(detail);
    },
  );
});

describe('mcp stdio slice scenario declaration', () => {
  it.each([
    [
      'the header and the last term before the prompt',
      'Login passphrase: \r\nStanding authorization\r\nAccount: "acct-1"\r\nAny agent with a shell on this OS account can use this standing authorization.\r\nAccept this standing authorization? Type yes to continue: ',
      true,
    ],
    [
      'the terms only after the prompt',
      'Accept this standing authorization? Type yes to continue: Standing authorization\r\nAny agent with a shell on this OS account can use this standing authorization.\r\n',
      false,
    ],
    [
      'the header without the last term',
      'Standing authorization\r\nAccept this standing authorization? Type yes to continue: ',
      false,
    ],
    ['no prompt', 'Standing authorization\r\n', false],
  ])(
    'counts the standing authorization terms as shown for a transcript with %s',
    (_, transcript, shown) => {
      expect(standingTermsShownBeforeAccept(transcript)).toBe(shown);
    },
  );

  it('declares the invariant IDs that mcpStdioSliceInvariants reports, in the same order', () => {
    expect(mcpStdioSliceScenario.invariantIds).toEqual(
      mcpStdioSliceInvariants(passingMcp).map((result) => result.id),
    );
  });
});

describe('verify-stendar financial scenario support', () => {
  it('builds a good-til-cancelled exact-quantity limit buy of BTC against USD on the verification venue binding at its verification_fixture posture', () => {
    expect(buyPlanInput({ quantity: '10.5', limitPrice: '1' })).toEqual({
      accountId: 'acct-1',
      baseAsset: 'BTC',
      quoteAsset: 'USD',
      side: 'buy',
      quantity: '10.5',
      orderType: 'limit',
      limitPrice: '1',
      timeInForce: 'good_til_cancelled',
      completion: { kind: 'exact', quantity: '10.5' },
      bindingId: 'verification-venue',
      executionPosture: 'verification_fixture',
    });
  });

  it('builds the live smoke grant as a canonical standing authorization document: one agent buying BTC-USD on acct-1 through the verification venue, 5 per action, 10 and two actions per day', () => {
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    expect(
      StandingAuthorizationDocumentSchema.parse(
        liveSmokeGrantDocument({ principalId: 'agent-principal', expiresAt }),
      ),
    ).toEqual({
      subject: { principalKind: 'agent', principalId: 'agent-principal' },
      workspaceId: 'default',
      effectType: 'exchange',
      accounts: { kind: 'list', values: ['acct-1'] },
      instruments: { kind: 'list', values: ['BTC-USD'] },
      sides: { kind: 'list', values: ['buy'] },
      executionPostures: { kind: 'list', values: ['verification_fixture'] },
      executionBindings: {
        kind: 'list',
        values: [{ bindingId: 'verification-venue', revision: 1 }],
      },
      perActionNotional: { kind: 'bounded', amount: '5' },
      rollingNotional: { kind: 'bounded', amount: '10', windowMilliseconds: 86_400_000 },
      rollingCount: { kind: 'bounded', count: 2, windowMilliseconds: 86_400_000 },
      expiry: { kind: 'at', expiresAt },
      composition: { kind: 'standalone_only' },
      uncertainty: { kind: 'none' },
    });
  });

  it('gives each fresh identity a prefixed idempotency key and a verify request ID with sixteen new hex digits each', () => {
    const first = freshIdentity('exchange-p1');
    const second = freshIdentity('exchange-p1');
    expect(first.idempotencyKey).toMatch(/^exchange-p1-[0-9a-f]{16}$/u);
    expect(first.requestId).toMatch(/^verify-[0-9a-f]{16}$/u);
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(second.requestId).not.toBe(first.requestId);
  });

  it.each([
    {
      case: 'a rejected invocation',
      invokeResult: {
        status: 2,
        stdout: JSON.stringify({
          result: { kind: 'invocation-rejected', code: 'AUTHENTICATION_REJECTED' },
        }),
        stderr: 'Rejected AUTHENTICATION_REJECTED.',
      },
      detail:
        'action.read exited 2 without a normalized result, rejected with AUTHENTICATION_REJECTED',
    },
    {
      case: 'unparsable output',
      invokeResult: { status: 3, stdout: 'not json', stderr: '' },
      detail: 'action.read exited 3 without a normalized result',
    },
  ])(
    'fails an agent read on $case with the operation and exit status instead of a result',
    async ({ invokeResult, detail }) => {
      const session = createAgentSession(
        contextAnswering(() => invokeResult),
        'agent-secret',
      );
      await expect(readAction(session, p1)).rejects.toThrow(detail);
    },
  );

  describe('the wait for the partial fill of P1', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const readings = async (seen: (at: number) => Pick<Action, 'state'> & { filled: string }) => {
      const started = performance.now();
      let reads = 0;
      const context = contextAnswering(() => {
        reads += 1;
        const { state, filled } = seen(performance.now() - started);
        const action = {
          ...sixOfTenAction,
          state,
          financialResult: { ...sixOfTenAction.financialResult, filledQuantity: filled },
        };
        return {
          status: 0,
          stderr: '',
          stdout: JSON.stringify({
            result: { kind: 'normalized-result', output: { kind: 'visible', action } },
          }),
        };
      });
      const outcome = waitForPartialFill(createAgentSession(context, 'agent-secret'), p1).then(
        ({ state, financialResult }) => ({ state, filled: financialResult?.filledQuantity }),
        (error: unknown) => String(error),
      );
      const ended = outcome.then(() => performance.now() - started);
      await vi.runAllTimersAsync();
      return { outcome: await outcome, after: await ended, reads };
    };
    const executing = { state: 'executing', filled: '6' } as const;

    it('takes the first reading when it already shows executing with 6 filled', async () => {
      expect(await readings(() => executing)).toEqual({ outcome: executing, after: 0, reads: 1 });
    });

    it('accepts executing with 6 filled that shows only in the last pause of the 30 seconds', async () => {
      const { outcome, after } = await readings((at) =>
        at > 29_800 ? executing : { state: 'awaiting_approval', filled: '0' },
      );
      expect({ outcome, after }).toEqual({ outcome: executing, after: 30_000 });
    });

    it('fails after 30 seconds when executing and the fill show only on different readings', async () => {
      const { outcome, after } = await readings((at) =>
        at < 10_000
          ? { state: 'executing', filled: '5' }
          : { state: 'partially_succeeded', filled: '6' },
      );
      expect({ outcome, after }).toEqual({
        outcome:
          'Error: P1 was partially_succeeded with filled 6, expected executing with 6 filled',
        after: 30_000,
      });
    });

    it.each([
      ['executing without the fill', 'executing', '5'],
      ['the fill in another state', 'partially_succeeded', '6'],
    ] as const)(
      'fails after 30 seconds on %s, however late executing began',
      async (_c, state, filled) => {
        const { outcome, after } = await readings((at) =>
          at > 20_000 ? { state, filled } : { state: 'awaiting_approval', filled: '0' },
        );
        expect(outcome).toBe(
          `Error: P1 was ${state} with filled ${filled}, expected executing with 6 filled`,
        );
        expect(after).toBe(30_000);
      },
    );
  });

  it('returns once the daemon reports trusted time after reporting clock_uncertain', async () => {
    const answers = statusAnswers(['clock_uncertain', 'clock_uncertain', 'trusted']);
    const session = createAgentSession(answers.context, 'agent-secret');
    await waitForTrustedClock(session, 5_000);
    expect(answers.remaining).toEqual([]);
  });

  it('fails naming the clock when the daemon still reports clock_uncertain at the deadline', async () => {
    const session = createAgentSession(
      statusAnswers(Array.from({ length: 40 }, () => 'clock_uncertain')).context,
      'agent-secret',
    );
    await expect(waitForTrustedClock(session, 600)).rejects.toThrow(
      'daemon clock was clock_uncertain after 600 ms, expected trusted',
    );
  });

  const recordingContext = (answer: CliResult) => {
    const calls: { readonly args: readonly string[]; readonly input: string | undefined }[] = [];
    const context: ScenarioContext = {
      ...contextAnswering(unused),
      runCliResult: async (args, input) => {
        calls.push({ args, input });
        return answer;
      },
    };
    return { calls, context };
  };

  it('guesses an operation without describing it, with contract version 1 and digests of a, b, and c, and returns the invocation-rejected code', async () => {
    const result = {
      status: 2,
      stdout: JSON.stringify({
        result: { kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' },
      }),
      stderr: 'Rejected OPERATION_UNKNOWN.',
    };
    const { calls, context } = recordingContext(result);
    const input = { scope: { kind: 'self', principalKind: 'agent', principalId: 'agent-1' } };
    const guessed = await invokeGuessed(context, {
      secret: 'agent-secret',
      operationId: 'authority.emergency.resume',
      input,
    });
    expect(guessed).toEqual({ result, rejection: { kind: 'rejected', code: 'OPERATION_UNKNOWN' } });
    expect(calls).toEqual([
      {
        args: [
          'invoke',
          'authority.emergency.resume',
          '--input',
          JSON.stringify(input),
          '--contract-version',
          '1',
          '--input-digest',
          'a'.repeat(64),
          '--output-digest',
          'b'.repeat(64),
          '--contract-digest',
          'c'.repeat(64),
        ],
        input: 'agent-secret\n',
      },
    ]);
  });

  it('reports no rejection when the guessed operation answers with a normalized result', async () => {
    const result = {
      status: 0,
      stdout: JSON.stringify({
        result: { kind: 'normalized-result', output: { kind: 'resumed' } },
      }),
      stderr: '',
    };
    const guessed = await invokeGuessed(recordingContext(result).context, {
      secret: 'agent-secret',
      operationId: 'authority.proposal-decision.approve',
      input: {},
    });
    expect(guessed).toEqual({ result, rejection: { kind: 'not-rejected' } });
  });

  it.each([
    { case: 'unparsable output', result: { status: 3, stdout: 'not json', stderr: '' } },
    { case: 'empty output', result: { status: 2, stdout: '', stderr: 'Rejected.' } },
  ])(
    'reports unparsed output, not an absent rejection, when the guessed operation answers with $case',
    async ({ result }) => {
      const guessed = await invokeGuessed(recordingContext(result).context, {
        secret: 'agent-secret',
        operationId: 'authority.proposal-decision.approve',
        input: {},
      });
      expect(guessed).toEqual({ result, rejection: { kind: 'unparsed' } });
    },
  );
});
