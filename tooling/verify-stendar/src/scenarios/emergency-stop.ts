import { z } from 'zod';

import { unparsed, verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtVerificationDaemonEntry } from '../types.js';
import {
  agentPrincipalId,
  auditEventTypes,
  auditVerified,
  baseVenueConfiguration,
  commandEvidence,
  createAgentSession,
  enroll,
  freshIdentity,
  invokeGuessed,
  issueAgent,
  listProposals,
  occurrences,
  commandOutputKind,
  rejectionText,
  proposeAcceptedBuy,
  proposeBuyDetail,
  readActionDetail,
  runHuman,
  submitCorrelations,
  venueRecord,
  type ActionDetail,
  type ProposedDetail,
  type AgentInvocation,
  type VenueRequestView,
  unknownOperation,
  type Rejection,
} from '../financial-support.js';

export interface EmergencyStopObservation {
  readonly initialAuditVerified: boolean;
  readonly principalId: string;
  readonly p1: {
    readonly proposed: ActionDetail;
    readonly afterStop: ActionDetail;
    readonly afterResume: ActionDetail;
  };
  readonly stop: {
    readonly kind: string;
    readonly scopeKey: string | null;
    readonly cancelledActionIds: readonly string[] | null;
  };
  readonly p2: { readonly proposed: ProposedDetail; readonly read: ActionDetail | null };
  readonly agentResumeRejection: Rejection;
  readonly human: {
    readonly authority: {
      readonly kind: string;
      readonly capability: string | typeof unparsed | null;
    };
    readonly resumeKind: string;
    readonly list: { readonly kind: string; readonly restrictionScopeKeys: readonly string[] };
  };
  readonly p3: { readonly proposed: ProposedDetail; readonly listedActionIds: readonly string[] };
  readonly revocation: { readonly revokeKind: string; readonly resumeAfterKind: string };
  readonly venueRequests: readonly VenueRequestView[];
  readonly eventTypes: readonly string[];
  readonly finalAuditVerified: boolean;
}

const selfScopeKey = (principalId: string): string => `self:agent:${principalId}`;

const stopBlockerCode = 'EMERGENCY_STOP';
const stopBlockerMessage = (principalId: string): string =>
  `emergency stop at ${selfScopeKey(principalId)} is active`;

const actionText = (action: ActionDetail): string =>
  `${action.state} with cause ${action.terminalCause ?? 'none'}`;

const blockerText = (action: ActionDetail): string =>
  action.blocker === null
    ? 'no blocker'
    : `blocker ${action.blocker.code} "${action.blocker.message}"`;

const cancelledByStopFailures = (label: string, action: ActionDetail): string[] =>
  action.state === 'cancelled' && action.terminalCause === 'emergency_stop'
    ? []
    : [`${label} read ${actionText(action)}, expected cancelled with cause emergency_stop`];

const selfStopFailures = (observed: EmergencyStopObservation): string[] => {
  const { proposed, afterStop } = observed.p1;
  const { stop } = observed;
  const failures: string[] = [];
  if (proposed.state !== 'awaiting_approval') {
    failures.push(`P1 was ${proposed.state} at proposal, expected awaiting_approval`);
  }
  const expectedKey = selfScopeKey(observed.principalId);
  if (stop.kind !== 'stopped' || stop.scopeKey !== expectedKey) {
    failures.push(
      `self-stop returned ${stop.kind} at ${stop.scopeKey ?? 'no scope'}, expected stopped at ${expectedKey}`,
    );
  }
  if (JSON.stringify(stop.cancelledActionIds) !== JSON.stringify([proposed.id])) {
    failures.push(
      `self-stop cancelled ${JSON.stringify(stop.cancelledActionIds)}, expected exactly P1 ${proposed.id}`,
    );
  }
  failures.push(...cancelledByStopFailures('P1 after the stop', afterStop));
  return failures;
};

const deniedByStopFailures = (
  label: string,
  action: ActionDetail,
  principalId: string,
): string[] => {
  const expectedMessage = stopBlockerMessage(principalId);
  return action.state === 'denied' &&
    action.terminalCause === 'emergency_stop' &&
    action.blocker?.code === stopBlockerCode &&
    action.blocker.message === expectedMessage
    ? []
    : [
        `${label} was ${actionText(action)} and ${blockerText(action)}, expected denied with cause emergency_stop and blocker ${stopBlockerCode} "${expectedMessage}"`,
      ];
};

const newProposalDeniedFailures = ({ p2, principalId }: EmergencyStopObservation): string[] => {
  if (p2.proposed.kind === 'rejected') {
    return [
      `P2 proposal was rejected with reason ${p2.proposed.reason}, expected accepted with state denied`,
    ];
  }
  return [
    ...deniedByStopFailures('P2 at proposal', p2.proposed.action, principalId),
    ...(p2.read === null
      ? ['P2 was not read']
      : deniedByStopFailures('P2 on read', p2.read, principalId)),
  ];
};

const agentResumeFailures = ({ agentResumeRejection }: EmergencyStopObservation): string[] =>
  unknownOperation(agentResumeRejection)
    ? []
    : [`agent resume returned ${rejectionText(agentResumeRejection)}, expected OPERATION_UNKNOWN`];

const humanResumeFailures = ({ human, eventTypes }: EmergencyStopObservation): string[] => {
  const failures: string[] = [];
  if (
    human.authority.kind !== 'emergency-authority-granted' ||
    human.authority.capability !== 'resume'
  ) {
    failures.push(
      `emergency authority printed ${human.authority.kind} for ${String(human.authority.capability ?? 'no capability')}, expected emergency-authority-granted for resume`,
    );
  }
  if (human.resumeKind !== 'resumed') {
    failures.push(`emergency resume printed ${human.resumeKind}, expected resumed`);
  }
  if (human.list.kind !== 'emergency' || human.list.restrictionScopeKeys.length > 0) {
    failures.push(
      `emergency list printed ${human.list.kind} with active restrictions ${JSON.stringify(human.list.restrictionScopeKeys)}, expected emergency with none`,
    );
  }
  for (const eventType of ['authority.emergency.stopped', 'authority.emergency.resume']) {
    const count = occurrences(eventTypes, eventType);
    if (count !== 1) failures.push(`audit held ${eventType} ${count} times, expected 1`);
  }
  return failures;
};

const revivesNothingFailures = (observed: EmergencyStopObservation): string[] => {
  const { proposed, listedActionIds } = observed.p3;
  const failures = cancelledByStopFailures('P1 after the resume', observed.p1.afterResume);
  if (proposed.kind === 'rejected') {
    failures.push(
      `P3 proposal was rejected with reason ${proposed.reason}, expected accepted awaiting_approval`,
    );
  } else {
    if (proposed.action.state !== 'awaiting_approval') {
      failures.push(
        `P3 was ${actionText(proposed.action)} at proposal, expected awaiting_approval`,
      );
    }
    if (!listedActionIds.includes(proposed.action.id)) {
      failures.push(
        `the human proposals list held ${JSON.stringify(listedActionIds)}, expected P3 ${proposed.action.id}`,
      );
    }
  }
  const submits = submitCorrelations(observed.venueRequests);
  if (submits.length > 0) {
    failures.push(`venue held submit requests for ${JSON.stringify(submits)}, expected none`);
  }
  return failures;
};

const revokedAuthorityFailures = ({
  revocation,
  eventTypes,
}: EmergencyStopObservation): string[] => {
  const failures: string[] = [];
  if (revocation.revokeKind !== 'revoked') {
    failures.push(`emergency revoke-authority printed ${revocation.revokeKind}, expected revoked`);
  }
  if (revocation.resumeAfterKind !== 'forbidden') {
    failures.push(
      `emergency resume after the revocation printed ${revocation.resumeAfterKind}, expected forbidden`,
    );
  }
  const count = occurrences(eventTypes, 'authority.emergency.grant.revoke');
  if (count !== 1) {
    failures.push(`audit held authority.emergency.grant.revoke ${count} times, expected 1`);
  }
  return failures;
};

export const emergencyStopInvariants = (observed: EmergencyStopObservation): InvariantResult[] => [
  verdict(
    'emergency-audit-initial-chain',
    observed.initialAuditVerified ? [] : ['initial audit chain did not verify'],
  ),
  verdict('emergency-self-stop-cancels-pending', selfStopFailures(observed)),
  verdict('emergency-new-proposal-denied', newProposalDeniedFailures(observed)),
  verdict('emergency-agent-cannot-resume', agentResumeFailures(observed)),
  verdict('emergency-human-resumes', humanResumeFailures(observed)),
  verdict('emergency-resume-revives-nothing', revivesNothingFailures(observed)),
  verdict('emergency-revoked-authority-cannot-resume', revokedAuthorityFailures(observed)),
  verdict(
    'emergency-audit-final-chain',
    observed.finalAuditVerified ? [] : ['final audit chain did not verify'],
  ),
];

const emergencyBuy = { quantity: '4', limitPrice: '1' };

const stopOutputSchema = z.object({
  kind: z.literal('stopped'),
  scopeKey: z.string(),
  cancelledActionIds: z.array(z.string()).nullable(),
});
const authorityOutputSchema = z.object({
  kind: z.string(),
  capability: z.string().optional(),
});
const emergencyListSchema = z.object({
  kind: z.literal('emergency'),
  restrictions: z.array(z.object({ scopeKey: z.string() }).loose()),
});

const stopView = (invoked: AgentInvocation): EmergencyStopObservation['stop'] => {
  const parsed = stopOutputSchema.safeParse(invoked.output);
  if (parsed.success) return parsed.data;
  return {
    kind:
      invoked.rejection.kind === 'not-rejected'
        ? commandOutputKind(invoked)
        : rejectionText(invoked.rejection),
    scopeKey: null,
    cancelledActionIds: null,
  };
};

const refusalSchema = z
  .object({ requestId: z.string(), result: z.object({ kind: z.string() }).loose() })
  .loose();

const refusalKind = (command: Awaited<ReturnType<typeof runHuman>>): string => {
  const refusal = refusalSchema.safeParse(command.output);
  return refusal.success ? refusal.data.result.kind : commandOutputKind(command);
};

const runEmergencyStop = async (context: ScenarioContext): Promise<InvariantResult[]> => {
  context.writeEvidence('emergency-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'emergency-02-audit-initial.json',
    JSON.stringify({ verified: initialAuditVerified }),
  );
  const agent = await issueAgent(context, 'Verifier emergency agent');
  context.writeEvidence(
    'emergency-03-credential-issue.json',
    JSON.stringify({ kind: 'credential-issued', credentialId: agent.credentialId }),
  );
  const session = createAgentSession(context, agent.secret);
  const principalId = await agentPrincipalId(session);
  const scope = { kind: 'self', principalKind: 'agent', principalId };
  const scopeText = selfScopeKey(principalId);

  const p1 = await proposeAcceptedBuy(session, {
    terms: emergencyBuy,
    label: 'P1',
    idempotencyPrefix: 'emergency-p1',
  });
  context.writeEvidence(
    'emergency-04-pending-proposal.json',
    JSON.stringify({ planned: p1.planned, proposed: p1.proposal }),
  );
  const stopIdentity = freshIdentity('emergency-stop');
  const stopped = await session.invoke(
    'authority.emergency.stop',
    { idempotencyKey: stopIdentity.idempotencyKey, callerRequestId: stopIdentity.requestId, scope },
    stopIdentity,
  );
  context.writeEvidence('emergency-05-self-stop.json', commandEvidence(stopped.result));
  const p1AfterStop = await readActionDetail(session, p1.action.id);
  context.writeEvidence('emergency-06-cancelled-read.json', JSON.stringify(p1AfterStop));

  const p2 = await proposeBuyDetail(session, {
    terms: emergencyBuy,
    idempotencyPrefix: 'emergency-p2',
  });
  const p2Read =
    p2.proposed.kind === 'accepted' ? await readActionDetail(session, p2.proposed.action.id) : null;
  context.writeEvidence(
    'emergency-07-denied-proposal.json',
    JSON.stringify({ planned: p2.planned, proposed: p2.proposal, read: p2Read }),
  );

  const resumeIdentity = freshIdentity('emergency-agent-resume');
  const agentResume = await invokeGuessed(context, {
    secret: agent.secret,
    operationId: 'authority.emergency.resume',
    input: {
      idempotencyKey: resumeIdentity.idempotencyKey,
      callerRequestId: resumeIdentity.requestId,
      scope,
    },
  });
  context.writeEvidence('emergency-08-agent-resume.json', commandEvidence(agentResume.result));

  const authority = await runHuman(context, [
    'emergency',
    'authority',
    '--capability',
    'resume',
    '--scope',
    scopeText,
  ]);
  context.writeEvidence('emergency-09-resume-authority.json', commandEvidence(authority.result));
  const resumed = await runHuman(context, ['emergency', 'resume', '--scope', scopeText]);
  context.writeEvidence('emergency-10-human-resume.json', commandEvidence(resumed.result));
  const listed = await runHuman(context, ['emergency', 'list']);
  context.writeEvidence('emergency-11-emergency-list.json', commandEvidence(listed.result));
  const restrictions = emergencyListSchema.safeParse(listed.output);
  const parsedAuthority = authorityOutputSchema.safeParse(authority.output);

  const p1AfterResume = await readActionDetail(session, p1.action.id);
  const p3 = await proposeBuyDetail(session, {
    terms: emergencyBuy,
    idempotencyPrefix: 'emergency-p3',
  });
  context.writeEvidence(
    'emergency-12-after-resume.json',
    JSON.stringify({ p1: p1AfterResume, planned: p3.planned, proposed: p3.proposal }),
  );
  const proposals = await listProposals(context);
  context.writeEvidence('emergency-13-proposals-list.json', proposals.evidence);

  const venue = await venueRecord(context);
  context.writeEvidence('emergency-14-venue-record.json', JSON.stringify(venue));
  const revoked = await runHuman(context, [
    'emergency',
    'revoke-authority',
    '--capability',
    'resume',
    '--scope',
    scopeText,
  ]);
  context.writeEvidence('emergency-15-revoke-authority.json', commandEvidence(revoked.result));
  const resumedAfterRevoke = await runHuman(context, ['emergency', 'resume', '--scope', scopeText]);
  context.writeEvidence(
    'emergency-16-resume-after-revoke.json',
    commandEvidence(resumedAfterRevoke.result),
  );
  const eventTypes = await auditEventTypes(context);
  context.writeEvidence('emergency-17-audit-event-types.json', JSON.stringify(eventTypes));
  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'emergency-18-audit-final.json',
    JSON.stringify({ verified: finalAuditVerified }),
  );

  return emergencyStopInvariants({
    initialAuditVerified,
    principalId,
    p1: { proposed: p1.action, afterStop: p1AfterStop, afterResume: p1AfterResume },
    stop: stopView(stopped),
    p2: { proposed: p2.proposed, read: p2Read },
    agentResumeRejection: agentResume.rejection,
    human: {
      authority: {
        kind: commandOutputKind(authority),
        capability: parsedAuthority.success ? (parsedAuthority.data.capability ?? null) : unparsed,
      },
      resumeKind: commandOutputKind(resumed),
      list: restrictions.success
        ? {
            kind: restrictions.data.kind,
            restrictionScopeKeys: restrictions.data.restrictions.map(
              (restriction) => restriction.scopeKey,
            ),
          }
        : {
            kind: `${commandOutputKind(listed)} without a restriction list`,
            restrictionScopeKeys: [],
          },
    },
    p3: { proposed: p3.proposed, listedActionIds: proposals.actionIds },
    revocation: {
      revokeKind: commandOutputKind(revoked),
      resumeAfterKind: refusalKind(resumedAfterRevoke),
    },
    venueRequests: venue.requests,
    eventTypes,
    finalAuditVerified,
  });
};

export const emergencyStopScenario: ScenarioModule = {
  name: 'emergency-stop',
  invariantIds: [
    'emergency-audit-initial-chain',
    'emergency-self-stop-cancels-pending',
    'emergency-new-proposal-denied',
    'emergency-agent-cannot-resume',
    'emergency-human-resumes',
    'emergency-resume-revives-nothing',
    'emergency-revoked-authority-cannot-resume',
    'emergency-audit-final-chain',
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
    'emergency-01-enrollment.json',
    'emergency-02-audit-initial.json',
    'emergency-03-credential-issue.json',
    'emergency-04-pending-proposal.json',
    'emergency-05-self-stop.json',
    'emergency-06-cancelled-read.json',
    'emergency-07-denied-proposal.json',
    'emergency-08-agent-resume.json',
    'emergency-09-resume-authority.json',
    'emergency-10-human-resume.json',
    'emergency-11-emergency-list.json',
    'emergency-12-after-resume.json',
    'emergency-13-proposals-list.json',
    'emergency-14-venue-record.json',
    'emergency-15-revoke-authority.json',
    'emergency-16-resume-after-revoke.json',
    'emergency-17-audit-event-types.json',
    'emergency-18-audit-final.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'verification-entry', venueConfiguration: baseVenueConfiguration() },
  phases: { mutation: runEmergencyStop },
};
