import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { posixCommand, posixWords } from '@stendar/control/contracts/shell-words';

import { z } from 'zod';

import { fileContainsSecret } from '../evidence-redaction.js';
import {
  approveAtTerminal,
  agentPrincipalId,
  auditVerified,
  baseVenueConfiguration,
  buyPlanInput,
  commandEvidence,
  commandOutputKind,
  createAgentSession,
  enroll,
  freshIdentity,
  issueAgent,
  liveSmokeGrantDocument,
  outputKind,
  observedStdout,
  proposeAcceptedBuy,
  runHuman,
  submitCorrelations,
  trustedClockDeadlineMilliseconds,
  venueRecord,
  waitForAction,
  waitForTrustedClock,
  type VenueRequestView,
} from '../financial-support.js';
import {
  driveMcpStdio,
  type McpAppDecision,
  type McpElicitationReply,
  type McpProtocolRevision,
  type McpStdioEvidence,
  type McpToolCall,
  type McpToolCallEvidence,
} from '../mcp-stdio-client.js';
import { inheritedProcessEnvironment } from '../process-environment.js';
import {
  runCliAtTerminal,
  terminalEvidence,
  isUnparsed,
  unparsed,
  verdict,
} from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';

const credentialName = 'verifier-mcp';
const connectionsCredentialName = 'verifier-mcp-connections';
const protocols = ['2026-07-28', '2025-06-18'] as const satisfies readonly McpProtocolRevision[];
export const exchangeProtocol = protocols[0];
const sessionArtifact = (protocol: McpProtocolRevision) => `mcp-05-session-${protocol}.json`;
const stderrArtifact = (protocol: McpProtocolRevision) => `mcp-06-stderr-${protocol}.log`;
const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const destructiveClosedWorldAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};
export const expectedTools = [
  { name: 'stendar_capabilities', annotations: readOnlyAnnotations },
  { name: 'stendar_query', annotations: readOnlyAnnotations },
  {
    name: 'stendar_exchange_plan',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'stendar_plan_propose',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: 'stendar_control_request_create',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'stendar_connection_request_create',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  { name: 'stendar_action_cancel', annotations: destructiveClosedWorldAnnotations },
  { name: 'stendar_emergency_stop', annotations: destructiveClosedWorldAnnotations },
  {
    name: 'stendar_owner_association_accept',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'stendar_approval_card_answer',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
];
const exchangeBuy = { quantity: '4', limitPrice: '1' };
const proposalKey = 'mcp-propose-01';
const exchangeSessions = {
  plan: { session: 'mcp-08-exchange-plan-session.json', stderr: 'mcp-09-exchange-plan-stderr.log' },
  propose: {
    session: 'mcp-10-exchange-propose-session.json',
    stderr: 'mcp-11-exchange-propose-stderr.log',
  },
  follow: {
    session: 'mcp-13-exchange-follow-session.json',
    stderr: 'mcp-14-exchange-follow-stderr.log',
  },
} as const;
const standingSessions = {
  request: {
    session: 'mcp-16-standing-request-session.json',
    stderr: 'mcp-17-standing-request-stderr.log',
  },
  plan: { session: 'mcp-19-standing-plan-session.json', stderr: 'mcp-20-standing-plan-stderr.log' },
  propose: {
    session: 'mcp-21-standing-propose-session.json',
    stderr: 'mcp-22-standing-propose-stderr.log',
  },
} as const;
const emergencySessions = {
  stop: {
    session: 'mcp-24-emergency-stop-session.json',
    stderr: 'mcp-25-emergency-stop-stderr.log',
  },
  denied: {
    session: 'mcp-26-emergency-denied-session.json',
    stderr: 'mcp-27-emergency-denied-stderr.log',
  },
  plan: {
    session: 'mcp-29-emergency-resumed-plan-session.json',
    stderr: 'mcp-30-emergency-resumed-plan-stderr.log',
  },
  propose: {
    session: 'mcp-31-emergency-resumed-propose-session.json',
    stderr: 'mcp-32-emergency-resumed-propose-stderr.log',
  },
} as const;
const cancelKey = 'mcp-cancel-01';
const stopKey = 'mcp-stop-01';
const controlRequestKey = 'mcp-control-01';
const standingGrantValidityMs = 3_600_000;
const insideLimitsBuy = { quantity: '4', limitPrice: '1' };
const aboveLimitsBuy = { quantity: '6', limitPrice: '1' };
const standingListKind = 'authority.standing-authorization.list';
const controlRequestListKind = 'authority.control-change.list';
const connectionSessions = {
  unscoped: {
    session: 'mcp-34-connection-unscoped-session.json',
    stderr: 'mcp-35-connection-unscoped-stderr.log',
  },
  request: {
    session: 'mcp-37-connection-request-session.json',
    stderr: 'mcp-38-connection-request-stderr.log',
  },
  follow: {
    session: 'mcp-40-connection-follow-session.json',
    stderr: 'mcp-41-connection-follow-stderr.log',
  },
} as const;
const connectionRequestKey = 'mcp-connection-01';
const connectionAgentScopes = ['connections:request'] as const;
const coinbaseConnectorId = 'coinbase-advanced-trade';
const fixtureRail = 'verification_fixture';
const coinbaseSetupGuideUrl = 'https://docs.stendar.com/guides/coinbase/';
const enrollmentReadKind = 'connections.enrollment-request.read';
const enrollmentListKind = 'connections.enrollment-request.list';
const requestedWaitMs = 5_000;
const humanOnlyKind = 'identity.credentials.list';

const capabilitiesSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    protocol: z.object({
      major: z.number(),
      catalogRevision: z.string().min(1),
      maximumWaitMs: z.number().positive(),
    }),
    principal: z.object({ principalId: z.string(), principalKind: z.string() }),
    tools: z.array(z.object({ tool: z.string(), availability: z.string() })),
    families: z.array(z.object({ family: z.string(), status: z.string() })).min(1),
  }),
});

interface McpExchangeObservation {
  readonly plan: McpToolCallEvidence | undefined;
  readonly proposals: readonly McpToolCallEvidence[];
  readonly decision:
    | { readonly kind: 'not-run' }
    | {
        readonly kind: 'ran';
        readonly printed: string;
        readonly actionId: string | typeof unparsed;
      };
  readonly follow: McpToolCallEvidence | undefined;
  readonly venueRequests: readonly VenueRequestView[];
}

interface McpStandingObservation {
  readonly requests: readonly McpToolCallEvidence[];
  readonly requestList: McpToolCallEvidence | undefined;
  readonly acceptance:
    | { readonly kind: 'not-run' }
    | {
        readonly kind: 'ran';
        readonly printed: string;
        readonly outcome: string | null;
        readonly requestId: string | null;
        readonly termsShown: boolean;
      };
  readonly grants: McpToolCallEvidence | undefined;
  readonly inside: {
    readonly proposal: McpToolCallEvidence | undefined;
    readonly finalState: string | null;
  };
  readonly above: McpToolCallEvidence | undefined;
}

interface McpEmergencyObservation {
  readonly cancels: readonly McpToolCallEvidence[];
  readonly cancelledRead: McpToolCallEvidence | undefined;
  readonly stops: readonly McpToolCallEvidence[];
  readonly stoppedRead: McpToolCallEvidence | undefined;
  readonly denied: McpToolCallEvidence | undefined;
  readonly resume:
    | { readonly kind: 'not-run' }
    | {
        readonly kind: 'ran';
        readonly commands: readonly string[];
        readonly printed: readonly string[];
      };
  readonly routed: McpToolCallEvidence | undefined;
  readonly stopAfterResume: McpToolCallEvidence | undefined;
  readonly listedAfterStop: McpToolCallEvidence | undefined;
}

interface McpConnectionObservation {
  readonly unscoped: McpToolCallEvidence | undefined;
  readonly requests: readonly McpToolCallEvidence[];
  readonly read: McpToolCallEvidence | undefined;
  readonly list: McpToolCallEvidence | undefined;
  readonly otherRead: McpToolCallEvidence | undefined;
  readonly otherRequestId: string | typeof unparsed;
  readonly humanPending:
    | { readonly kind: 'not-run' }
    | {
        readonly kind: 'ran';
        readonly printed: string;
        readonly requestIds: readonly string[] | typeof unparsed;
      };
}

export interface McpStdioSliceObservation {
  readonly initialAuditVerified: boolean;
  readonly principalId: string;
  readonly action: { readonly id: string; readonly version: number };
  readonly sessions: Readonly<Record<McpProtocolRevision, McpStdioEvidence>>;
  readonly exchange: McpExchangeObservation;
  readonly standing: McpStandingObservation;
  readonly emergency: McpEmergencyObservation;
  readonly connection: McpConnectionObservation;
  readonly secretFound: readonly string[];
  readonly finalAuditVerified: boolean;
}

const toolsListFailures = (protocol: McpProtocolRevision, session: McpStdioEvidence): string[] => {
  const failures: string[] = [];
  if (session.protocolVersion !== protocol) {
    failures.push(`negotiated ${String(session.protocolVersion)}, expected ${protocol}`);
  }
  const listedTools = session.tools.map(({ name, annotations }) => ({ name, annotations }));
  if (JSON.stringify(listedTools) !== JSON.stringify(expectedTools)) {
    failures.push(`tools/list returned ${JSON.stringify(session.tools)}`);
  }
  if (
    protocol === '2026-07-28' &&
    (session.cacheHints.ttlMs !== 3_600_000 || session.cacheHints.cacheScope !== 'private')
  ) {
    failures.push(`tools/list cache hints were ${JSON.stringify(session.cacheHints)}`);
  }
  return failures;
};

const principalFailures = (observed: McpStdioSliceObservation): string[] =>
  protocols.flatMap((protocol) => {
    const parsed = capabilitiesSchema.safeParse(
      observed.sessions[protocol].capabilities.structuredContent,
    );
    if (observed.sessions[protocol].capabilities.isError || !parsed.success) {
      return [`${protocol} stendar_capabilities did not succeed`];
    }
    const { protocol: facts, principal, tools } = parsed.data.result;
    const failures: string[] = [];
    if (facts.major !== 1) failures.push(`${protocol} reported protocol major ${facts.major}`);
    if (principal.principalId !== observed.principalId || principal.principalKind !== 'agent') {
      failures.push(`${protocol} reported principal ${JSON.stringify(principal)}`);
    }
    if (
      JSON.stringify(tools.map((tool) => [tool.tool, tool.availability])) !==
      JSON.stringify([
        ['stendar_capabilities', 'available'],
        ['stendar_query', 'available'],
        ['stendar_exchange_plan', 'available'],
        ['stendar_plan_propose', 'available'],
        ['stendar_control_request_create', 'available'],
        ['stendar_connection_request_create', 'limited'],
        ['stendar_action_cancel', 'available'],
        ['stendar_emergency_stop', 'available'],
        ['stendar_owner_association_accept', 'available'],
      ])
    ) {
      failures.push(`${protocol} reported tool entries ${JSON.stringify(tools)}`);
    }
    return failures;
  });

const responseSizeFailures = (observed: McpStdioSliceObservation): string[] =>
  protocols.flatMap((protocol) =>
    observed.sessions[protocol].capabilities.textBytes > 0
      ? []
      : [`${protocol} stendar_capabilities returned no text content`],
  );

const selfQuerySchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ principal: z.object({ principalId: z.string() }) }),
});
const listQuerySchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ actions: z.array(z.object({ id: z.string() })) }),
});
const waitedQuerySchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ action: z.object({ id: z.string() }) }),
  wait: z.object({
    kind: z.enum(['record-changed', 'record-unchanged']),
    recordType: z.string(),
    recordId: z.string(),
    version: z.number(),
  }),
  continuation: z.object({
    suggestedWaitMs: z.number(),
    maximumWaitMs: z.number(),
    wait: z.object({
      recordType: z.string(),
      recordId: z.string(),
      lastObservedVersion: z.number(),
      durationMs: z.number(),
    }),
  }),
});
const unknownKindSchema = z.object({
  outcome: z.literal('rejected'),
  error: z.object({
    code: z.literal('OPERATION_UNKNOWN'),
    fieldIssues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])) })),
  }),
});

const queryCalls = (action: McpStdioSliceObservation['action']): McpToolCall[] => [
  { name: 'stendar_query', arguments: { kind: 'identity.self.read' } },
  { name: 'stendar_query', arguments: { kind: 'action.list' } },
  {
    name: 'stendar_query',
    arguments: {
      kind: 'action.read',
      arguments: { actionId: action.id },
      wait: {
        recordType: 'action',
        recordId: action.id,
        lastObservedVersion: action.version,
        durationMs: requestedWaitMs,
      },
    },
  },
  { name: 'stendar_query', arguments: { kind: humanOnlyKind } },
];

const callFor = (session: McpStdioEvidence, kind: string) =>
  session.calls.find((call) => call.arguments.kind === kind);

type Answered<T> =
  | { readonly kind: 'answered'; readonly value: T }
  | { readonly kind: 'unanswered'; readonly returned: unknown };

const answeredWith = <T>(
  call: McpToolCallEvidence | undefined,
  schema: z.ZodType<T>,
  isError: boolean,
): Answered<T> => {
  const returned = call?.structuredContent ?? null;
  if (call === undefined || call.isError !== isError) return { kind: 'unanswered', returned };
  const parsed = schema.safeParse(returned);
  return parsed.success
    ? { kind: 'answered', value: parsed.data }
    : { kind: 'unanswered', returned };
};

const parsedCall = <T>(
  session: McpStdioEvidence,
  kind: string,
  schema: z.ZodType<T>,
  isError: boolean,
): Answered<T> => answeredWith(callFor(session, kind), schema, isError);

const readFailures = (observed: McpStdioSliceObservation): string[] =>
  protocols.flatMap((protocol) => {
    const session = observed.sessions[protocol];
    const failures: string[] = [];
    const self = parsedCall(session, 'identity.self.read', selfQuerySchema, false);
    if (
      self.kind === 'unanswered' ||
      self.value.result.principal.principalId !== observed.principalId
    ) {
      failures.push(`${protocol} identity.self.read did not read the agent principal`);
    }
    const listed = parsedCall(session, 'action.list', listQuerySchema, false);
    if (
      listed.kind === 'unanswered' ||
      !listed.value.result.actions.some((action) => action.id === observed.action.id)
    ) {
      failures.push(`${protocol} action.list did not list ${observed.action.id}`);
    }
    return failures;
  });

const runtimeMaximumWaitMs = (session: McpStdioEvidence): Answered<number> => {
  const returned = session.capabilities.structuredContent;
  const parsed = capabilitiesSchema.safeParse(returned);
  return parsed.success
    ? { kind: 'answered', value: parsed.data.result.protocol.maximumWaitMs }
    : { kind: 'unanswered', returned };
};

const waitFailures = (observed: McpStdioSliceObservation): string[] =>
  protocols.flatMap((protocol) => {
    const session = observed.sessions[protocol];
    const answered = parsedCall(session, 'action.read', waitedQuerySchema, false);
    if (answered.kind === 'unanswered') {
      return [`${protocol} action.read with a wait did not succeed`];
    }
    const read = answered.value;
    const { action } = observed;
    if (
      read.result.action.id !== action.id ||
      read.wait.recordType !== 'action' ||
      read.wait.recordId !== action.id ||
      read.wait.version < action.version
    ) {
      return [
        `${protocol} waited on ${JSON.stringify(read.wait)}, expected action ${action.id} at version ${action.version} or later`,
      ];
    }
    const runtimeMaximum = runtimeMaximumWaitMs(session);
    if (runtimeMaximum.kind === 'unanswered') {
      return [`${protocol} stendar_capabilities did not report the runtime maximum wait`];
    }
    const maximumWaitMs = runtimeMaximum.value;
    const expectedNextWait = {
      recordType: 'action',
      recordId: action.id,
      lastObservedVersion: read.wait.version,
      durationMs: maximumWaitMs,
    };
    if (
      maximumWaitMs >= requestedWaitMs ||
      read.continuation.maximumWaitMs !== maximumWaitMs ||
      read.continuation.suggestedWaitMs !== maximumWaitMs ||
      JSON.stringify(read.continuation.wait) !== JSON.stringify(expectedNextWait)
    ) {
      return [
        `${protocol} continuation ${JSON.stringify(read.continuation)} did not wait again from version ${read.wait.version} for the runtime maximum ${String(maximumWaitMs)} ms below the requested ${requestedWaitMs} ms`,
      ];
    }
    return [];
  });

const humanOnlyFailures = (observed: McpStdioSliceObservation): string[] =>
  protocols.flatMap((protocol) => {
    const session = observed.sessions[protocol];
    const rejected = parsedCall(session, humanOnlyKind, unknownKindSchema, true);
    const namesKind =
      rejected.kind === 'answered' &&
      rejected.value.error.fieldIssues.some(
        (issue) => JSON.stringify(issue.path) === JSON.stringify(['kind']),
      );
    return namesKind
      ? []
      : [
          `${protocol} ${humanOnlyKind} returned ${JSON.stringify(callFor(session, humanOnlyKind)?.structuredContent ?? null)}`,
        ];
  });

const plannedSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ kind: z.literal('planned'), planId: z.string(), planDigest: z.string() }),
});
const proposedSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    kind: z.literal('accepted'),
    action: z.object({ id: z.string(), version: z.number(), state: z.string() }),
    replayed: z.boolean(),
  }),
  next: z.unknown(),
});
const followedSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ action: z.object({ id: z.string(), state: z.string() }) }),
  wait: z.object({ kind: z.string(), version: z.number() }),
});

const succeededCall = <T>(
  call: McpToolCallEvidence | undefined,
  schema: z.ZodType<T>,
): Answered<T> => answeredWith(call, schema, false);

const decideCommand = (actionId: string) =>
  posixCommand(['stendar', 'proposals', 'decide', actionId]);
const requestDecideCommand = (requestId: string) =>
  posixCommand(['stendar', 'requests', 'decide', requestId]);

const decisionStep = (actionId: string) => ({
  kind: 'human-step',
  command: decideCommand(actionId),
  guidance: `A human decides with \`${decideCommand(actionId)}\`, or in a messaging channel if one offers this decision.`,
});

const firstProposal = ({ exchange }: McpStdioSliceObservation) =>
  succeededCall(exchange.proposals[0], proposedSchema);

const awaitsHumanFailures = (observed: McpStdioSliceObservation): string[] => {
  const failures: string[] = [];
  const planRead = succeededCall(observed.exchange.plan, plannedSchema);
  if (planRead.kind === 'unanswered') {
    failures.push(`stendar_exchange_plan did not plan: ${JSON.stringify(planRead.returned)}`);
  }
  const proposalRead = firstProposal(observed);
  if (proposalRead.kind === 'unanswered')
    return [...failures, 'stendar_plan_propose did not succeed'];
  const proposal = proposalRead.value;
  const { action } = proposal.result;
  if (action.state !== 'awaiting_approval') {
    failures.push(`proposal returned ${action.state}, expected awaiting_approval`);
  }
  const expected = decisionStep(action.id);
  if (JSON.stringify(proposal.next) !== JSON.stringify(expected)) {
    failures.push(
      `next was ${JSON.stringify(proposal.next)}, expected ${JSON.stringify(expected)}`,
    );
  }
  return failures;
};

const namedDecisionFailures = (observed: McpStdioSliceObservation): string[] => {
  const { decision } = observed.exchange;
  if (decision.kind === 'not-run') return ['no decision command was named and run'];
  const failures: string[] = [];
  if (decision.printed !== 'decided') {
    failures.push(`human decision printed ${decision.printed}, expected decided`);
  }
  const proposal = firstProposal(observed);
  const proposedId = proposal.kind === 'answered' ? proposal.value.result.action.id : null;
  if (decision.actionId !== proposedId) {
    failures.push(
      `human decided ${isUnparsed(decision.actionId) ? 'nothing readable' : decision.actionId}, expected the proposed action ${proposedId ?? 'from the first proposal'}`,
    );
  }
  return failures;
};

const followFailures = (observed: McpStdioSliceObservation): string[] => {
  const followedRead = succeededCall(observed.exchange.follow, followedSchema);
  if (followedRead.kind === 'unanswered') return ['stendar_query follow did not succeed'];
  const followed = followedRead.value;
  const proposalRead = firstProposal(observed);
  if (proposalRead.kind === 'unanswered') return ['no proposed action to follow'];
  const proposal = proposalRead.value;
  const { id, version } = proposal.result.action;
  const failures: string[] = [];
  if (followed.wait.kind !== 'record-changed' || followed.wait.version <= version) {
    failures.push(
      `waited ${followed.wait.kind} at version ${followed.wait.version}, expected record-changed after version ${version}`,
    );
  }
  if (followed.result.action.id !== id || followed.result.action.state === 'awaiting_approval') {
    failures.push(
      `follow read ${followed.result.action.state} for ${followed.result.action.id}, expected the proposed action out of awaiting_approval`,
    );
  }
  return failures;
};

const venueFailures = (observed: McpStdioSliceObservation): string[] => {
  const proposal = firstProposal(observed);
  const actionId = proposal.kind === 'answered' ? proposal.value.result.action.id : null;
  const submits = submitCorrelations(observed.exchange.venueRequests);
  return actionId !== null && JSON.stringify(submits) === JSON.stringify([actionId])
    ? []
    : [
        `venue submit requests were ${JSON.stringify(submits)}, expected exactly one for ${actionId ?? 'the proposed action'}`,
      ];
};

const requestedSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    kind: z.literal('accepted'),
    request: z.object({ id: z.string(), state: z.string() }),
  }),
  next: z.unknown(),
});
const requestListQuerySchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    kind: z.literal('listed'),
    requests: z.array(z.object({ id: z.string() })),
  }),
});
const grantListQuerySchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    kind: z.literal('listed'),
    grants: z.array(z.object({ id: z.string(), status: z.string() })),
  }),
});
const coverageSchema = z.object({
  kind: z.string(),
  standingAuthorizationId: z.string().nullable(),
});
const coveredProposalSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    kind: z.literal('accepted'),
    action: z.object({ id: z.string(), state: z.string(), coverage: coverageSchema }),
  }),
  next: z.unknown(),
});

const requestDecisionStep = (requestId: string) => ({
  kind: 'human-step',
  command: requestDecideCommand(requestId),
  guidance: `A human decides with \`${requestDecideCommand(requestId)}\`.`,
});

const firstRequest = ({ standing }: McpStdioSliceObservation) =>
  succeededCall(standing.requests[0], requestedSchema);

const requestNamesDecisionFailures = (observed: McpStdioSliceObservation): string[] => {
  const requestRead = firstRequest(observed);
  if (requestRead.kind === 'unanswered') {
    return [
      `stendar_control_request_create did not succeed: ${JSON.stringify(requestRead.returned)}`,
    ];
  }
  const request = requestRead.value;
  const { id, state } = request.result.request;
  const failures: string[] = [];
  if (state !== 'pending') failures.push(`request returned ${state}, expected pending`);
  const expected = requestDecisionStep(id);
  if (JSON.stringify(request.next) !== JSON.stringify(expected)) {
    failures.push(`next was ${JSON.stringify(request.next)}, expected ${JSON.stringify(expected)}`);
  }
  return failures;
};

const namedAcceptFailures = (observed: McpStdioSliceObservation): string[] => {
  const { acceptance } = observed.standing;
  if (acceptance.kind === 'not-run') return ['no accept command was named and run'];
  const failures: string[] = [];
  if (acceptance.printed !== 'decided') {
    failures.push(`human acceptance printed ${acceptance.printed}, expected decided`);
  }
  if (acceptance.printed === 'decided' && acceptance.outcome !== 'accepted') {
    failures.push(
      `human acceptance reported outcome ${String(acceptance.outcome)}, expected accepted`,
    );
  }
  const request = firstRequest(observed);
  const requestedId = request.kind === 'answered' ? request.value.result.request.id : null;
  if (acceptance.printed === 'decided' && acceptance.requestId !== requestedId) {
    failures.push(
      `human accepted ${acceptance.requestId ?? 'nothing'}, expected the requested ${requestedId ?? 'request'}`,
    );
  }
  if (!acceptance.termsShown) {
    failures.push('the standing authorization terms were not shown before the accept prompt');
  }
  return failures;
};

const activeGrants = ({
  standing,
}: McpStdioSliceObservation): Answered<readonly { readonly id: string }[]> => {
  const listed = succeededCall(standing.grants, grantListQuerySchema);
  return listed.kind === 'answered'
    ? {
        kind: 'answered',
        value: listed.value.result.grants.filter((grant) => grant.status === 'active'),
      }
    : listed;
};

const grantShownFailures = (observed: McpStdioSliceObservation): string[] => {
  const listed = activeGrants(observed);
  if (listed.kind === 'unanswered') return [`stendar_query of ${standingListKind} did not succeed`];
  const active = listed.value;
  return active.length === 1
    ? []
    : [
        `stendar_query listed ${active.length} active standing authorizations, expected exactly one`,
      ];
};

const insideLimitsFailures = (observed: McpStdioSliceObservation): string[] => {
  const { inside } = observed.standing;
  const proposalRead = succeededCall(inside.proposal, coveredProposalSchema);
  if (proposalRead.kind === 'unanswered') return ['the proposal inside the limits did not succeed'];
  const proposal = proposalRead.value;
  const active = activeGrants(observed);
  const grantId =
    active.kind === 'answered' && active.value.length === 1 ? active.value[0]?.id : undefined;
  const { coverage, state } = proposal.result.action;
  const failures: string[] = [];
  const namesListedGrant =
    coverage.standingAuthorizationId !== null &&
    (grantId === undefined || coverage.standingAuthorizationId === grantId);
  if (coverage.kind !== 'standing_authorization' || !namesListedGrant) {
    failures.push(
      `the proposal inside the limits returned ${state} under ${JSON.stringify(coverage)}, expected standing_authorization naming ${grantId ?? 'the listed authorization'}`,
    );
  }
  if (proposal.next !== null) {
    failures.push(
      `the proposal inside the limits named a human step ${JSON.stringify(proposal.next)}`,
    );
  }
  if (inside.finalState !== 'succeeded') {
    failures.push(
      `the action inside the limits ended ${inside.finalState ?? 'unread'}, expected succeeded`,
    );
  }
  return failures;
};

const aboveLimitsFailures = (observed: McpStdioSliceObservation): string[] => {
  const proposalRead = succeededCall(observed.standing.above, coveredProposalSchema);
  if (proposalRead.kind === 'unanswered') return ['the proposal above the limits did not succeed'];
  const proposal = proposalRead.value;
  const { id, state, coverage } = proposal.result.action;
  const failures: string[] = [];
  if (state !== 'awaiting_approval' || coverage.kind !== 'human_approval') {
    failures.push(
      `the proposal above the limits returned ${state} under ${coverage.kind}, expected awaiting_approval under human_approval`,
    );
  }
  const expected = decisionStep(id);
  if (JSON.stringify(proposal.next) !== JSON.stringify(expected)) {
    failures.push(
      `next was ${JSON.stringify(proposal.next)}, expected ${JSON.stringify(expected)}`,
    );
  }
  return failures;
};

const cancelledSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    request: z.object({ id: z.string() }),
    action: z.object({ id: z.string() }),
    replayed: z.boolean(),
  }),
});
const readActionSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    action: z.object({ id: z.string(), state: z.string(), terminalCause: z.string().nullable() }),
  }),
});
const stopIdentitySchema = z.object({
  kind: z.literal('stopped'),
  restrictionId: z.string(),
  scopeKey: z.string(),
});
const stoppedSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.union([
    stopIdentitySchema.extend({
      cancelledActionIds: z.array(z.string()),
      coversUnlistedActions: z.literal(false),
      replayed: z.literal(false),
    }),
    stopIdentitySchema.extend({
      cancelledActionIds: z.null(),
      coversUnlistedActions: z.null(),
      replayed: z.literal(true),
    }),
  ]),
  next: z.unknown(),
});
const needsNewStopSchema = z.object({
  outcome: z.literal('refused'),
  result: z.object({ kind: z.literal('needs_new_stop'), scopeKey: z.string() }),
  next: z.null(),
});
const listedStatesSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ actions: z.array(z.object({ id: z.string(), state: z.string() })) }),
});
const deniedActionSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    kind: z.literal('accepted'),
    action: z.object({
      id: z.string(),
      state: z.string(),
      blocker: z.object({ code: z.string() }).nullable(),
    }),
  }),
  next: z.unknown(),
});

const selfScopeKey = (principalId: string) => `self:agent:${principalId}`;
const resumeAuthorityCommand = (scopeKey: string) =>
  posixCommand([
    'stendar',
    'emergency',
    'authority',
    '--capability',
    'resume',
    '--scope',
    scopeKey,
  ]);
const resumeCommand = (scopeKey: string) =>
  posixCommand(['stendar', 'emergency', 'resume', '--scope', scopeKey]);

const resumeSteps = (scopeKey: string) => ({
  kind: 'human-steps',
  commands: [resumeAuthorityCommand(scopeKey), resumeCommand(scopeKey)],
  guidance: `A human obtains resume authority with \`${resumeAuthorityCommand(scopeKey)}\` if needed, then runs \`${resumeCommand(scopeKey)}\`.`,
});

const aboveProposal = ({ standing }: McpStdioSliceObservation) =>
  succeededCall(standing.above, coveredProposalSchema);

const cancelFailures = (observed: McpStdioSliceObservation): string[] => {
  const { emergency } = observed;
  const [cancel] = emergency.cancels;
  const cancelledRead = succeededCall(cancel, cancelledSchema);
  if (cancelledRead.kind === 'unanswered') {
    return [`stendar_action_cancel did not succeed: ${JSON.stringify(cancelledRead.returned)}`];
  }
  const cancelled = cancelledRead.value;
  const above = aboveProposal(observed);
  const failures: string[] = [];
  if (above.kind === 'answered' && cancelled.result.action.id !== above.value.result.action.id) {
    failures.push(
      `cancelled ${cancelled.result.action.id}, expected the proposal above the limits ${above.value.result.action.id}`,
    );
  }
  const read = succeededCall(emergency.cancelledRead, readActionSchema);
  if (
    read.kind === 'unanswered' ||
    read.value.result.action.id !== cancelled.result.action.id ||
    read.value.result.action.state !== 'cancelled'
  ) {
    failures.push(
      `stendar_query read ${cancelled.result.action.id} as ${read.kind === 'answered' ? read.value.result.action.state : 'unread'}, expected cancelled`,
    );
  }
  return failures;
};

const recordedStop = ({ emergency }: McpStdioSliceObservation) => {
  const [stop] = emergency.stops;
  return succeededCall(stop, stoppedSchema);
};

const stopNamesResumeFailures = (observed: McpStdioSliceObservation): string[] => {
  const stopRead = recordedStop(observed);
  if (stopRead.kind === 'unanswered') {
    return [`stendar_emergency_stop did not succeed: ${JSON.stringify(stopRead.returned)}`];
  }
  const stop = stopRead.value;
  const expectedKey = selfScopeKey(observed.principalId);
  if (stop.result.scopeKey !== expectedKey) {
    return [`stop returned stopped at ${stop.result.scopeKey}, expected stopped at ${expectedKey}`];
  }
  const expected = resumeSteps(expectedKey);
  return JSON.stringify(stop.next) === JSON.stringify(expected)
    ? []
    : [`next was ${JSON.stringify(stop.next)}, expected ${JSON.stringify(expected)}`];
};

const stopCancelsPendingFailures = (observed: McpStdioSliceObservation): string[] => {
  const stopRead = recordedStop(observed);
  if (stopRead.kind === 'unanswered') return ['no recorded stop'];
  const stop = stopRead.value;
  const waitingId = observed.action.id;
  const failures: string[] = [];
  if (JSON.stringify(stop.result.cancelledActionIds) !== JSON.stringify([waitingId])) {
    failures.push(
      `stop cancelled ${JSON.stringify(stop.result.cancelledActionIds)}, expected exactly the waiting proposal ${waitingId}`,
    );
  }
  const answered = succeededCall(observed.emergency.stoppedRead, readActionSchema);
  if (answered.kind === 'unanswered') {
    failures.push(`${waitingId} was unread, expected cancelled with cause emergency_stop`);
    return failures;
  }
  const read = answered.value.result.action;
  if (
    read.id !== waitingId ||
    read.state !== 'cancelled' ||
    read.terminalCause !== 'emergency_stop'
  ) {
    failures.push(
      `${waitingId} read ${read.state} with cause ${read.terminalCause ?? 'none'}, expected cancelled with cause emergency_stop`,
    );
  }
  return failures;
};

const deniedFailures = (observed: McpStdioSliceObservation): string[] => {
  const deniedRead = succeededCall(observed.emergency.denied, deniedActionSchema);
  if (deniedRead.kind === 'unanswered') return ['the proposal after the stop did not succeed'];
  const denied = deniedRead.value;
  const { state, blocker } = denied.result.action;
  return state === 'denied' && blocker?.code === 'EMERGENCY_STOP' && denied.next === null
    ? []
    : [
        `proposal after the stop returned ${state} with ${blocker === null ? 'no blocker' : `blocker ${blocker.code}`}, expected denied with blocker EMERGENCY_STOP`,
      ];
};

const humanResumeFailures = ({ emergency }: McpStdioSliceObservation): string[] => {
  const { resume } = emergency;
  if (resume.kind === 'not-run') return ['no resume command was named and run'];
  const expected = ['emergency-authority-granted', 'resumed'];
  return JSON.stringify(resume.printed) === JSON.stringify(expected)
    ? []
    : [
        `human ran ${JSON.stringify(resume.commands)} and printed ${JSON.stringify(resume.printed)}, expected ${JSON.stringify(expected)}`,
      ];
};

const routedAfterResumeFailures = ({ emergency }: McpStdioSliceObservation): string[] => {
  const routedRead = succeededCall(emergency.routed, coveredProposalSchema);
  if (routedRead.kind === 'unanswered') return ['the proposal after the resume did not succeed'];
  const routed = routedRead.value;
  const { id, state, coverage } = routed.result.action;
  const failures: string[] = [];
  if (state !== 'awaiting_approval' || coverage.kind !== 'human_approval') {
    failures.push(
      `proposal after the resume returned ${state} under ${coverage.kind}, expected awaiting_approval under human_approval`,
    );
  }
  const expected = decisionStep(id);
  if (JSON.stringify(routed.next) !== JSON.stringify(expected)) {
    failures.push(`next was ${JSON.stringify(routed.next)}, expected ${JSON.stringify(expected)}`);
  }
  return failures;
};

const stopAfterResumeFailures = (observed: McpStdioSliceObservation): string[] => {
  const { routed, stopAfterResume, listedAfterStop } = observed.emergency;
  const answer = answeredWith(stopAfterResume, needsNewStopSchema, true);
  const expectedKey = selfScopeKey(observed.principalId);
  const failures =
    answer.kind === 'answered' && answer.value.result.scopeKey === expectedKey
      ? []
      : [
          `the stop repeated after the resume returned ${JSON.stringify(stopAfterResume?.structuredContent ?? null)}, expected a refused needs_new_stop at ${expectedKey}`,
        ];
  const routedRead = succeededCall(routed, coveredProposalSchema);
  if (routedRead.kind === 'unanswered') return failures;
  const { id } = routedRead.value.result.action;
  const listed = succeededCall(listedAfterStop, listedStatesSchema);
  const state =
    listed.kind === 'answered'
      ? listed.value.result.actions.find((action) => action.id === id)?.state
      : undefined;
  return state === 'awaiting_approval'
    ? failures
    : [
        ...failures,
        `after the stop repeated after the resume, action.list held ${id} as ${state ?? 'unlisted'}, expected awaiting_approval`,
      ];
};

const missingScopeSchema = z.object({
  outcome: z.literal('rejected'),
  error: z.object({ code: z.string() }),
});

const enrollmentSchema = z.object({
  requestId: z.string(),
  connectorId: z.string(),
  rail: z.string(),
  state: z.string(),
});

const connectionRequestedSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({
    kind: z.literal('accepted'),
    request: enrollmentSchema,
    setupGuideUrl: z.string().nullable(),
    replayed: z.boolean(),
  }),
  next: z.unknown(),
});

const enrollmentReadSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('visible'), request: enrollmentSchema }),
    z.object({ kind: z.literal('unknown') }),
  ]),
});

const enrollmentListSchema = z.object({
  outcome: z.literal('succeeded'),
  result: z.object({ kind: z.literal('listed'), items: z.array(enrollmentSchema) }),
});

const fulfillCommand = (requestId: string) =>
  posixCommand(['stendar', 'connections', 'fulfill', requestId]);

const firstConnectionRequest = ({ connection }: McpStdioSliceObservation) =>
  succeededCall(connection.requests[0], connectionRequestedSchema);

const connectionMissingScopeFailures = ({ connection }: McpStdioSliceObservation): string[] => {
  const rejected = missingScopeSchema.safeParse(connection.unscoped?.structuredContent);
  return connection.unscoped?.isError === true &&
    rejected.success &&
    rejected.data.error.code === 'MISSING_SCOPE'
    ? []
    : [
        `the agent without connections:request got ${JSON.stringify(connection.unscoped?.structuredContent ?? null)}, expected an isError MISSING_SCOPE rejection`,
      ];
};

const connectionPendingFailures = (observed: McpStdioSliceObservation): string[] => {
  const created = firstConnectionRequest(observed);
  if (created.kind === 'unanswered') {
    return [`stendar_connection_request_create returned ${JSON.stringify(created.returned)}`];
  }
  const { request, setupGuideUrl } = created.value.result;
  return [
    ...(request.state === 'pending' &&
    request.rail === fixtureRail &&
    request.connectorId === coinbaseConnectorId
      ? []
      : [
          `request was ${request.state} on ${request.rail} for ${request.connectorId}, expected pending on ${fixtureRail} for ${coinbaseConnectorId}`,
        ]),
    ...(setupGuideUrl === coinbaseSetupGuideUrl
      ? []
      : [`result named setup guide ${String(setupGuideUrl)}, expected ${coinbaseSetupGuideUrl}`]),
  ];
};

const connectionNamedCommandFailures = (observed: McpStdioSliceObservation): string[] => {
  const createdRead = firstConnectionRequest(observed);
  if (createdRead.kind === 'unanswered')
    return ['no pending connection request to name a command for'];
  const created = createdRead.value;
  const { requestId } = created.result.request;
  const named = z
    .object({ kind: z.literal('human-step'), command: z.string(), guidance: z.string() })
    .safeParse(created.next);
  const { humanPending } = observed.connection;
  return [
    ...(named.success && named.data.command === fulfillCommand(requestId)
      ? []
      : [`next was ${JSON.stringify(created.next)}, expected ${fulfillCommand(requestId)}`]),
    ...(named.success && named.data.guidance.includes(coinbaseSetupGuideUrl)
      ? []
      : ['next guidance does not name the Coinbase setup guide']),
    ...(/messaging|channel/iu.test(JSON.stringify(created))
      ? ['the connection request result mentions a messaging channel']
      : []),
    ...(humanPending.kind === 'ran' &&
    !isUnparsed(humanPending.requestIds) &&
    humanPending.requestIds.includes(requestId)
      ? []
      : [
          `stendar connections requests ${humanPending.kind === 'ran' ? `listed ${JSON.stringify(humanPending.requestIds)}` : 'did not run'}, expected it to list ${requestId}`,
        ]),
  ];
};

const connectionQueryFailures = (observed: McpStdioSliceObservation): string[] => {
  const created = firstConnectionRequest(observed);
  if (created.kind === 'unanswered') return ['no connection request to read'];
  const { requestId } = created.value.result.request;
  const read = succeededCall(observed.connection.read, enrollmentReadSchema);
  const list = succeededCall(observed.connection.list, enrollmentListSchema);
  const listed =
    list.kind === 'answered' ? list.value.result.items.map((item) => item.requestId) : undefined;
  return [
    ...(read.kind === 'answered' &&
    read.value.result.kind === 'visible' &&
    read.value.result.request.requestId === requestId &&
    read.value.result.request.state === 'pending'
      ? []
      : [
          `${enrollmentReadKind} returned ${JSON.stringify(observed.connection.read?.structuredContent ?? null)}, expected ${requestId} pending`,
        ]),
    ...(listed === undefined
      ? [`${enrollmentListKind} did not answer a list`]
      : JSON.stringify(listed) === JSON.stringify([requestId])
        ? []
        : [`${enrollmentListKind} listed ${JSON.stringify(listed)}, expected [${requestId}]`]),
  ];
};

const connectionOtherPrincipalFailures = ({ connection }: McpStdioSliceObservation): string[] => {
  const read = succeededCall(connection.otherRead, enrollmentReadSchema);
  return !isUnparsed(connection.otherRequestId) &&
    read.kind === 'answered' &&
    read.value.result.kind === 'unknown'
    ? []
    : [
        `reading another principal's request ${String(connection.otherRequestId)} returned ${JSON.stringify(connection.otherRead?.structuredContent ?? null)}, expected unknown`,
      ];
};

const InputSchemaNodeSchema = z
  .object({
    properties: z.record(z.string(), z.unknown()).optional(),
    oneOf: z.array(z.unknown()).optional(),
    anyOf: z.array(z.unknown()).optional(),
  })
  .loose();

const takesIdempotencyKey = (schema: unknown): boolean => {
  const node = InputSchemaNodeSchema.safeParse(schema);
  return (
    node.success &&
    (Object.hasOwn(node.data.properties ?? {}, 'idempotencyKey') ||
      [...(node.data.oneOf ?? []), ...(node.data.anyOf ?? [])].some(takesIdempotencyKey))
  );
};

const keyedTools = (observed: McpStdioSliceObservation): readonly string[] => [
  ...new Set(
    protocols.flatMap((protocol) =>
      observed.sessions[protocol].tools
        .filter((tool) => takesIdempotencyKey(tool.inputSchema))
        .map((tool) => tool.name),
    ),
  ),
];

interface KeyedRecord {
  readonly id: string;
}

interface ReplayedRecord extends KeyedRecord {
  readonly replayed: boolean;
}

type KeyedRepeat =
  | {
      readonly kind: 'reports-replayed';
      readonly tool: string;
      readonly calls: readonly McpToolCallEvidence[];
      readonly record: z.ZodType<ReplayedRecord>;
    }
  | {
      readonly kind: 'lists-one-record';
      readonly tool: string;
      readonly calls: readonly McpToolCallEvidence[];
      readonly record: z.ZodType<KeyedRecord>;
      readonly list: McpToolCallEvidence | undefined;
      readonly listSchema: z.ZodType<readonly KeyedRecord[]>;
    };

const keyedRepeats = ({
  exchange,
  standing,
  emergency,
  connection,
}: McpStdioSliceObservation): readonly KeyedRepeat[] => [
  {
    kind: 'reports-replayed',
    tool: 'stendar_plan_propose',
    calls: exchange.proposals,
    record: proposedSchema.transform(({ result }) => ({
      id: result.action.id,
      replayed: result.replayed,
    })),
  },
  {
    kind: 'lists-one-record',
    tool: 'stendar_control_request_create',
    calls: standing.requests,
    record: requestedSchema.transform(({ result }) => ({ id: result.request.id })),
    list: standing.requestList,
    listSchema: requestListQuerySchema.transform(({ result }) => result.requests),
  },
  {
    kind: 'reports-replayed',
    tool: 'stendar_connection_request_create',
    calls: connection.requests,
    record: connectionRequestedSchema.transform(({ result }) => ({
      id: result.request.requestId,
      replayed: result.replayed,
    })),
  },
  {
    kind: 'reports-replayed',
    tool: 'stendar_action_cancel',
    calls: emergency.cancels,
    record: cancelledSchema.transform(({ result }) => ({
      id: result.request.id,
      replayed: result.replayed,
    })),
  },
  {
    kind: 'reports-replayed',
    tool: 'stendar_emergency_stop',
    calls: emergency.stops,
    record: stoppedSchema.transform(({ result }) => ({
      id: result.restrictionId,
      replayed: result.replayed,
    })),
  },
];

const notRepeated = (tool: string) =>
  `${tool} takes an idempotencyKey, but it was not called twice with the same arguments`;

const repeatedRecordFailures = <Record extends KeyedRecord>(
  tool: string,
  calls: readonly McpToolCallEvidence[],
  record: z.ZodType<Record>,
  proof: (first: Record, repeated: Record) => string[],
): string[] => {
  const [first, repeated] = calls;
  if (
    first === undefined ||
    repeated === undefined ||
    first.name !== tool ||
    repeated.name !== tool ||
    typeof first.arguments.idempotencyKey !== 'string' ||
    JSON.stringify(first.arguments) !== JSON.stringify(repeated.arguments)
  ) {
    return [notRepeated(tool)];
  }
  const firstRecord = succeededCall(first, record);
  if (firstRecord.kind === 'unanswered') {
    return [
      `the first call of ${tool} did not succeed: ${JSON.stringify(first.structuredContent)}`,
    ];
  }
  const repeatedRecord = succeededCall(repeated, record);
  if (repeatedRecord.kind === 'unanswered') {
    return [
      `the same-key repeat of ${tool} did not succeed: ${JSON.stringify(repeated.structuredContent)}`,
    ];
  }
  if (repeatedRecord.value.id !== firstRecord.value.id) {
    return [
      `the same-key repeat of ${tool} returned ${repeatedRecord.value.id}, expected the first call's record ${firstRecord.value.id}`,
    ];
  }
  return proof(firstRecord.value, repeatedRecord.value);
};

const sameKeyRepeatFailures = (tool: string, repeat: KeyedRepeat | undefined): string[] => {
  if (repeat === undefined) return [notRepeated(tool)];
  switch (repeat.kind) {
    case 'reports-replayed':
      return repeatedRecordFailures(tool, repeat.calls, repeat.record, (first, repeated) =>
        !first.replayed && repeated.replayed
          ? []
          : [
              `the same-key repeat of ${tool} reported replayed ${String(repeated.replayed)} after a first call with replayed ${String(first.replayed)}, expected false then true`,
            ],
      );
    case 'lists-one-record':
      return repeatedRecordFailures(tool, repeat.calls, repeat.record, (first) => {
        const listed = succeededCall(repeat.list, repeat.listSchema);
        if (listed.kind === 'unanswered') {
          return [
            `the list after the same-key repeat of ${tool} did not succeed: ${JSON.stringify(listed.returned)}`,
          ];
        }
        const ids = listed.value.map(({ id }) => id);
        return ids.length === 1 && ids[0] === first.id
          ? []
          : [
              `after the same-key repeat of ${tool}, the list held ${JSON.stringify(ids)}, expected only the first call's record ${first.id}`,
            ];
      });
  }
};

const keyedToolsRepeatFailures = (observed: McpStdioSliceObservation): string[] => {
  const keyed = keyedTools(observed);
  if (keyed.length === 0) return ['tools/list named no tool whose input takes an idempotencyKey'];
  const repeats = keyedRepeats(observed);
  return keyed.flatMap((tool) =>
    sameKeyRepeatFailures(
      tool,
      repeats.find((repeat) => repeat.tool === tool),
    ),
  );
};

export const mcpStdioSliceInvariants = (observed: McpStdioSliceObservation): InvariantResult[] => [
  verdict(
    'mcp-audit-initial-chain',
    observed.initialAuditVerified ? [] : ['initial audit chain did not verify'],
  ),
  verdict(
    'mcp-tools-list-2026-07-28',
    toolsListFailures('2026-07-28', observed.sessions['2026-07-28']),
  ),
  verdict(
    'mcp-tools-list-2025-06-18',
    toolsListFailures('2025-06-18', observed.sessions['2025-06-18']),
  ),
  verdict('mcp-capabilities-agent-principal', principalFailures(observed)),
  verdict('mcp-capabilities-response-size-recorded', responseSizeFailures(observed)),
  verdict('mcp-query-reads-self-and-action-list', readFailures(observed)),
  verdict('mcp-query-waits-on-cli-created-action', waitFailures(observed)),
  verdict('mcp-query-human-only-kind-unknown', humanOnlyFailures(observed)),
  verdict('mcp-exchange-proposal-awaits-human', awaitsHumanFailures(observed)),
  verdict('mcp-exchange-human-runs-named-decision-command', namedDecisionFailures(observed)),
  verdict('mcp-exchange-query-follows-action-out-of-approval', followFailures(observed)),
  verdict('mcp-exchange-one-venue-submission', venueFailures(observed)),
  verdict('mcp-standing-request-names-decide-command', requestNamesDecisionFailures(observed)),
  verdict('mcp-standing-human-runs-named-accept-command', namedAcceptFailures(observed)),
  verdict('mcp-standing-query-shows-authorization', grantShownFailures(observed)),
  verdict(
    'mcp-standing-inside-limits-executes-under-authorization',
    insideLimitsFailures(observed),
  ),
  verdict('mcp-standing-above-limits-awaits-approval', aboveLimitsFailures(observed)),
  verdict('mcp-cancel-awaiting-action-reads-cancelled', cancelFailures(observed)),
  verdict('mcp-emergency-stop-names-resume-commands', stopNamesResumeFailures(observed)),
  verdict('mcp-emergency-stop-cancels-pending-proposal', stopCancelsPendingFailures(observed)),
  verdict('mcp-emergency-later-proposal-denied', deniedFailures(observed)),
  verdict('mcp-emergency-human-runs-named-resume-commands', humanResumeFailures(observed)),
  verdict(
    'mcp-emergency-proposal-after-resume-routes-to-human',
    routedAfterResumeFailures(observed),
  ),
  verdict(
    'mcp-emergency-stop-repeated-after-resume-changes-nothing',
    stopAfterResumeFailures(observed),
  ),
  verdict('mcp-connection-request-missing-scope', connectionMissingScopeFailures(observed)),
  verdict('mcp-connection-request-pending-on-fixture-rail', connectionPendingFailures(observed)),
  verdict('mcp-connection-request-names-fulfill-command', connectionNamedCommandFailures(observed)),
  verdict('mcp-connection-query-reads-and-lists-request', connectionQueryFailures(observed)),
  verdict(
    'mcp-connection-query-other-principal-unknown',
    connectionOtherPrincipalFailures(observed),
  ),
  verdict('mcp-keyed-tools-repeat-same-key', keyedToolsRepeatFailures(observed)),
  verdict(
    'mcp-no-credential-secret',
    observed.secretFound.map((artifact) => `${artifact} contains credential material`),
  ),
  verdict(
    'mcp-audit-final-chain',
    observed.finalAuditVerified ? [] : ['final audit chain did not verify'],
  ),
];

export const writeCredentialFile = (
  context: ScenarioContext,
  secret: string,
  name: string = credentialName,
): void => {
  const directory = join(context.scratchRoot, 'config', 'agent-credentials');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const path = join(directory, `${name}.credential`);
  writeFileSync(path, `${secret}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
};

export const scratchMcpLaunch = (
  context: ScenarioContext,
  input: {
    readonly credential: string;
    readonly protocol: McpProtocolRevision;
    readonly stderrArtifact: string;
  },
) => ({
  command: context.mcp.command,
  args: [...context.mcp.args, '--credential', input.credential],
  cwd: context.root,
  env: {
    ...inheritedProcessEnvironment(),
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(context.scratchRoot, 'config'),
    STENDAR_LOCAL_RUNTIME_STATE_DIR: join(context.scratchRoot, 'state'),
  },
  protocol: input.protocol,
  stderrPath: join(context.evidenceRoot, input.stderrArtifact),
  signal: context.signal,
});

export const runSession = (
  context: ScenarioContext,
  protocol: McpProtocolRevision,
  calls: readonly McpToolCall[],
  artifacts: { readonly session: string; readonly stderr: string } = {
    session: sessionArtifact(protocol),
    stderr: stderrArtifact(protocol),
  },
  credential: string = credentialName,
  elicitationReply?: McpElicitationReply,
  appDecision?: McpAppDecision,
) =>
  driveMcpStdio({
    ...scratchMcpLaunch(context, { credential, protocol, stderrArtifact: artifacts.stderr }),
    calls,
    ...(elicitationReply === undefined ? {} : { elicitationReply }),
    ...(appDecision === undefined ? {} : { appDecision }),
    outputPath: join(context.evidenceRoot, artifacts.session),
  });

const namedCommandSchema = z.object({
  kind: z.literal('human-step'),
  command: z.string().startsWith('stendar '),
});

const decidedActionSchema = z.object({ actionId: z.string() });

const decidedAction = (output: unknown): string | typeof unparsed => {
  const decided = decidedActionSchema.safeParse(output);
  return decided.success ? decided.data.actionId : unparsed;
};

const proposeCallFor = (planned: McpToolCallEvidence | undefined, idempotencyKey: string) => {
  const plan = succeededCall(planned, plannedSchema);
  if (plan.kind === 'unanswered') return undefined;
  const { planId, planDigest } = plan.value.result;
  return { name: 'stendar_plan_propose', arguments: { idempotencyKey, planId, planDigest } };
};

const cliArgs = (command: string): readonly string[] => {
  const split = posixWords(command);
  if (split.kind === 'unsupported') {
    throw new Error(`the advised command ${command} is not a simple command line`);
  }
  return split.words.slice(1);
};

const humanArgs = (command: string, decision: '--approve' | '--accept') => [
  ...cliArgs(command),
  decision,
];

const runExchange = async (
  context: ScenarioContext,
  agentSession: ReturnType<typeof createAgentSession>,
): Promise<McpExchangeObservation> => {
  const planned = await runSession(
    context,
    exchangeProtocol,
    [{ name: 'stendar_exchange_plan', arguments: buyPlanInput(exchangeBuy) }],
    exchangeSessions.plan,
  );
  const plan = planned.calls[0];
  const unfinished = {
    plan,
    proposals: [],
    decision: { kind: 'not-run' } as const,
    follow: undefined,
    venueRequests: [],
  };
  const proposeCall = proposeCallFor(plan, proposalKey);
  if (proposeCall === undefined) return unfinished;
  const proposed = await runSession(
    context,
    exchangeProtocol,
    [proposeCall, proposeCall],
    exchangeSessions.propose,
  );
  const proposal = succeededCall(proposed.calls[0], proposedSchema);
  if (proposal.kind === 'unanswered') return { ...unfinished, proposals: proposed.calls };
  const named = namedCommandSchema.safeParse(proposal.value.next);
  if (!named.success) return { ...unfinished, proposals: proposed.calls };
  const { command } = named.data;
  const ran = humanArgs(command, '--approve');
  const decided = await approveAtTerminal(context, ran);
  context.writeEvidence(
    'mcp-12-human-decide.json',
    JSON.stringify({ command, ran, result: commandEvidence(decided.result) }),
  );
  const { action } = proposal.value.result;
  const followed = await runSession(
    context,
    exchangeProtocol,
    [
      {
        name: 'stendar_query',
        arguments: {
          kind: 'action.read',
          arguments: { actionId: action.id },
          wait: {
            recordType: 'action',
            recordId: action.id,
            lastObservedVersion: action.version,
            durationMs: requestedWaitMs,
          },
        },
      },
    ],
    exchangeSessions.follow,
  );
  await waitForAction(agentSession, action.id, ['succeeded']);
  const venue = await venueRecord(context);
  context.writeEvidence('mcp-15-venue-record.json', JSON.stringify(venue));
  return {
    plan,
    proposals: proposed.calls,
    decision: {
      kind: 'ran',
      printed: commandOutputKind(decided),
      actionId: decidedAction(decided.output),
    },
    follow: followed.calls[0],
    venueRequests: venue.requests,
  };
};

const standingAcceptPrompt = 'Accept this standing authorization? Type yes to continue: ';

export const standingTermsShownBeforeAccept = (transcript: string): boolean => {
  const prompt = transcript.indexOf(standingAcceptPrompt);
  if (prompt < 0) return false;
  const shown = transcript.slice(0, prompt);
  return (
    shown.includes('Standing authorization') &&
    shown.includes('Any agent with a shell on this OS account can use this standing authorization.')
  );
};

const acceptedDecisionSchema = z.object({
  kind: z.literal('decided'),
  outcome: z.string(),
  request: z.object({ id: z.string() }),
});

const runStanding = async (
  context: ScenarioContext,
  agentSession: ReturnType<typeof createAgentSession>,
  principalId: string,
): Promise<McpStandingObservation> => {
  const requestCall: McpToolCall = {
    name: 'stendar_control_request_create',
    arguments: {
      idempotencyKey: controlRequestKey,
      proposal: {
        kind: 'create_standing_authorization',
        document: liveSmokeGrantDocument({
          principalId,
          expiresAt: new Date(Date.now() + standingGrantValidityMs).toISOString(),
        }),
      },
    },
  };
  const requested = await runSession(
    context,
    exchangeProtocol,
    [
      requestCall,
      requestCall,
      { name: 'stendar_query', arguments: { kind: controlRequestListKind } },
    ],
    standingSessions.request,
  );
  const [firstRequest, repeatedRequest, requestList] = requested.calls;
  const requests = observedCalls(firstRequest, repeatedRequest);
  const unfinished: McpStandingObservation = {
    requests,
    requestList,
    acceptance: { kind: 'not-run' },
    grants: undefined,
    inside: { proposal: undefined, finalState: null },
    above: undefined,
  };
  const request = succeededCall(firstRequest, requestedSchema);
  if (request.kind === 'unanswered') return unfinished;
  const named = namedCommandSchema.safeParse(request.value.next);
  if (!named.success) return unfinished;
  const { command } = named.data;
  const ran = humanArgs(command, '--accept');
  const accepted = await runCliAtTerminal(context, {
    args: ran,
    confirmations: [{ prompt: standingAcceptPrompt, input: 'yes' }],
  });
  context.writeEvidence(
    'mcp-18-human-accept.json',
    JSON.stringify({ command, ran, result: terminalEvidence(accepted) }),
  );
  const acceptedOutput = observedStdout(accepted);
  const decided = acceptedDecisionSchema.safeParse(acceptedOutput).data;
  const acceptance = {
    kind: 'ran',
    printed: outputKind(acceptedOutput, `exit ${accepted.status ?? 'null'}`),
    outcome: decided?.outcome ?? null,
    requestId: decided?.request.id ?? null,
    termsShown: standingTermsShownBeforeAccept(accepted.transcript),
  } as const;
  const planned = await runSession(
    context,
    exchangeProtocol,
    [
      { name: 'stendar_query', arguments: { kind: standingListKind } },
      { name: 'stendar_exchange_plan', arguments: buyPlanInput(insideLimitsBuy) },
      { name: 'stendar_exchange_plan', arguments: buyPlanInput(aboveLimitsBuy) },
    ],
    standingSessions.plan,
  );
  const [grants, insidePlan, abovePlan] = planned.calls;
  const insideCall = proposeCallFor(insidePlan, 'mcp-standing-inside-01');
  const aboveCall = proposeCallFor(abovePlan, 'mcp-standing-above-01');
  if (insideCall === undefined || aboveCall === undefined) {
    return { ...unfinished, acceptance, grants };
  }
  const proposed = await runSession(
    context,
    exchangeProtocol,
    [insideCall, aboveCall],
    standingSessions.propose,
  );
  const [inside, above] = proposed.calls;
  const insideProposal = succeededCall(inside, coveredProposalSchema);
  const final =
    insideProposal.kind === 'unanswered'
      ? undefined
      : await waitForAction(agentSession, insideProposal.value.result.action.id, ['succeeded']);
  context.writeEvidence('mcp-23-standing-inside-final.json', JSON.stringify(final ?? null));
  return {
    requests,
    requestList,
    acceptance,
    grants,
    inside: { proposal: inside, finalState: final?.state ?? null },
    above,
  };
};

const resumeStepsSchema = z.object({
  kind: z.literal('human-steps'),
  commands: z.array(z.string().startsWith('stendar ')).min(1),
});

const observedCalls = (
  ...calls: readonly (McpToolCallEvidence | undefined)[]
): readonly McpToolCallEvidence[] =>
  calls.filter((call): call is McpToolCallEvidence => call !== undefined);

const capabilitiesPrincipalId = (session: McpStdioEvidence) =>
  capabilitiesSchema.safeParse(session.capabilities.structuredContent).data?.result.principal
    .principalId;

const runEmergency = async (
  context: ScenarioContext,
  observed: {
    readonly waiting: McpStdioSliceObservation['action'];
    readonly session: McpStdioEvidence;
    readonly standing: McpStandingObservation;
  },
): Promise<McpEmergencyObservation> => {
  const unfinished: McpEmergencyObservation = {
    cancels: [],
    cancelledRead: undefined,
    stops: [],
    stoppedRead: undefined,
    denied: undefined,
    resume: { kind: 'not-run' },
    routed: undefined,
    stopAfterResume: undefined,
    listedAfterStop: undefined,
  };
  const aboveRead = succeededCall(observed.standing.above, coveredProposalSchema);
  const principalId = capabilitiesPrincipalId(observed.session);
  if (aboveRead.kind === 'unanswered' || principalId === undefined) return unfinished;
  const above = aboveRead.value.result.action.id;
  const readCall = (actionId: string): McpToolCall => ({
    name: 'stendar_query',
    arguments: { kind: 'action.read', arguments: { actionId } },
  });
  const cancelCall: McpToolCall = {
    name: 'stendar_action_cancel',
    arguments: { idempotencyKey: cancelKey, actionId: above },
  };
  const stopCall: McpToolCall = {
    name: 'stendar_emergency_stop',
    arguments: {
      idempotencyKey: stopKey,
      scope: { kind: 'self', principalKind: 'agent', principalId },
    },
  };
  const emergencySession = await runSession(
    context,
    exchangeProtocol,
    [
      cancelCall,
      cancelCall,
      readCall(above),
      stopCall,
      stopCall,
      readCall(observed.waiting.id),
      { name: 'stendar_exchange_plan', arguments: buyPlanInput(aboveLimitsBuy) },
    ],
    emergencySessions.stop,
  );
  const [cancel, cancelRepeat, cancelledRead, stop, stopRepeat, stoppedRead, deniedPlan] =
    emergencySession.calls;
  const afterStop = {
    ...unfinished,
    cancels: observedCalls(cancel, cancelRepeat),
    cancelledRead,
    stops: observedCalls(stop, stopRepeat),
    stoppedRead,
  };
  const deniedCall = proposeCallFor(deniedPlan, 'mcp-emergency-denied-01');
  const denied =
    deniedCall === undefined
      ? undefined
      : (await runSession(context, exchangeProtocol, [deniedCall], emergencySessions.denied))
          .calls[0];
  const stopped = succeededCall(stop, stoppedSchema);
  if (stopped.kind === 'unanswered') return { ...afterStop, denied };
  const namedResume = resumeStepsSchema.safeParse(stopped.value.next);
  if (!namedResume.success) return { ...afterStop, denied };
  const { commands } = namedResume.data;
  const runs = [];
  for (const command of commands) {
    const ran = cliArgs(command);
    runs.push({ command, ran, run: await runHuman(context, ran) });
  }
  context.writeEvidence(
    'mcp-28-human-resume.json',
    JSON.stringify(
      runs.map(({ command, ran, run }) => ({ command, ran, result: commandEvidence(run.result) })),
    ),
  );
  const resume = {
    kind: 'ran',
    commands,
    printed: runs.map(({ run }) => commandOutputKind(run)),
  } as const;
  const replanned = await runSession(
    context,
    exchangeProtocol,
    [{ name: 'stendar_exchange_plan', arguments: buyPlanInput(aboveLimitsBuy) }],
    emergencySessions.plan,
  );
  const routedCall = proposeCallFor(replanned.calls[0], 'mcp-emergency-resumed-01');
  if (routedCall === undefined) return { ...afterStop, denied, resume };
  const [routed, stopAfterResume, listedAfterStop] = (
    await runSession(
      context,
      exchangeProtocol,
      [routedCall, stopCall, { name: 'stendar_query', arguments: { kind: 'action.list' } }],
      emergencySessions.propose,
    )
  ).calls;
  return { ...afterStop, denied, resume, routed, stopAfterResume, listedAfterStop };
};

const pendingListSchema = z.object({
  kind: z.literal('listed'),
  items: z.array(z.object({ requestId: z.string() })),
});

const pendingRequestIds = (output: unknown): readonly string[] | typeof unparsed => {
  const pending = pendingListSchema.safeParse(output);
  return pending.success ? pending.data.items.map((item) => item.requestId) : unparsed;
};

const connectionRequestCall = (idempotencyKey: string): McpToolCall => ({
  name: 'stendar_connection_request_create',
  arguments: {
    idempotencyKey,
    kind: 'new_connection',
    connectorId: coinbaseConnectorId,
    rail: fixtureRail,
    label: 'MCP verifier account',
  },
});

const enrollmentReadCall = (requestId: string): McpToolCall => ({
  name: 'stendar_query',
  arguments: { kind: enrollmentReadKind, arguments: { requestId } },
});

const runConnection = async (
  context: ScenarioContext,
): Promise<{
  readonly observation: McpConnectionObservation;
  readonly secrets: readonly string[];
}> => {
  const unscopedSession = await runSession(
    context,
    exchangeProtocol,
    [connectionRequestCall('mcp-connection-unscoped-01')],
    connectionSessions.unscoped,
  );
  const requester = await issueAgent(context, 'Verifier MCP connections agent', [
    ...connectionAgentScopes,
  ]);
  writeCredentialFile(context, requester.secret, connectionsCredentialName);
  const other = await issueAgent(context, 'Verifier other connections agent', [
    ...connectionAgentScopes,
  ]);
  const otherSession = createAgentSession(context, other.secret);
  await waitForTrustedClock(otherSession, trustedClockDeadlineMilliseconds);
  const otherIdentity = freshIdentity('mcp-connection-other');
  const otherCreated = await otherSession.invoke(
    'connections.enrollment-request.create',
    {
      kind: 'new_connection',
      connectorId: coinbaseConnectorId,
      rail: fixtureRail,
      idempotencyKey: otherIdentity.idempotencyKey,
      callerRequestId: otherIdentity.requestId,
    },
    otherIdentity,
  );
  const otherCreatedRequest = z
    .object({ request: z.object({ requestId: z.string() }) })
    .safeParse(otherCreated.output);
  const otherRequestId = otherCreatedRequest.success
    ? otherCreatedRequest.data.request.requestId
    : unparsed;
  context.writeEvidence(
    'mcp-36-connection-other-request.json',
    JSON.stringify({ credentialId: other.credentialId, requestId: otherRequestId }),
  );
  const requestCall = connectionRequestCall(connectionRequestKey);
  const requested = await runSession(
    context,
    exchangeProtocol,
    [requestCall, requestCall],
    connectionSessions.request,
    connectionsCredentialName,
  );
  const unfinished: McpConnectionObservation = {
    unscoped: unscopedSession.calls[0],
    requests: requested.calls,
    read: undefined,
    list: undefined,
    otherRead: undefined,
    otherRequestId,
    humanPending: { kind: 'not-run' },
  };
  const created = succeededCall(requested.calls[0], connectionRequestedSchema);
  const secrets = [requester.secret, other.secret];
  if (created.kind === 'unanswered' || isUnparsed(otherRequestId))
    return { observation: unfinished, secrets };
  const { requestId } = created.value.result.request;
  const pending = await runHuman(context, ['connections', 'requests']);
  context.writeEvidence(
    'mcp-39-human-connection-requests.json',
    JSON.stringify(commandEvidence(pending.result)),
  );
  const followed = await runSession(
    context,
    exchangeProtocol,
    [
      enrollmentReadCall(requestId),
      { name: 'stendar_query', arguments: { kind: enrollmentListKind } },
      enrollmentReadCall(otherRequestId),
    ],
    connectionSessions.follow,
    connectionsCredentialName,
  );
  const [read, list, otherRead] = followed.calls;
  return {
    observation: {
      ...unfinished,
      read,
      list,
      otherRead,
      humanPending: {
        kind: 'ran',
        printed: commandOutputKind(pending),
        requestIds: pendingRequestIds(pending.output),
      },
    },
    secrets,
  };
};

const runMcpStdioSlice = async (context: ScenarioContext): Promise<InvariantResult[]> => {
  context.writeEvidence('mcp-01-enrollment.json', await enroll(context));
  const initialAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'mcp-02-audit-initial.json',
    JSON.stringify({ verified: initialAuditVerified }),
  );
  const agent = await issueAgent(context, 'Verifier MCP agent');
  context.writeEvidence(
    'mcp-03-credential-issue.json',
    JSON.stringify({ credentialId: agent.credentialId }),
  );
  writeCredentialFile(context, agent.secret);
  const agentSession = createAgentSession(context, agent.secret);
  const principalId = await agentPrincipalId(agentSession);
  const proposed = await proposeAcceptedBuy(agentSession, {
    terms: { quantity: '4', limitPrice: '1' },
    label: 'MCP wait',
    idempotencyPrefix: 'mcp-wait',
  });
  const action = { id: proposed.action.id, version: proposed.action.version };
  context.writeEvidence(
    'mcp-04-action-propose.json',
    JSON.stringify({ planned: proposed.planned, proposed: proposed.proposal }),
  );

  const calls = queryCalls(action);
  const sessions = {
    '2026-07-28': await runSession(context, '2026-07-28', calls),
    '2025-06-18': await runSession(context, '2025-06-18', calls),
  };
  context.writeEvidence(
    'mcp-07-response-size.json',
    JSON.stringify(
      Object.fromEntries(
        protocols.map((protocol) => [
          protocol,
          { textBytes: sessions[protocol].capabilities.textBytes },
        ]),
      ),
    ),
  );
  const exchange = await runExchange(context, agentSession);
  const standing = await runStanding(context, agentSession, principalId);
  const emergency = await runEmergency(context, {
    waiting: action,
    session: sessions[exchangeProtocol],
    standing,
  });
  const { observation: connection, secrets: connectionSecrets } = await runConnection(context);
  const secretFound = [
    ...protocols.flatMap((protocol) => [sessionArtifact(protocol), stderrArtifact(protocol)]),
    ...Object.values(exchangeSessions).flatMap(({ session, stderr }) => [session, stderr]),
    ...Object.values(standingSessions).flatMap(({ session, stderr }) => [session, stderr]),
    ...Object.values(emergencySessions).flatMap(({ session, stderr }) => [session, stderr]),
    ...Object.values(connectionSessions).flatMap(({ session, stderr }) => [session, stderr]),
  ].filter((artifact) => {
    const path = join(context.evidenceRoot, artifact);
    return existsSync(path) && fileContainsSecret(path, [agent.secret, ...connectionSecrets]);
  });

  const finalAuditVerified = await auditVerified(context);
  context.writeEvidence(
    'mcp-33-audit-final.json',
    JSON.stringify({ verified: finalAuditVerified }),
  );

  return mcpStdioSliceInvariants({
    initialAuditVerified,
    principalId,
    action,
    sessions,
    exchange,
    standing,
    emergency,
    connection,
    secretFound,
    finalAuditVerified,
  });
};

export const mcpStdioSliceScenario: ScenarioModule = {
  name: 'mcp-stdio-slice',
  invariantIds: [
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
  ],
  prerequisites: [],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'workspace',
    platforms: ['linux'],
    terminal: 'pseudo-terminal',
  },
  artifacts: [
    'mcp-01-enrollment.json',
    'mcp-02-audit-initial.json',
    'mcp-03-credential-issue.json',
    'mcp-04-action-propose.json',
    ...protocols.flatMap((protocol) => [sessionArtifact(protocol), stderrArtifact(protocol)]),
    'mcp-07-response-size.json',
    ...Object.values(exchangeSessions).flatMap(({ session, stderr }) => [session, stderr]),
    'mcp-12-human-decide.json',
    'mcp-15-venue-record.json',
    standingSessions.request.session,
    standingSessions.request.stderr,
    'mcp-18-human-accept.json',
    standingSessions.plan.session,
    standingSessions.plan.stderr,
    standingSessions.propose.session,
    standingSessions.propose.stderr,
    'mcp-23-standing-inside-final.json',
    emergencySessions.stop.session,
    emergencySessions.stop.stderr,
    emergencySessions.denied.session,
    emergencySessions.denied.stderr,
    'mcp-28-human-resume.json',
    emergencySessions.plan.session,
    emergencySessions.plan.stderr,
    emergencySessions.propose.session,
    emergencySessions.propose.stderr,
    'mcp-33-audit-final.json',
    connectionSessions.unscoped.session,
    connectionSessions.unscoped.stderr,
    'mcp-36-connection-other-request.json',
    connectionSessions.request.session,
    connectionSessions.request.stderr,
    'mcp-39-human-connection-requests.json',
    connectionSessions.follow.session,
    connectionSessions.follow.stderr,
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'verification-entry', venueConfiguration: baseVenueConfiguration() },
  phases: { mutation: runMcpStdioSlice },
};
