import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { posixCommand } from '@stendar/control/contracts/shell-words';

import { unparsed, verdict } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import {
  agentPrincipalId,
  auditEventTypes,
  auditVerified,
  baseVenueConfiguration,
  commandEvidence,
  createAgentSession,
  enroll,
  exportedAudit,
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

interface EmergencyRefusal {
  readonly status: number | null;
  readonly kind: string;
  readonly stderr: string;
}

export interface EmergencyStopObservation {
  readonly initialAuditVerified: boolean;
  readonly principalId: string;
  readonly freshOwner: { readonly stop: EmergencyRefusal; readonly resume: EmergencyRefusal };
  readonly p1: {
    readonly proposed: ActionDetail;
    readonly afterStop: ActionDetail;
    readonly afterResume: ActionDetail;
  };
  readonly stop: {
    readonly kind: string;
    readonly restrictionId: string | null;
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
    readonly resume: {
      readonly kind: string;
      readonly liftedRestrictionIds: readonly string[];
      readonly liftedRestrictionCount: number;
    };
    readonly list: { readonly kind: string; readonly restrictionScopeKeys: readonly string[] };
  };
  readonly exported: {
    readonly stops: readonly { readonly restrictionId: string; readonly scopeKey: string }[];
    readonly resumes: readonly {
      readonly scopeKey: string;
      readonly liftedRestrictionIds: readonly string[];
      readonly liftedRestrictionCount: number;
    }[];
  };
  readonly p3: { readonly proposed: ProposedDetail; readonly listedActionIds: readonly string[] };
  readonly revocation: { readonly revokeKind: string; readonly resumeAfterKind: string };
  readonly globalStop: {
    readonly authority: {
      readonly kind: string;
      readonly capability: string | typeof unparsed | null;
    };
    readonly stop: { readonly kind: string; readonly scopeKey: string | null };
    readonly list: { readonly kind: string; readonly restrictionScopeKeys: readonly string[] };
  };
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

const humanResumeFailures = ({
  human,
  stop,
  eventTypes,
  exported,
  principalId,
}: EmergencyStopObservation): string[] => {
  const failures: string[] = [];
  if (
    human.authority.kind !== 'emergency-authority-granted' ||
    human.authority.capability !== 'resume'
  ) {
    failures.push(
      `emergency authority printed ${human.authority.kind} for ${String(human.authority.capability ?? 'no capability')}, expected emergency-authority-granted for resume`,
    );
  }
  if (human.resume.kind !== 'resumed') {
    failures.push(`emergency resume printed ${human.resume.kind}, expected resumed`);
  }
  if (
    human.resume.liftedRestrictionCount !== 1 ||
    human.resume.liftedRestrictionIds.join() !== stop.restrictionId
  ) {
    failures.push(
      `emergency resume named ${String(human.resume.liftedRestrictionCount)} lifted stops ${JSON.stringify(human.resume.liftedRestrictionIds)}, expected only the self-stop ${String(stop.restrictionId)}`,
    );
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
  const scopeKey = selfScopeKey(principalId);
  const { liftedRestrictionIds, liftedRestrictionCount } = human.resume;
  const expectedResumes = [{ scopeKey, liftedRestrictionIds, liftedRestrictionCount }];
  if (!isDeepStrictEqual(exported.resumes, expectedResumes)) {
    failures.push(
      `audit export held the resumes ${JSON.stringify(exported.resumes)}, expected what the command printed ${JSON.stringify(expectedResumes)}`,
    );
  }
  const exportedStops = exported.stops.filter((exportedStop) => exportedStop.scopeKey === scopeKey);
  if (exportedStops.map(({ restrictionId }) => restrictionId).join() !== stop.restrictionId) {
    failures.push(
      `audit export held the stops ${JSON.stringify(exportedStops)} at ${scopeKey}, expected only ${String(stop.restrictionId)}`,
    );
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

const resumeAuthorityCommand = (scope: string): string =>
  posixCommand(['stendar', 'emergency', 'authority', '--capability', 'resume', '--scope', scope]);

const refusalNamesNextStep = (
  label: string,
  refusal: EmergencyRefusal,
  nextStep: string,
): string[] => {
  const failures: string[] = [];
  if (refusal.status !== 2 || refusal.kind !== 'forbidden') {
    failures.push(
      `${label} printed ${refusal.kind} with exit ${String(refusal.status)}, expected forbidden with exit 2`,
    );
  }
  if (!refusal.stderr.includes(nextStep)) {
    failures.push(
      `${label} wrote ${JSON.stringify(refusal.stderr)} to stderr, expected it to name ${nextStep}`,
    );
  }
  return failures;
};

const freshOwnerFailures = ({ freshOwner, principalId }: EmergencyStopObservation): string[] => [
  ...refusalNamesNextStep(
    'the first global stop',
    freshOwner.stop,
    'stendar emergency authority --capability stop --scope global',
  ),
  ...refusalNamesNextStep(
    'the first human resume',
    freshOwner.resume,
    resumeAuthorityCommand(selfScopeKey(principalId)),
  ),
];

const globalStopFailures = ({ globalStop }: EmergencyStopObservation): string[] => {
  const failures: string[] = [];
  if (
    globalStop.authority.kind !== 'emergency-authority-granted' ||
    globalStop.authority.capability !== 'stop'
  ) {
    failures.push(
      `emergency authority printed ${globalStop.authority.kind} for ${String(globalStop.authority.capability ?? 'no capability')}, expected emergency-authority-granted for stop`,
    );
  }
  if (globalStop.stop.kind !== 'stopped' || globalStop.stop.scopeKey !== 'global') {
    failures.push(
      `emergency stop at global printed ${globalStop.stop.kind} at ${globalStop.stop.scopeKey ?? 'no scope'}, expected stopped at global`,
    );
  }
  if (
    globalStop.list.kind !== 'emergency' ||
    !globalStop.list.restrictionScopeKeys.includes('global')
  ) {
    failures.push(
      `emergency list after the global stop printed ${globalStop.list.kind} with active restrictions ${JSON.stringify(globalStop.list.restrictionScopeKeys)}, expected global among them`,
    );
  }
  return failures;
};

export const emergencyStopInvariants = (observed: EmergencyStopObservation): InvariantResult[] => [
  verdict(
    'emergency-audit-initial-chain',
    observed.initialAuditVerified ? [] : ['initial audit chain did not verify'],
  ),
  verdict('emergency-fresh-owner-refusal-names-next-step', freshOwnerFailures(observed)),
  verdict('emergency-self-stop-cancels-pending', selfStopFailures(observed)),
  verdict('emergency-new-proposal-denied', newProposalDeniedFailures(observed)),
  verdict('emergency-agent-cannot-resume', agentResumeFailures(observed)),
  verdict('emergency-human-resumes', humanResumeFailures(observed)),
  verdict('emergency-resume-revives-nothing', revivesNothingFailures(observed)),
  verdict('emergency-revoked-authority-cannot-resume', revokedAuthorityFailures(observed)),
  verdict('emergency-authorized-owner-stops-globally', globalStopFailures(observed)),
  verdict(
    'emergency-audit-final-chain',
    observed.finalAuditVerified ? [] : ['final audit chain did not verify'],
  ),
];

const emergencyBuy = { quantity: '4', limitPrice: '1' };

const stopOutputSchema = z.object({
  kind: z.literal('stopped'),
  scopeKey: z.string(),
  restrictionId: z.string(),
  cancelledActionIds: z.array(z.string()).nullable(),
});
const resumeOutputSchema = z.object({
  kind: z.literal('resumed'),
  liftedRestrictionIds: z.array(z.string()),
  liftedRestrictionCount: z.number(),
});
const exportedStopSchema = z.object({ restrictionId: z.string(), scopeKey: z.string() });
const exportedResumeSchema = z.object({
  scopeKey: z.string(),
  liftedRestrictionIds: z.array(z.string()),
  liftedRestrictionCount: z.number(),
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
    restrictionId: null,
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

const refusalView = (command: Awaited<ReturnType<typeof runHuman>>): EmergencyRefusal => ({
  status: command.result.status,
  kind: refusalKind(command),
  stderr: command.result.stderr,
});

const restrictionView = (
  listed: Awaited<ReturnType<typeof runHuman>>,
): EmergencyStopObservation['human']['list'] => {
  const restrictions = emergencyListSchema.safeParse(listed.output);
  return restrictions.success
    ? {
        kind: restrictions.data.kind,
        restrictionScopeKeys: restrictions.data.restrictions.map(
          (restriction) => restriction.scopeKey,
        ),
      }
    : {
        kind: `${commandOutputKind(listed)} without a restriction list`,
        restrictionScopeKeys: [],
      };
};

const resumeView = (
  resumed: Awaited<ReturnType<typeof runHuman>>,
): EmergencyStopObservation['human']['resume'] => {
  const parsed = resumeOutputSchema.safeParse(resumed.output);
  return parsed.success
    ? parsed.data
    : { kind: commandOutputKind(resumed), liftedRestrictionIds: [], liftedRestrictionCount: 0 };
};

const exportedView = (
  audit: Awaited<ReturnType<typeof exportedAudit>>,
): EmergencyStopObservation['exported'] => {
  const evidenceOf = (eventType: string) =>
    audit.filter((record) => record.eventType === eventType).map(({ evidence }) => evidence);
  return {
    stops: evidenceOf('authority.emergency.stopped').map((evidence) =>
      exportedStopSchema.parse(evidence),
    ),
    resumes: evidenceOf('authority.emergency.resume').map((evidence) =>
      exportedResumeSchema.parse(evidence),
    ),
  };
};

const authorityView = (
  authority: Awaited<ReturnType<typeof runHuman>>,
): EmergencyStopObservation['human']['authority'] => {
  const parsed = authorityOutputSchema.safeParse(authority.output);
  return {
    kind: commandOutputKind(authority),
    capability: parsed.success ? (parsed.data.capability ?? null) : unparsed,
  };
};

const humanStopView = (
  stopped: Awaited<ReturnType<typeof runHuman>>,
): EmergencyStopObservation['globalStop']['stop'] => {
  const parsed = stopOutputSchema.safeParse(stopped.output);
  return parsed.success
    ? { kind: parsed.data.kind, scopeKey: parsed.data.scopeKey }
    : { kind: refusalKind(stopped), scopeKey: null };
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
  const freshStop = await runHuman(context, ['emergency', 'stop', '--scope', 'global']);
  context.writeEvidence('emergency-04-fresh-owner-stop.json', commandEvidence(freshStop.result));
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
    'emergency-05-pending-proposal.json',
    JSON.stringify({ planned: p1.planned, proposed: p1.proposal }),
  );
  const stopIdentity = freshIdentity('emergency-stop');
  const stopped = await session.invoke(
    'authority.emergency.stop',
    { idempotencyKey: stopIdentity.idempotencyKey, callerRequestId: stopIdentity.requestId, scope },
    stopIdentity,
  );
  context.writeEvidence('emergency-06-self-stop.json', commandEvidence(stopped.result));
  const p1AfterStop = await readActionDetail(session, p1.action.id);
  context.writeEvidence('emergency-07-cancelled-read.json', JSON.stringify(p1AfterStop));

  const p2 = await proposeBuyDetail(session, {
    terms: emergencyBuy,
    idempotencyPrefix: 'emergency-p2',
  });
  const p2Read =
    p2.proposed.kind === 'accepted' ? await readActionDetail(session, p2.proposed.action.id) : null;
  context.writeEvidence(
    'emergency-08-denied-proposal.json',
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
  context.writeEvidence('emergency-09-agent-resume.json', commandEvidence(agentResume.result));
  const freshResume = await runHuman(context, ['emergency', 'resume', '--scope', scopeText]);
  context.writeEvidence(
    'emergency-10-fresh-owner-resume.json',
    commandEvidence(freshResume.result),
  );

  const authority = await runHuman(context, [
    'emergency',
    'authority',
    '--capability',
    'resume',
    '--scope',
    scopeText,
  ]);
  context.writeEvidence('emergency-11-resume-authority.json', commandEvidence(authority.result));
  const resumed = await runHuman(context, ['emergency', 'resume', '--scope', scopeText]);
  context.writeEvidence('emergency-12-human-resume.json', commandEvidence(resumed.result));
  const listed = await runHuman(context, ['emergency', 'list']);
  context.writeEvidence('emergency-13-emergency-list.json', commandEvidence(listed.result));

  const p1AfterResume = await readActionDetail(session, p1.action.id);
  const p3 = await proposeBuyDetail(session, {
    terms: emergencyBuy,
    idempotencyPrefix: 'emergency-p3',
  });
  context.writeEvidence(
    'emergency-14-after-resume.json',
    JSON.stringify({ p1: p1AfterResume, planned: p3.planned, proposed: p3.proposal }),
  );
  const proposals = await listProposals(context);
  context.writeEvidence('emergency-15-proposals-list.json', proposals.evidence);

  const venue = await venueRecord(context);
  context.writeEvidence('emergency-16-venue-record.json', JSON.stringify(venue));
  const revoked = await runHuman(context, [
    'emergency',
    'revoke-authority',
    '--capability',
    'resume',
    '--scope',
    scopeText,
  ]);
  context.writeEvidence('emergency-17-revoke-authority.json', commandEvidence(revoked.result));
  const resumedAfterRevoke = await runHuman(context, ['emergency', 'resume', '--scope', scopeText]);
  context.writeEvidence(
    'emergency-18-resume-after-revoke.json',
    commandEvidence(resumedAfterRevoke.result),
  );
  const eventTypes = await auditEventTypes(context);
  context.writeEvidence('emergency-19-audit-event-types.json', JSON.stringify(eventTypes));
  const stopAuthority = await runHuman(context, [
    'emergency',
    'authority',
    '--capability',
    'stop',
    '--scope',
    'global',
  ]);
  context.writeEvidence('emergency-20-stop-authority.json', commandEvidence(stopAuthority.result));
  const globalStop = await runHuman(context, ['emergency', 'stop', '--scope', 'global']);
  context.writeEvidence('emergency-21-global-stop.json', commandEvidence(globalStop.result));
  const listedAfterStop = await runHuman(context, ['emergency', 'list']);
  context.writeEvidence(
    'emergency-22-list-after-global-stop.json',
    commandEvidence(listedAfterStop.result),
  );
  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'emergency-23-audit-final.json',
    JSON.stringify({ verified: finalAuditVerified }),
  );
  const exported = exportedView(await exportedAudit(context, 'emergency-24-audit-export.json'));

  return emergencyStopInvariants({
    initialAuditVerified,
    principalId,
    freshOwner: { stop: refusalView(freshStop), resume: refusalView(freshResume) },
    p1: { proposed: p1.action, afterStop: p1AfterStop, afterResume: p1AfterResume },
    stop: stopView(stopped),
    p2: { proposed: p2.proposed, read: p2Read },
    agentResumeRejection: agentResume.rejection,
    human: {
      authority: authorityView(authority),
      resume: resumeView(resumed),
      list: restrictionView(listed),
    },
    exported,
    p3: { proposed: p3.proposed, listedActionIds: proposals.actionIds },
    revocation: {
      revokeKind: commandOutputKind(revoked),
      resumeAfterKind: refusalKind(resumedAfterRevoke),
    },
    globalStop: {
      authority: authorityView(stopAuthority),
      stop: humanStopView(globalStop),
      list: restrictionView(listedAfterStop),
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
    'emergency-fresh-owner-refusal-names-next-step',
    'emergency-self-stop-cancels-pending',
    'emergency-new-proposal-denied',
    'emergency-agent-cannot-resume',
    'emergency-human-resumes',
    'emergency-resume-revives-nothing',
    'emergency-revoked-authority-cannot-resume',
    'emergency-authorized-owner-stops-globally',
    'emergency-audit-final-chain',
  ],
  prerequisites: [],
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
    'emergency-04-fresh-owner-stop.json',
    'emergency-05-pending-proposal.json',
    'emergency-06-self-stop.json',
    'emergency-07-cancelled-read.json',
    'emergency-08-denied-proposal.json',
    'emergency-09-agent-resume.json',
    'emergency-10-fresh-owner-resume.json',
    'emergency-11-resume-authority.json',
    'emergency-12-human-resume.json',
    'emergency-13-emergency-list.json',
    'emergency-14-after-resume.json',
    'emergency-15-proposals-list.json',
    'emergency-16-venue-record.json',
    'emergency-17-revoke-authority.json',
    'emergency-18-resume-after-revoke.json',
    'emergency-19-audit-event-types.json',
    'emergency-20-stop-authority.json',
    'emergency-21-global-stop.json',
    'emergency-22-list-after-global-stop.json',
    'emergency-23-audit-final.json',
    'emergency-24-audit-export.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'verification-entry', venueConfiguration: baseVenueConfiguration() },
  phases: { mutation: runEmergencyStop },
};
