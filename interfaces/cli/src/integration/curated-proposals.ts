import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Command } from 'commander';
import type { ApprovalValidity } from '@stendar/control/authority/approval-settings';
import {
  PROPOSAL_DECISION_BEGIN_OPERATION,
  PROPOSAL_DECISION_DECIDE_OPERATION,
  PROPOSAL_ROUTING_RETRY_OPERATION,
  DecisionMaterialSchema,
  ProposalDecisionPromptSchema,
  decisionMaterialDigest,
  proposalDecisionChallengeMaterial,
  type DecisionMaterial,
  type PROPOSAL_DECISION_OUTCOMES,
  type ProposalDecisionPrompt,
} from '@stendar/control/authority/proposals';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import { posixWord } from '@stendar/control/contracts/shell-words';
import {
  CHALLENGE_BEGIN_METHOD,
  challengeLifetimeMilliseconds,
  maximumOutstandingChallengesPerHuman,
} from '@stendar/control/identity/sessions/assembly';
import { Effect } from 'effect';
import {
  approvalValidityFromText,
  changeState,
  containsSecretField,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedRuntime,
  integer,
  listLimit,
  malformed,
  output,
  record,
  type RecordValue,
  reportOutcomeUnknown,
  resultExitCode,
  secretFd,
  simple,
  succeededOrReported,
  text,
} from './curated-support.js';
import { automationRequested } from './login-passphrase.js';
import {
  advising,
  checkState,
  InvocationOutcomeUnknown,
  lostAnswerReport,
  daemonRefusal,
} from './outcome-unknown.js';
import {
  approvalPrompt,
  proposalTerms,
  reviewedProposalTerms,
  reviewPrompt,
} from './proposal-terms.js';
import {
  answerProposal,
  approvalRefusalText,
  confirmationPhrase,
  confirmProposalApproval,
  refuseProposalApproval,
  reportDeclined,
  unavailableTerminal,
  type ApprovalProof,
  type TermsConfirmationRuntime,
} from './terms-confirmation.js';

type ProposalOutcome = (typeof PROPOSAL_DECISION_OUTCOMES)[number];

export type ProposalDecision =
  | {
      readonly outcome: 'approved_once';
      readonly pinPolicyRevision: boolean;
      readonly approvalValidity: ApprovalValidity | null;
    }
  | { readonly outcome: Exclude<ProposalOutcome, 'approved_once'> };

export type ProposalsCommand =
  | {
      readonly kind: 'proposals-list';
      readonly limit: number | undefined;
      readonly cursor: string | undefined;
    }
  | {
      readonly kind: 'proposals-decide';
      readonly actionId: string;
      readonly decision: ProposalDecision;
    }
  | { readonly kind: 'proposals-review' }
  | { readonly kind: 'proposals-retry-routing'; readonly actionId: string };

const proposalsCommandKinds: ReadonlySet<string> = new Set<ProposalsCommand['kind']>([
  'proposals-list',
  'proposals-decide',
  'proposals-review',
  'proposals-retry-routing',
]);

export const isProposalsCommand = (command: {
  readonly kind: string;
}): command is ProposalsCommand => proposalsCommandKinds.has(command.kind);

const proposalsSuccessKinds: ReadonlySet<string> = new Set([
  'listed',
  'decided',
  'assigned',
  'assignment-exists',
]);

const PROPOSAL_ASSIGNMENTS_LIST_OPERATION = 'authority.proposal-assignments.list';
const decisionListPageLimit = 100;
const reviewMaxPages = 10;

const decisionFromOptions = (options: unknown): ProposalDecision => {
  const source = record(options) ?? {};
  const outcomes = [
    ...(source.approve === true ? (['approved_once'] as const) : []),
    ...(source.requestChanges === true ? (['changes_requested'] as const) : []),
    ...(source.reject === true ? (['rejected'] as const) : []),
  ];
  const [outcome] = outcomes;
  if (outcome === undefined || outcomes.length !== 1) {
    throw new Error('Choose exactly one of --approve, --request-changes, or --reject.');
  }
  const pinPolicyRevision = source.pinPolicy === true;
  if (outcome !== 'approved_once') {
    if (pinPolicyRevision || source.approvalValidity !== undefined) {
      throw new Error('--pin-policy and --approval-validity require --approve.');
    }
    return { outcome };
  }
  if (source.approvalValidity === undefined) {
    return { outcome, pinPolicyRevision, approvalValidity: null };
  }
  const approvalValidity =
    typeof source.approvalValidity === 'string'
      ? approvalValidityFromText(source.approvalValidity)
      : undefined;
  if (approvalValidity === undefined) {
    throw new Error(
      '--approval-validity must be no-expiry or a positive whole number of m, h, or d.',
    );
  }
  return { outcome, pinPolicyRevision, approvalValidity };
};

export const registerProposalsCommands = (
  program: Command,
  bind: CuratedBinder<ProposalsCommand>,
): void => {
  const proposals = program
    .command('proposals')
    .description('List, decide, and retry routing for pending proposals');
  bind(
    proposals
      .command('list')
      .option('--limit <n>')
      .option('--cursor <cursor>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'proposals-list',
          limit: listLimit(source.limit),
          cursor: text(source.cursor),
        },
        secretFd: secretFd(options),
      };
    },
  );
  bind(
    proposals
      .command('decide <actionId>')
      .option('--approve')
      .option('--request-changes')
      .option('--reject')
      .option('--pin-policy')
      .option('--approval-validity <value>')
      .option('--secret-fd <fd>'),
    (actionId, options) => {
      const decision = decisionFromOptions(options);
      const fd = secretFd(options);
      if (
        decision.outcome === 'approved_once' &&
        (automationRequested(options) || fd !== undefined)
      ) {
        throw new Error(
          '--approve reads the login passphrase and the approval at a terminal, so it cannot run with --automation or --secret-fd.',
        );
      }
      return {
        command: { kind: 'proposals-decide', actionId: text(actionId) ?? '', decision },
        secretFd: fd,
      };
    },
  );
  bind(proposals.command('review').option('--secret-fd <fd>'), (options) => {
    if (automationRequested(options) || secretFd(options) !== undefined) {
      throw new Error(
        'proposals review reads the login passphrase and every answer at a terminal. Run it at a terminal without --secret-fd.',
      );
    }
    return { command: { kind: 'proposals-review' } };
  });
  bind(
    proposals.command('retry-routing <actionId>').option('--secret-fd <fd>'),
    (actionId, options) => ({
      command: { kind: 'proposals-retry-routing', actionId: text(actionId) ?? '' },
      secretFd: secretFd(options),
    }),
  );
};

const invoke = (
  connection: CuratedConnection,
  operationId: string,
  input: unknown,
): Effect.Effect<unknown, unknown> =>
  changeState(connection, succeededOrReported, operationId, input);

const report = (runtime: CuratedRuntime, value: unknown): number => {
  if (record(value) === undefined || containsSecretField(value)) return malformed(runtime);
  output(runtime, value);
  return resultExitCode(value, proposalsSuccessKinds);
};

type ListedProposal =
  | { readonly kind: 'found'; readonly item: RecordValue }
  | { readonly kind: 'missing' }
  | { readonly kind: 'refused'; readonly result: unknown }
  | { readonly kind: 'malformed' };

const findListedProposal = (
  connection: CuratedConnection,
  actionId: string,
): Effect.Effect<ListedProposal, unknown> =>
  Effect.gen(function* () {
    const requestedCursors = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const page = yield* invoke(connection, PROPOSAL_ASSIGNMENTS_LIST_OPERATION, {
        limit: decisionListPageLimit,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const listed = record(page);
      if (listed === undefined) return { kind: 'malformed' };
      if (listed.kind !== 'listed') return { kind: 'refused', result: page };
      if (!Array.isArray(listed.proposals)) return { kind: 'malformed' };
      const item = listed.proposals
        .map((entry) => record(entry))
        .find((entry) => entry?.actionId === actionId);
      if (item !== undefined) return { kind: 'found', item };
      if (listed.nextCursor === null) return { kind: 'missing' };
      const nextCursor = text(listed.nextCursor);
      if (nextCursor === undefined || requestedCursors.has(nextCursor)) {
        return { kind: 'malformed' };
      }
      requestedCursors.add(nextCursor);
      cursor = nextCursor;
    }
  });

const challengeMaterial = (
  actionId: string,
  item: RecordValue,
): Readonly<Record<string, number>> | undefined => {
  const actionVersion = integer(item.actionVersion);
  const planDigest = text(item.planDigest);
  const materialDigest = text(item.materialDigest);
  const assignmentVersion = integer(item.assignmentVersion);
  const decisionEpoch = integer(item.decisionEpoch);
  const humanAuthorityEpoch = integer(item.humanAuthorityEpoch);
  if (
    actionVersion === undefined ||
    planDigest === undefined ||
    materialDigest === undefined ||
    assignmentVersion === undefined ||
    decisionEpoch === undefined ||
    humanAuthorityEpoch === undefined
  ) {
    return undefined;
  }
  try {
    return proposalDecisionChallengeMaterial({
      actionId,
      actionVersion,
      planDigest,
      materialDigest,
      assignmentVersion,
      decisionEpoch,
      humanAuthorityEpoch,
    });
  } catch (cause) {
    if (cause instanceof TypeError) return undefined;
    throw cause;
  }
};

const begunChallenge = (begun: RecordValue) => {
  const challengeId = text(begun.challengeId);
  const challenge = text(begun.challenge);
  const expected = record(begun.expected);
  const actionVersion = integer(expected?.actionVersion);
  const planDigest = text(expected?.planDigest);
  const assignmentVersion = integer(expected?.assignmentVersion);
  if (
    challengeId === undefined ||
    challenge === undefined ||
    actionVersion === undefined ||
    planDigest === undefined ||
    assignmentVersion === undefined
  ) {
    return undefined;
  }
  return { challengeId, challenge, actionVersion, planDigest, assignmentVersion };
};

interface SignedProposalChallenge {
  readonly actionId: string;
  readonly material: DecisionMaterial | undefined;
  readonly materialDigest: string;
  readonly expectations: Readonly<Record<string, unknown>>;
  readonly signed: Readonly<Record<string, unknown>>;
}

type ProposalVerdict =
  | {
      readonly outcome: 'approved_once';
      readonly proof: ApprovalProof;
      readonly pinPolicyRevision: boolean;
      readonly approvalValidity: ApprovalValidity | null;
    }
  | { readonly outcome: Exclude<ProposalOutcome, 'approved_once'> };

type DecisionResult =
  | { readonly kind: 'result'; readonly result: unknown }
  | { readonly kind: 'malformed' };

const decisionResult = (
  connection: CuratedConnection,
  challenge: SignedProposalChallenge,
  verdict: ProposalVerdict,
): Effect.Effect<DecisionResult, unknown> => {
  const answered = (result: unknown): DecisionResult => ({ kind: 'result', result });
  if (verdict.outcome !== 'approved_once') {
    return Effect.map(
      invoke(connection, 'authority.proposal-decision.decline', {
        ...challenge.expectations,
        outcome: verdict.outcome,
        ...challenge.signed,
      }),
      answered,
    );
  }
  if (
    challenge.material === undefined ||
    decisionMaterialDigest(challenge.material) !== challenge.materialDigest ||
    verdict.proof.requestId !== challenge.actionId ||
    !isDeepStrictEqual(verdict.proof.proposal, challenge.material)
  ) {
    return Effect.succeed({ kind: 'malformed' });
  }
  return Effect.map(
    invoke(connection, 'authority.proposal-decision.approve', {
      ...challenge.expectations,
      pinPolicyRevision: verdict.pinPolicyRevision,
      approvalValidity: verdict.approvalValidity,
      ...challenge.signed,
    }),
    answered,
  );
};

export const submitProposalDecision = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
  challenge: SignedProposalChallenge,
  verdict: ProposalVerdict,
): Effect.Effect<number, unknown> =>
  Effect.map(decisionResult(connection, challenge, verdict), (decided) =>
    decided.kind === 'malformed' ? malformed(runtime) : report(runtime, decided.result),
  );

interface PromptExpectation {
  readonly actionId: string;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly challengePlanDigest: string;
}

type BegunPrompt =
  | { readonly kind: 'prompt'; readonly prompt: ProposalDecisionPrompt }
  | { readonly kind: 'unusable' };

const begunPrompt = (begun: RecordValue, expected: PromptExpectation): BegunPrompt => {
  const parsed = ProposalDecisionPromptSchema.safeParse(begun.prompt);
  if (!parsed.success) return { kind: 'unusable' };
  const prompt = parsed.data;
  return prompt.requestId === expected.actionId &&
    prompt.revisionDigest === expected.planDigest &&
    prompt.revisionDigest === expected.challengePlanDigest &&
    prompt.disclosureDigest === expected.materialDigest
    ? { kind: 'prompt', prompt }
    : { kind: 'unusable' };
};

const verdictOf = (
  runtime: TermsConfirmationRuntime,
  decision: ProposalDecision,
  actionId: string,
  begun: BegunPrompt,
): Effect.Effect<
  | { readonly kind: 'decided'; readonly verdict: ProposalVerdict }
  | { readonly kind: 'refused'; readonly exitCode: number }
> =>
  Effect.gen(function* () {
    if (decision.outcome !== 'approved_once') {
      return { kind: 'decided', verdict: { outcome: decision.outcome } };
    }
    if (begun.kind === 'unusable') return { kind: 'refused', exitCode: malformed(runtime) };
    const { material } = begun.prompt;
    const confirmed = yield* confirmProposalApproval(runtime, {
      actionId,
      material,
      ...proposalTerms(actionId, material),
      disclosures: [],
      prompt: approvalPrompt,
      phrase: confirmationPhrase,
    });
    if (confirmed.kind === 'refused') return confirmed;
    return {
      kind: 'decided',
      verdict: {
        outcome: decision.outcome,
        proof: confirmed.proof,
        pinPolicyRevision: decision.pinPolicyRevision,
        approvalValidity: decision.approvalValidity,
      },
    };
  });

interface BegunDecision {
  readonly kind: 'begun';
  readonly actionId: string;
  readonly materialVersions: Readonly<Record<string, number>>;
  readonly materialDigest: string;
  readonly challenge: NonNullable<ReturnType<typeof begunChallenge>>;
  readonly prompt: BegunPrompt;
}

type DecisionStart =
  | BegunDecision
  | { readonly kind: 'answered'; readonly result: unknown }
  | { readonly kind: 'malformed' };

const beginDecision = (
  connection: CuratedConnection,
  actionId: string,
  item: RecordValue,
): Effect.Effect<DecisionStart, unknown> =>
  Effect.gen(function* () {
    const materialVersions = challengeMaterial(actionId, item);
    const listedPlanDigest = text(item.planDigest);
    const materialDigest = text(item.materialDigest);
    if (
      materialVersions === undefined ||
      listedPlanDigest === undefined ||
      materialDigest === undefined
    ) {
      return { kind: 'malformed' };
    }
    const proofPayload = canonicalJsonBytes({
      materialVersions,
      operation: PROPOSAL_DECISION_DECIDE_OPERATION,
    });
    const proofRequestId = `decision-proof-${randomBytes(12).toString('hex')}`;
    const begun = yield* invoke(connection, PROPOSAL_DECISION_BEGIN_OPERATION, {
      actionId,
      sessionId: connection.session.sessionId,
      proof: connection.sessionProof(CHALLENGE_BEGIN_METHOD, proofPayload, proofRequestId),
    });
    const started = record(begun);
    if (started === undefined || containsSecretField(begun)) return { kind: 'malformed' };
    if (started.kind !== 'begun') return { kind: 'answered', result: begun };
    const challenge = begunChallenge(started);
    if (challenge === undefined) return { kind: 'malformed' };
    return {
      kind: 'begun',
      actionId,
      materialVersions,
      materialDigest,
      challenge,
      prompt: begunPrompt(started, {
        actionId,
        planDigest: listedPlanDigest,
        materialDigest,
        challengePlanDigest: challenge.planDigest,
      }),
    };
  });

const signedChallenge = (
  connection: CuratedConnection,
  begun: BegunDecision,
): SignedProposalChallenge => {
  const { actionId, challenge } = begun;
  return {
    actionId,
    material: begun.prompt.kind === 'prompt' ? begun.prompt.prompt.material : undefined,
    materialDigest: begun.materialDigest,
    expectations: {
      actionId,
      expectedActionVersion: challenge.actionVersion,
      expectedPlanDigest: challenge.planDigest,
      expectedAssignmentVersion: challenge.assignmentVersion,
    },
    signed: {
      sessionId: connection.session.sessionId,
      challengeId: challenge.challengeId,
      challenge: challenge.challenge,
      signature: connection.decisionSignature({
        challengeId: challenge.challengeId,
        challenge: challenge.challenge,
        operation: PROPOSAL_DECISION_DECIDE_OPERATION,
        materialVersions: begun.materialVersions,
      }),
    },
  };
};

const decideProposal = (
  command: Extract<ProposalsCommand, { readonly kind: 'proposals-decide' }>,
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const { actionId, decision } = command;
    if (decision.outcome === 'approved_once') {
      const unavailable = unavailableTerminal(runtime.input, runtime.stderr);
      if (unavailable !== undefined) {
        return refuseProposalApproval(runtime, {
          actionId,
          confirmation: unavailable,
          phrase: confirmationPhrase,
        });
      }
    }
    const listed = yield* findListedProposal(connection, actionId);
    if (listed.kind === 'malformed') return malformed(runtime);
    if (listed.kind === 'refused') return report(runtime, listed.result);
    if (listed.kind === 'missing') {
      output(runtime, { kind: 'unknown', actionId });
      return 2;
    }
    const begun = yield* beginDecision(connection, actionId, listed.item);
    if (begun.kind === 'malformed') return malformed(runtime);
    if (begun.kind === 'answered') return report(runtime, begun.result);
    const verdict = yield* verdictOf(runtime, decision, actionId, begun.prompt);
    if (verdict.kind === 'refused') return verdict.exitCode;
    return yield* submitProposalDecision(
      runtime,
      connection,
      signedChallenge(connection, begun),
      verdict.verdict,
    );
  });

interface WaitingProposal {
  readonly actionId: string;
  readonly item: RecordValue;
  readonly material: DecisionMaterial;
  readonly materialVersions: Readonly<Record<string, number>>;
}

type WaitingProposals =
  | {
      readonly kind: 'listed';
      readonly newestFirst: readonly WaitingProposal[];
      readonly more: boolean;
    }
  | { readonly kind: 'refused'; readonly result: unknown }
  | { readonly kind: 'malformed' };

type WaitingEntry =
  | { readonly kind: 'waiting'; readonly proposal: WaitingProposal }
  | { readonly kind: 'malformed' };

const malformedEntry: WaitingEntry = { kind: 'malformed' };

const waitingProposal = (entry: unknown): WaitingEntry => {
  const item = record(entry);
  const actionId = text(item?.actionId);
  if (item === undefined || actionId === undefined) return malformedEntry;
  const parsed = DecisionMaterialSchema.safeParse(item.material);
  const materialVersions = challengeMaterial(actionId, item);
  if (
    !parsed.success ||
    materialVersions === undefined ||
    decisionMaterialDigest(parsed.data) !== text(item.materialDigest)
  ) {
    return malformedEntry;
  }
  return {
    kind: 'waiting',
    proposal: { actionId, item, material: parsed.data, materialVersions },
  };
};

type PageVisit = 'next' | 'found' | 'malformed';

type AssignmentWalk =
  | { readonly kind: 'walked'; readonly found: boolean; readonly more: boolean }
  | { readonly kind: 'refused'; readonly result: unknown }
  | { readonly kind: 'malformed' };

const walkAssignments = (
  connection: CuratedConnection,
  visit: (entries: readonly unknown[]) => PageVisit,
): Effect.Effect<AssignmentWalk, unknown> =>
  Effect.gen(function* () {
    const requestedCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < reviewMaxPages; page += 1) {
      const read = yield* invoke(connection, PROPOSAL_ASSIGNMENTS_LIST_OPERATION, {
        limit: decisionListPageLimit,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const listed = record(read);
      if (listed === undefined || containsSecretField(read)) return { kind: 'malformed' };
      if (listed.kind !== 'listed') return { kind: 'refused', result: read };
      if (!Array.isArray(listed.proposals)) return { kind: 'malformed' };
      const visited = visit(listed.proposals);
      if (visited === 'malformed') return { kind: 'malformed' };
      if (visited === 'found') return { kind: 'walked', found: true, more: false };
      if (listed.nextCursor === null) return { kind: 'walked', found: false, more: false };
      const nextCursor = text(listed.nextCursor);
      if (nextCursor === undefined || requestedCursors.has(nextCursor)) {
        return { kind: 'malformed' };
      }
      requestedCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return { kind: 'walked', found: false, more: true };
  });

const waitingProposals = (
  connection: CuratedConnection,
): Effect.Effect<WaitingProposals, unknown> => {
  const newestFirst: WaitingProposal[] = [];
  const seen = new Set<string>();
  const visit = (entries: readonly unknown[]): PageVisit => {
    for (const entry of entries) {
      const read = waitingProposal(entry);
      if (read.kind === 'malformed') return 'malformed';
      const { proposal } = read;
      if (!seen.has(proposal.actionId)) {
        seen.add(proposal.actionId);
        newestFirst.push(proposal);
      }
    }
    return 'next';
  };
  return Effect.map(walkAssignments(connection, visit), (walk) =>
    walk.kind === 'walked' ? { kind: 'listed', newestFirst, more: walk.more } : walk,
  );
};

type SkipReason = 'skipped' | 'changed' | 'expired' | 'policy_denied' | 'emergency_stop';

type StopReason =
  | 'authentication_required'
  | 'challenge_limit'
  | 'session_rejected'
  | 'clock_uncertain'
  | 'stopped_by_person'
  | Exclude<Parameters<typeof approvalRefusalText>[0], 'declined'>;

type Reviewed =
  | { readonly kind: 'decided'; readonly outcome: ProposalOutcome }
  | { readonly kind: 'skipped'; readonly reason: SkipReason }
  | { readonly kind: 'stopped'; readonly reason: StopReason }
  | { readonly kind: 'refused'; readonly result: unknown }
  | { readonly kind: 'answer-unclear' }
  | { readonly kind: 'malformed' };

const changedKinds: ReadonlySet<string> = new Set([
  'unknown',
  'forbidden',
  'assignment_stale',
  'action_stale',
  'material_changed',
]);

const reviewedFrom = (value: unknown, actionId: string): Reviewed => {
  const result = record(value);
  if (result === undefined || containsSecretField(value)) return { kind: 'malformed' };
  const kind = text(result.kind);
  if (kind === 'decided') {
    const outcome = text(result.outcome);
    if (result.actionId !== actionId) return { kind: 'malformed' };
    return outcome === 'approved_once' || outcome === 'changes_requested' || outcome === 'rejected'
      ? { kind: 'decided', outcome }
      : { kind: 'malformed' };
  }
  if (kind !== undefined && changedKinds.has(kind)) return { kind: 'skipped', reason: 'changed' };
  if (kind === 'challenge_expired') return { kind: 'skipped', reason: 'expired' };
  if (kind === 'policy_denied' || kind === 'emergency_stop') {
    return { kind: 'skipped', reason: kind };
  }
  if (
    kind === 'authentication_required' ||
    kind === 'challenge_limit' ||
    kind === 'clock_uncertain'
  ) {
    return { kind: 'stopped', reason: kind };
  }
  return { kind: 'malformed' };
};

type CurrentAssignment =
  | { readonly kind: 'current'; readonly proposal: WaitingProposal }
  | { readonly kind: 'changed' }
  | { readonly kind: 'refused'; readonly result: unknown }
  | { readonly kind: 'malformed' };

const currentAssignment = (
  connection: CuratedConnection,
  shown: WaitingProposal,
): Effect.Effect<CurrentAssignment, unknown> => {
  let current: WaitingProposal | undefined;
  const visit = (entries: readonly unknown[]): PageVisit => {
    const entry = entries.find((candidate) => record(candidate)?.actionId === shown.actionId);
    if (entry === undefined) return 'next';
    const read = waitingProposal(entry);
    if (read.kind === 'malformed') return 'malformed';
    current = read.proposal;
    return 'found';
  };
  return Effect.map(walkAssignments(connection, visit), (walk): CurrentAssignment => {
    if (walk.kind !== 'walked') return walk;
    return current !== undefined &&
      isDeepStrictEqual(current.materialVersions, shown.materialVersions) &&
      isDeepStrictEqual(current.material, shown.material)
      ? { kind: 'current', proposal: current }
      : { kind: 'changed' };
  });
};

const reviewOne = (
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
  shown: WaitingProposal,
): Effect.Effect<Reviewed, unknown> =>
  Effect.gen(function* () {
    const { actionId, material } = shown;
    const answer = yield* answerProposal(runtime, {
      actionId,
      material,
      ...reviewedProposalTerms(actionId, material),
      disclosures: [],
      prompt: reviewPrompt,
    });
    if (answer.kind === 'refused') return { kind: 'stopped', reason: answer.confirmation };
    if (answer.kind === 'stopped') return { kind: 'stopped', reason: 'stopped_by_person' };
    if (answer.kind === 'skipped') return { kind: 'skipped', reason: 'skipped' };
    const current = yield* currentAssignment(connection, shown);
    if (current.kind === 'changed') return { kind: 'skipped', reason: 'changed' };
    if (current.kind !== 'current') return current;
    const begun = yield* beginDecision(connection, actionId, current.proposal.item);
    if (begun.kind === 'malformed') return begun;
    if (begun.kind === 'answered') return reviewedFrom(begun.result, actionId);
    if (
      begun.prompt.kind === 'unusable' ||
      !isDeepStrictEqual(begun.prompt.prompt.material, material)
    ) {
      return { kind: 'malformed' };
    }
    const verdict: ProposalVerdict =
      answer.kind === 'approved'
        ? {
            outcome: 'approved_once',
            proof: answer.proof,
            pinPolicyRevision: false,
            approvalValidity: null,
          }
        : { outcome: answer.kind };
    const decided = yield* decisionResult(connection, signedChallenge(connection, begun), verdict);
    if (decided.kind === 'malformed') return decided;
    const reviewed = reviewedFrom(decided.result, actionId);
    return reviewed.kind === 'malformed' ? { kind: 'answer-unclear' } : reviewed;
  });

const decidedLine = (actionId: string, outcome: ProposalOutcome): string => {
  switch (outcome) {
    case 'approved_once':
      return `Approved ${actionId}.`;
    case 'changes_requested':
      return `Requested changes to ${actionId}.`;
    case 'rejected':
      return `Rejected ${actionId}.`;
  }
};

const skippedLine = (actionId: string, reason: SkipReason): string => {
  switch (reason) {
    case 'skipped':
      return `Skipped ${actionId}. Nothing was decided.`;
    case 'changed':
      return `Skipped ${actionId}: it changed or ended after its terms were shown. Nothing was decided.`;
    case 'expired':
      return `Skipped ${actionId}: its decision challenge expired before the decision arrived. Nothing was decided.`;
    case 'policy_denied':
      return `${actionId} was not approved, because your policy denies it.`;
    case 'emergency_stop':
      return `${actionId} was not approved, because an emergency stop covers it.`;
  }
};

const stoppedText = (reason: StopReason): string => {
  switch (reason) {
    case 'authentication_required':
      return 'The daemon refused the decision challenge for the next proposal. Your login session may have ended. Run stendar proposals review again to decide the rest.';
    case 'challenge_limit':
      return `The daemon already holds ${maximumOutstandingChallengesPerHuman} decision challenges open for you, so it began none for the next proposal. They expire within ${challengeLifetimeMilliseconds / 60_000} minutes. Run stendar proposals review again to decide the rest.`;
    case 'session_rejected':
      return 'The daemon did not accept your login session, so it has likely ended. Run stendar proposals review again to decide the rest.';
    case 'clock_uncertain':
      return 'The daemon has not confirmed its clock yet. Wait a minute and run stendar proposals review again.';
    case 'stopped_by_person':
      return 'The review stopped at your answer. Ctrl-C, Ctrl-D, or no at a page prompt stops it.';
    case 'answer-not-shown':
    case 'emergency-terminal-too-small':
    case 'input-still-arriving':
    case 'no-terminal':
    case 'output-not-terminal':
    case 'page-terminal-too-small':
    case 'terminal-too-small':
    case 'terms-terminal-too-small':
    case 'unreadable':
      return approvalRefusalText(reason);
  }
};

const sessionRejected = (cause: unknown): boolean => {
  const code = daemonRefusal(cause)?.code;
  return code === 'AUTHENTICATION_REJECTED' || code === 'AUTHENTICATION_REQUIRED';
};

const reviewProposals = (
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const unavailable = unavailableTerminal(runtime.input, runtime.stderr);
    if (unavailable !== undefined) {
      return reportDeclined(runtime, {
        result: { kind: 'proposals-review-declined' },
        notDone: 'Nothing was decided.',
        confirmation: unavailable,
        phrase: confirmationPhrase,
        decides: 'approve',
      });
    }
    const waiting = yield* waitingProposals(connection);
    if (waiting.kind === 'malformed') return malformed(runtime);
    if (waiting.kind === 'refused') return report(runtime, waiting.result);
    const oldestFirst = [...waiting.newestFirst].reverse();
    const total = oldestFirst.length;
    const decided: { readonly actionId: string; readonly outcome: ProposalOutcome }[] = [];
    const skipped: { readonly actionId: string; readonly reason: SkipReason }[] = [];
    const stoppedLine = (detail: string): string =>
      `Stopped after deciding ${decided.length} of ${total} proposals. Nothing more was decided. ${detail}\n`;
    if (total === 0) runtime.stderr.write('No proposals wait for your decision.\n');
    for (const [index, shown] of oldestFirst.entries()) {
      runtime.stderr.write(`\nProposal ${index + 1} of ${total}\n`);
      const reviewed = yield* reviewOne(runtime, connection, shown).pipe(
        Effect.catchIf(
          (cause): cause is InvocationOutcomeUnknown => cause instanceof InvocationOutcomeUnknown,
          (unknown) =>
            Effect.sync(
              () =>
                ({ kind: 'outcome-unknown', unknown, lost: lostAnswerReport(unknown) }) as const,
            ),
        ),
        advising({ advise: () => checkState(['stendar', 'actions', 'show', shown.actionId]) }),
        Effect.catchIf(sessionRejected, () =>
          Effect.succeed({ kind: 'stopped', reason: 'session_rejected' } as const),
        ),
        Effect.tapError(() =>
          Effect.sync(() =>
            runtime.stderr.write(stoppedLine(`The request for ${shown.actionId} failed.`)),
          ),
        ),
      );
      if (reviewed.kind === 'outcome-unknown') {
        runtime.stderr.write(stoppedLine(`The outcome for ${shown.actionId} is unknown.`));
        return reportOutcomeUnknown(runtime, reviewed.unknown, reviewed.lost);
      }
      if (reviewed.kind === 'answer-unclear') {
        runtime.stderr.write(
          `Stopped after deciding ${decided.length} of ${total} proposals. The daemon's answer to the decision for ${shown.actionId} was malformed, so whether it was decided is unknown. Run stendar actions show ${posixWord(shown.actionId)} to check it. No later proposal was decided.\n`,
        );
        return malformed(runtime);
      }
      if (reviewed.kind === 'refused') {
        runtime.stderr.write(
          stoppedLine(`The daemon refused to read your assignments for ${shown.actionId}.`),
        );
        return report(runtime, reviewed.result);
      }
      if (reviewed.kind === 'malformed') {
        runtime.stderr.write(
          stoppedLine(`The daemon's answer for ${shown.actionId} was malformed.`),
        );
        return malformed(runtime);
      }
      if (reviewed.kind === 'stopped') {
        output(runtime, {
          kind: 'reviewed',
          decided,
          skipped,
          stopped: reviewed.reason,
          more: waiting.more,
        });
        runtime.afterOutput(stoppedLine(stoppedText(reviewed.reason)));
        return 2;
      }
      if (reviewed.kind === 'decided') {
        decided.push({ actionId: shown.actionId, outcome: reviewed.outcome });
        runtime.stderr.write(`${decidedLine(shown.actionId, reviewed.outcome)}\n`);
      } else {
        skipped.push({ actionId: shown.actionId, reason: reviewed.reason });
        runtime.stderr.write(`${skippedLine(shown.actionId, reviewed.reason)}\n`);
      }
    }
    output(runtime, { kind: 'reviewed', decided, skipped, stopped: null, more: waiting.more });
    runtime.afterOutput(
      `Decided ${decided.length} of ${total} proposals.${waiting.more ? ' More proposals wait than one run reads. Run stendar proposals review again for the rest.' : ''}\n`,
    );
    return 0;
  });

const retryRouting = (
  actionId: string,
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const read = yield* invoke(connection, 'action.read', { actionId });
    const visible = record(read);
    if (visible === undefined || containsSecretField(read)) return malformed(runtime);
    if (visible.kind !== 'visible') return report(runtime, read);
    const expectedActionVersion = integer(record(visible.action)?.version);
    if (expectedActionVersion === undefined) return malformed(runtime);
    return yield* simple(
      runtime,
      connection,
      PROPOSAL_ROUTING_RETRY_OPERATION,
      { actionId, expectedActionVersion },
      proposalsSuccessKinds,
    );
  });

export const runProposalsCommand = (
  command: ProposalsCommand,
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'proposals-list':
      return simple(
        runtime,
        connection,
        PROPOSAL_ASSIGNMENTS_LIST_OPERATION,
        {
          ...(command.limit === undefined ? {} : { limit: command.limit }),
          ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
        },
        proposalsSuccessKinds,
      );
    case 'proposals-decide':
      return decideProposal(command, runtime, connection);
    case 'proposals-review':
      return reviewProposals(runtime, connection);
    case 'proposals-retry-routing':
      return retryRouting(command.actionId, runtime, connection);
  }
};
