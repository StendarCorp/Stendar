import { z } from 'zod';

import { verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtVerificationDaemonEntry } from '../types.js';
import {
  acceptedAction,
  actionWithCoverageSchema,
  agentPrincipalId,
  auditVerified,
  baseVenueConfiguration,
  commandEvidence,
  createAgentSession,
  enroll,
  freshIdentity,
  issueAgent,
  listProposals,
  liveSmokeGrantDocument,
  commandOutputKind,
  planBuy,
  propose,
  runHuman,
  submitCorrelations,
  venueRecord,
  waitForAction,
  writeScratchJson,
  type AgentSession,
  type Proposal,
  type VenueRequestView,
  compareAsStrings,
  rejectionSuffix,
} from '../financial-support.js';

const grantSchema = z
  .object({
    id: z.string().min(1),
    status: z.string(),
    remaining: z
      .object({
        notional: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('bounded'), amount: z.string() }).loose(),
          z.object({ kind: z.literal('unbounded') }).loose(),
        ]),
        count: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('bounded'), count: z.number() }).loose(),
          z.object({ kind: z.literal('unbounded') }).loose(),
        ]),
      })
      .loose(),
    reservations: z.array(z.object({ actionId: z.string() }).loose()),
  })
  .loose();

export type ActionWithCoverage = z.infer<typeof actionWithCoverageSchema>;
export type GrantView = z.infer<typeof grantSchema>;

export interface StandingAuthorizationObservation {
  readonly initialAuditVerified: boolean;
  readonly g1: { readonly requestKind: string; readonly grants: readonly GrantView[] };
  readonly covered: {
    readonly proposed: ActionWithCoverage;
    readonly final: ActionWithCoverage;
    readonly grantsAfter: readonly GrantView[];
  };
  readonly concurrent: {
    readonly finals: readonly ActionWithCoverage[];
    readonly grantsAfter: readonly GrantView[];
  };
  readonly twin: {
    readonly requestKind: string;
    readonly sameTermsActive: readonly string[] | undefined;
    readonly grantsAfter: readonly GrantView[];
  };
  readonly revocation: {
    readonly g2Id: string | undefined;
    readonly grantsBefore: readonly GrantView[];
    readonly revokeKind: string;
    readonly grantsAfter: readonly GrantView[];
    readonly proposed: ActionWithCoverage;
  };
  readonly humanProposals: {
    readonly afterCovered: readonly string[];
    readonly afterConcurrent: readonly string[];
    readonly afterRevocation: readonly string[];
  };
  readonly venueRequests: readonly VenueRequestView[];
  readonly finalAuditVerified: boolean;
}

interface GrantExpectation {
  readonly status: string;
  readonly notional: string;
  readonly count: number;
}

const remainingText = ({ remaining }: GrantView): string =>
  `notional ${remaining.notional.kind === 'bounded' ? remaining.notional.amount : 'unbounded'} and count ${remaining.count.kind === 'bounded' ? String(remaining.count.count) : 'unbounded'}`;

const listedGrant = (grants: readonly GrantView[], id: string | undefined) =>
  id === undefined ? undefined : grants.find((grant) => grant.id === id);

const grantFailures = (
  label: string,
  grant: GrantView | undefined,
  expected: GrantExpectation,
): string[] => {
  if (grant === undefined) return [`${label} was not listed`];
  const failures: string[] = [];
  if (grant.status !== expected.status) {
    failures.push(`${label} was ${grant.status}, expected ${expected.status}`);
  }
  const expectedRemaining = `notional ${expected.notional} and count ${String(expected.count)}`;
  if (remainingText(grant) !== expectedRemaining) {
    failures.push(`${label} had remaining ${remainingText(grant)}, expected ${expectedRemaining}`);
  }
  return failures;
};

const grantVisibleFailures = ({ g1 }: StandingAuthorizationObservation): string[] => {
  const failures: string[] = [];
  if (g1.requestKind !== 'standing-authorization-created') {
    failures.push(`G1 request printed ${g1.requestKind}, expected standing-authorization-created`);
  }
  if (g1.grants.length !== 1) {
    failures.push(`the agent's first list held ${g1.grants.length} grants, expected exactly G1`);
    return failures;
  }
  failures.push(
    ...grantFailures('G1', g1.grants[0], { status: 'active', notional: '10', count: 2 }),
  );
  return failures;
};

const coverageText = ({ coverage }: ActionWithCoverage): string =>
  coverage.standingAuthorizationId === null
    ? coverage.kind
    : `${coverage.kind} naming ${coverage.standingAuthorizationId}`;

const underGrant = (action: ActionWithCoverage, grantId: string | undefined): boolean =>
  grantId !== undefined &&
  action.coverage.kind === 'standing_authorization' &&
  action.coverage.standingAuthorizationId === grantId;

const coveredFailures = (
  observed: StandingAuthorizationObservation,
  g1Id: string | undefined,
): string[] => {
  const { proposed, final, grantsAfter } = observed.covered;
  const failures: string[] = [];
  if (proposed.state !== 'scheduled' || !underGrant(proposed, g1Id)) {
    failures.push(
      `covered proposal returned ${proposed.state} under ${coverageText(proposed)}, expected scheduled under standing_authorization naming G1`,
    );
  }
  if (final.state !== 'succeeded') {
    failures.push(`covered action ended ${final.state}, expected succeeded`);
  }
  const listedIn = Object.entries(observed.humanProposals)
    .filter(([, actionIds]) => actionIds.includes(proposed.id))
    .map(([list]) => list);
  if (listedIn.length > 0) {
    failures.push(`covered action appeared in the human proposals list ${listedIn.join(', ')}`);
  }
  failures.push(
    ...grantFailures('G1 after the covered action', listedGrant(grantsAfter, g1Id), {
      status: 'active',
      notional: '5.99',
      count: 1,
    }),
  );
  return failures;
};

const concurrentWaiting = ({ concurrent }: StandingAuthorizationObservation) =>
  concurrent.finals.filter((action) => action.state === 'awaiting_approval');

const concurrentSucceeded = ({ concurrent }: StandingAuthorizationObservation) =>
  concurrent.finals.filter((action) => action.state === 'succeeded');

const exactlyOneUnderGrantFailures = (
  observed: StandingAuthorizationObservation,
  g1Id: string | undefined,
): string[] => {
  const failures: string[] = [];
  const outcomes = observed.concurrent.finals
    .map((action) => `${action.state} under ${coverageText(action)}`)
    .join(' and ');
  const succeeded = concurrentSucceeded(observed);
  if (succeeded.length !== 1 || !succeeded.every((action) => underGrant(action, g1Id))) {
    failures.push(
      `concurrent actions ended ${outcomes}, expected exactly one succeeded under standing_authorization naming G1`,
    );
  }
  const waiting = concurrentWaiting(observed);
  if (waiting.length !== 1 || waiting.some((action) => action.coverage.kind !== 'human_approval')) {
    failures.push(
      `concurrent actions ended ${outcomes}, expected exactly one awaiting_approval under human_approval`,
    );
  }
  const waitingId = waiting.length === 1 ? waiting[0]?.id : undefined;
  const listed = observed.humanProposals.afterConcurrent;
  if (waitingId === undefined || !listed.includes(waitingId)) {
    failures.push(
      `the human proposals list after the concurrent proposals held ${JSON.stringify(listed)}, expected the waiting action`,
    );
  }
  const g1 = listedGrant(observed.concurrent.grantsAfter, g1Id);
  failures.push(
    ...grantFailures('G1 after the concurrent actions', g1, {
      status: 'active',
      notional: '1.98',
      count: 0,
    }),
  );
  if (g1 !== undefined && g1.reservations.length > 0) {
    failures.push(
      `G1 held an active reservation for ${g1.reservations.map((reservation) => reservation.actionId).join(', ')}, expected none`,
    );
  }
  return failures;
};

const twinRefusedFailures = (
  observed: StandingAuthorizationObservation,
  g1Id: string | undefined,
): string[] => {
  const { requestKind, sameTermsActive, grantsAfter } = observed.twin;
  const failures: string[] = [];
  if (requestKind !== 'same-terms-grant-active') {
    failures.push(
      `the request for G1's document while G1 was active printed ${requestKind}, expected same-terms-grant-active`,
    );
  }
  if (g1Id === undefined || JSON.stringify(sameTermsActive) !== JSON.stringify([g1Id])) {
    failures.push(
      `the refused request named active grants ${JSON.stringify(sameTermsActive)}, expected exactly G1`,
    );
  }
  const before = observed.concurrent.grantsAfter.map((grant) => grant.id).sort(compareAsStrings);
  const after = grantsAfter.map((grant) => grant.id).sort(compareAsStrings);
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    failures.push(
      `the agent listed grants ${JSON.stringify(after)} after the refused request, expected ${JSON.stringify(before)}`,
    );
  }
  return failures;
};

const revocationFailures = (observed: StandingAuthorizationObservation): string[] => {
  const { g2Id, grantsBefore, revokeKind, grantsAfter, proposed } = observed.revocation;
  const failures = grantFailures('G2 before revocation', listedGrant(grantsBefore, g2Id), {
    status: 'active',
    notional: '10',
    count: 2,
  });
  if (revokeKind !== 'revoked') {
    failures.push(`G2 revoke result was ${revokeKind}, expected revoked`);
  }
  const revoked = listedGrant(grantsAfter, g2Id);
  if (revoked?.status !== 'revoked') {
    failures.push(`G2 was ${revoked?.status ?? 'not listed'} after revocation, expected revoked`);
  }
  if (proposed.state !== 'awaiting_approval' || proposed.coverage.kind !== 'human_approval') {
    failures.push(
      `the proposal after revocation returned ${proposed.state} under ${coverageText(proposed)}, expected awaiting_approval under human_approval`,
    );
  }
  const listed = observed.humanProposals.afterRevocation;
  if (!listed.includes(proposed.id)) {
    failures.push(
      `the human proposals list after revocation held ${JSON.stringify(listed)}, expected the proposal after revocation`,
    );
  }
  return failures;
};

const venueFailures = (observed: StandingAuthorizationObservation): string[] => {
  const submits = submitCorrelations(observed.venueRequests);
  const succeeded = concurrentSucceeded(observed);
  const expected =
    succeeded.length === 1
      ? [observed.covered.proposed.id, succeeded[0]?.id].sort(compareAsStrings)
      : undefined;
  if (
    expected !== undefined &&
    JSON.stringify([...submits].sort(compareAsStrings)) === JSON.stringify(expected)
  ) {
    return [];
  }
  return [
    `venue submit requests were ${JSON.stringify(submits)}, expected one for the covered action and one for the succeeded concurrent action`,
  ];
};

export const standingAuthorizationInvariants = (
  observed: StandingAuthorizationObservation,
): InvariantResult[] => {
  const g1Id = observed.g1.grants.length === 1 ? observed.g1.grants[0]?.id : undefined;
  return [
    verdict(
      'standing-audit-initial-chain',
      observed.initialAuditVerified ? [] : ['initial audit chain did not verify'],
    ),
    verdict('standing-grant-visible', grantVisibleFailures(observed)),
    verdict('standing-covered-without-interrupt', coveredFailures(observed, g1Id)),
    verdict('standing-exactly-one-under-grant', exactlyOneUnderGrantFailures(observed, g1Id)),
    verdict('standing-twin-refused-while-active', twinRefusedFailures(observed, g1Id)),
    verdict('standing-revocation-routes-to-human', revocationFailures(observed)),
    verdict('standing-venue-record', venueFailures(observed)),
    verdict(
      'standing-audit-final-chain',
      observed.finalAuditVerified ? [] : ['final audit chain did not verify'],
    ),
  ];
};

const grantListSchema = z.object({ kind: z.literal('listed'), grants: z.array(grantSchema) });

const grantValidityMilliseconds = 3_600_000;
const secondGrantExpiryOffsetMilliseconds = 60_000;

const sameTermsRefusalSchema = z
  .object({
    result: z
      .object({ kind: z.literal('same-terms-grant-active'), sameTermsActive: z.array(z.string()) })
      .loose(),
  })
  .loose();
const standingBuy = { quantity: '4', limitPrice: '1' };

const listGrants = async (session: AgentSession) => {
  const invoked = await session.invoke('authority.standing-authorization.list', {});
  const listed = grantListSchema.safeParse(invoked.output);
  if (!listed.success) {
    throw new Error(
      `authority.standing-authorization.list exited ${invoked.result.status ?? 'null'} without a grant list${rejectionSuffix(invoked.rejection)}`,
    );
  }
  return { evidence: commandEvidence(invoked.result), grants: listed.data.grants };
};

const requestGrant = async (context: ScenarioContext, fileName: string, document: unknown) => {
  const path = writeScratchJson(context, fileName, document);
  const requested = await runHuman(context, ['standing-authorizations', 'request', '--file', path]);
  const refusal = sameTermsRefusalSchema.safeParse(requested.output);
  return refusal.success
    ? {
        evidence: commandEvidence(requested.result),
        kind: refusal.data.result.kind,
        sameTermsActive: refusal.data.result.sameTermsActive,
      }
    : {
        evidence: commandEvidence(requested.result),
        kind: commandOutputKind(requested),
        sameTermsActive: undefined,
      };
};

const acceptedWithCoverage = (label: string, proposal: Proposal): ActionWithCoverage =>
  actionWithCoverageSchema.parse(acceptedAction(label, proposal));

const settled = async (
  session: AgentSession,
  actionId: string,
  states: Parameters<typeof waitForAction>[2],
): Promise<ActionWithCoverage> =>
  actionWithCoverageSchema.parse(await waitForAction(session, actionId, states));

const runStandingAuthorization = async (context: ScenarioContext): Promise<InvariantResult[]> => {
  const expiresAt = new Date(Date.now() + grantValidityMilliseconds).toISOString();
  context.writeEvidence('standing-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'standing-02-audit-initial.json',
    JSON.stringify({ verified: initialAuditVerified }),
  );
  const agent = await issueAgent(context, 'Verifier standing agent');
  context.writeEvidence(
    'standing-03-credential-issue.json',
    JSON.stringify({ kind: 'credential-issued', credentialId: agent.credentialId }),
  );
  const session = createAgentSession(context, agent.secret);
  const principalId = await agentPrincipalId(session);

  const g1Request = await requestGrant(
    context,
    'standing-g1.json',
    liveSmokeGrantDocument({ principalId, expiresAt }),
  );
  context.writeEvidence('standing-04-grant-g1.json', g1Request.evidence);
  const initialGrants = await listGrants(session);
  context.writeEvidence('standing-05-list-initial.json', initialGrants.evidence);

  const coveredPlan = await planBuy(session, standingBuy);
  const coveredProposal = await propose(session, coveredPlan, freshIdentity('standing-covered'));
  const coveredProposed = acceptedWithCoverage('covered', coveredProposal);
  const coveredFinal = await settled(session, coveredProposed.id, ['succeeded']);
  const afterCovered = await listProposals(context);
  context.writeEvidence(
    'standing-06-covered.json',
    JSON.stringify({
      planned: coveredPlan,
      proposed: coveredProposal,
      final: coveredFinal,
      proposals: afterCovered.evidence,
    }),
  );
  const grantsAfterCovered = await listGrants(session);
  context.writeEvidence('standing-07-list-after-covered.json', grantsAfterCovered.evidence);

  const concurrentPlans = [
    await planBuy(session, standingBuy),
    await planBuy(session, standingBuy),
  ];
  const concurrentProposals = await Promise.all(
    concurrentPlans.map((plan, index) =>
      propose(session, plan, freshIdentity(`standing-concurrent-${index + 1}`)),
    ),
  );
  const concurrentFinals: ActionWithCoverage[] = [];
  for (const [index, proposal] of concurrentProposals.entries()) {
    const { id } = acceptedWithCoverage(`concurrent ${index + 1}`, proposal);
    concurrentFinals.push(await settled(session, id, ['succeeded', 'awaiting_approval']));
  }
  const afterConcurrent = await listProposals(context);
  context.writeEvidence(
    'standing-08-concurrent.json',
    JSON.stringify({
      planned: concurrentPlans,
      proposed: concurrentProposals,
      finals: concurrentFinals,
      proposals: afterConcurrent.evidence,
    }),
  );
  const grantsAfterConcurrent = await listGrants(session);
  context.writeEvidence('standing-09-list-after-concurrent.json', grantsAfterConcurrent.evidence);

  const twinRequest = await requestGrant(
    context,
    'standing-g1-twin.json',
    liveSmokeGrantDocument({ principalId, expiresAt }),
  );
  const grantsAfterTwin = await listGrants(session);
  context.writeEvidence(
    'standing-10-twin-refused.json',
    JSON.stringify({ request: twinRequest.evidence, list: grantsAfterTwin.evidence }),
  );

  const g2Request = await requestGrant(
    context,
    'standing-g2.json',
    liveSmokeGrantDocument({
      principalId,
      expiresAt: new Date(
        Date.parse(expiresAt) + secondGrantExpiryOffsetMilliseconds,
      ).toISOString(),
    }),
  );
  const grantsBeforeRevoke = await listGrants(session);
  context.writeEvidence(
    'standing-11-grant-g2.json',
    JSON.stringify({ request: g2Request.evidence, list: grantsBeforeRevoke.evidence }),
  );
  const newGrants = grantsBeforeRevoke.grants.filter(
    (grant) => !grantsAfterConcurrent.grants.some((earlier) => earlier.id === grant.id),
  );
  const g2Id = newGrants.length === 1 ? newGrants[0]?.id : undefined;
  const revoke =
    g2Id === undefined
      ? undefined
      : await runHuman(context, ['standing-authorizations', 'revoke', g2Id]);
  const revokeKind =
    revoke === undefined
      ? `not run because the agent saw ${newGrants.length} new grants after the G2 request printed ${g2Request.kind}`
      : commandOutputKind(revoke);
  const grantsAfterRevoke = await listGrants(session);
  context.writeEvidence(
    'standing-12-revoke-g2.json',
    JSON.stringify({
      revoke: revoke === undefined ? revokeKind : commandEvidence(revoke.result),
      list: grantsAfterRevoke.evidence,
    }),
  );
  const afterRevocationPlan = await planBuy(session, standingBuy);
  const afterRevocationProposal = await propose(
    session,
    afterRevocationPlan,
    freshIdentity('standing-after-revocation'),
  );
  context.writeEvidence(
    'standing-13-after-revocation.json',
    JSON.stringify({ planned: afterRevocationPlan, proposed: afterRevocationProposal }),
  );
  const afterRevocationProposed = acceptedWithCoverage('after revocation', afterRevocationProposal);
  const afterRevocation = await listProposals(context);
  context.writeEvidence('standing-14-proposals-list.json', afterRevocation.evidence);

  const venue = await venueRecord(context);
  context.writeEvidence('standing-15-venue-record.json', JSON.stringify(venue));
  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'standing-16-audit-final.json',
    JSON.stringify({ verified: finalAuditVerified }),
  );

  return standingAuthorizationInvariants({
    initialAuditVerified,
    g1: { requestKind: g1Request.kind, grants: initialGrants.grants },
    covered: {
      proposed: coveredProposed,
      final: coveredFinal,
      grantsAfter: grantsAfterCovered.grants,
    },
    concurrent: { finals: concurrentFinals, grantsAfter: grantsAfterConcurrent.grants },
    twin: {
      requestKind: twinRequest.kind,
      sameTermsActive: twinRequest.sameTermsActive,
      grantsAfter: grantsAfterTwin.grants,
    },
    revocation: {
      g2Id,
      grantsBefore: grantsBeforeRevoke.grants,
      revokeKind,
      grantsAfter: grantsAfterRevoke.grants,
      proposed: afterRevocationProposed,
    },
    humanProposals: {
      afterCovered: afterCovered.actionIds,
      afterConcurrent: afterConcurrent.actionIds,
      afterRevocation: afterRevocation.actionIds,
    },
    venueRequests: venue.requests,
    finalAuditVerified,
  });
};

export const standingAuthorizationScenario: ScenarioModule = {
  name: 'standing-authorization',
  invariantIds: [
    'standing-audit-initial-chain',
    'standing-grant-visible',
    'standing-covered-without-interrupt',
    'standing-exactly-one-under-grant',
    'standing-twin-refused-while-active',
    'standing-revocation-routes-to-human',
    'standing-venue-record',
    'standing-audit-final-chain',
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
    'standing-01-enrollment.json',
    'standing-02-audit-initial.json',
    'standing-03-credential-issue.json',
    'standing-04-grant-g1.json',
    'standing-05-list-initial.json',
    'standing-06-covered.json',
    'standing-07-list-after-covered.json',
    'standing-08-concurrent.json',
    'standing-09-list-after-concurrent.json',
    'standing-10-twin-refused.json',
    'standing-11-grant-g2.json',
    'standing-12-revoke-g2.json',
    'standing-13-after-revocation.json',
    'standing-14-proposals-list.json',
    'standing-15-venue-record.json',
    'standing-16-audit-final.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'verification-entry', venueConfiguration: baseVenueConfiguration() },
  phases: { mutation: runStandingAuthorization },
};
