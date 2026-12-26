import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Command } from 'commander';
import type { ApprovalValidity } from '@stendar/control/authority/approval-settings';
import {
  PROPOSAL_APPROVALS,
  PROPOSAL_DECISION_DECIDE_OPERATION,
  DecisionMaterialSchema,
  ProposalDecisionPromptSchema,
  decisionMaterialDigest,
  proposalDecisionChallengeMaterial,
  type DecisionMaterial,
  type PROPOSAL_DECISION_OUTCOMES,
  type ProposalApproval,
  type ProposalDecisionPrompt,
} from '@stendar/control/authority/proposals';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import { integrationExitCodes } from './execute.js';
import { HELD_ACTION_TEXT } from '@stendar/control/contracts/emergency-answers';
import { posixWord } from '@stendar/control/contracts/shell-words';
import {
  CHALLENGE_BEGIN_METHOD,
  challengeLifetimeMilliseconds,
  maximumOutstandingChallengesPerHuman,
} from '@stendar/control/identity/sessions/assembly';
import { Effect } from 'effect';
import {
  approvalValidityFromText,
  containsSecretField,
  contractExitCode,
  CURSOR_PAGE_LIMIT,
  findInCursorPages,
  type CursorFind,
  type CursorCollect,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedRuntime,
  type OutcomeContract,
  integer,
  listLimit,
  malformed,
  output,
  record,
  type RecordValue,
  reportOutcomeUnknown,
  secretFd,
  simple,
  succeededOrReported,
  text,
  changeState,
  collectCursorPages,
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
import { actionReadContract } from '@stendar/control/actions/operations';
import {
  proposalAssignmentsListContract,
  proposalDecisionApproveContract,
  proposalDecisionBeginContract,
  proposalDecisionDeclineContract,
  proposalRoutingRetryContract,
} from '@stendar/control/authority/financial-operations';

type ProposalOutcome = (typeof PROPOSAL_DECISION_OUTCOMES)[number];

type ProposalDecision =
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
      readonly cursor: string | undefined;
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

const decisionListPageLimit = 100;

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
      .option('--cursor <cursor>')
      .option('--secret-fd <fd>'),
    (actionId, options) => {
      const decision = decisionFromOptions(options);
      const fd = secretFd(options);
      if (
        decision.outcome === 'approved_once' &&
        (automationRequested(options) || fd !== undefined)
      ) {
        throw new Error(
          '--approve reads the login passphrase and the approval at a terminal, so it refuses a passphrase from --secret-fd or a pipe.',
        );
      }
      return {
        command: {
          kind: 'proposals-decide',
          actionId: text(actionId) ?? '',
          decision,
          cursor: text(record(options)?.cursor),
        },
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

const report = (runtime: CuratedRuntime, contract: OutcomeContract, value: unknown): number => {
  if (record(value) === undefined || containsSecretField(value)) return malformed(runtime);
  output(runtime, value);
  return contractExitCode(contract, value);
};

const isList = (value: unknown): value is readonly unknown[] => Array.isArray(value);

const listedEntries = ({ proposals, unreadable }: RecordValue): unknown =>
  isList(proposals) && isList(unreadable) ? [...proposals, ...unreadable] : undefined;

const collectAssignments = (
  connection: CuratedConnection,
  collect: (entries: readonly unknown[]) => 'collected' | 'malformed',
): Effect.Effect<CursorCollect, unknown> =>
  collectCursorPages(connection, {
    operationId: proposalAssignmentsListContract.operationId,
    limit: decisionListPageLimit,
    entries: listedEntries,
    collect,
  });

const findListedProposal = (
  connection: CuratedConnection,
  input: { readonly actionId: string; readonly cursor?: string },
): Effect.Effect<CursorFind, unknown> =>
  findInCursorPages(connection, {
    operationId: proposalAssignmentsListContract.operationId,
    limit: decisionListPageLimit,
    entries: listedEntries,
    matches: (entry) => entry.actionId === input.actionId,
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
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
  | { readonly kind: 'result'; readonly contract: OutcomeContract; readonly result: unknown }
  | { readonly kind: 'malformed' };

const decisionResult = (
  connection: CuratedConnection,
  challenge: SignedProposalChallenge,
  verdict: ProposalVerdict,
): Effect.Effect<DecisionResult, unknown> => {
  const answered =
    (contract: OutcomeContract) =>
    (result: unknown): DecisionResult => ({ kind: 'result', contract, result });
  if (verdict.outcome !== 'approved_once') {
    return Effect.map(
      invoke(connection, proposalDecisionDeclineContract.operationId, {
        ...challenge.expectations,
        outcome: verdict.outcome,
        ...challenge.signed,
      }),
      answered(proposalDecisionDeclineContract),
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
    invoke(connection, proposalDecisionApproveContract.operationId, {
      ...challenge.expectations,
      pinPolicyRevision: verdict.pinPolicyRevision,
      approvalValidity: verdict.approvalValidity,
      ...challenge.signed,
    }),
    answered(proposalDecisionApproveContract),
  );
};

const changedKinds: ReadonlySet<string> = new Set([
  'unknown',
  'forbidden',
  'assignment_stale',
  'action_stale',
  'material_changed',
]);

const isStopped = (connection: CuratedConnection, actionId: string): Effect.Effect<boolean> =>
  invoke(connection, actionReadContract.operationId, { actionId }).pipe(
    Effect.map((read) => record(record(read)?.action)?.terminalCause === 'emergency_stop'),
    Effect.orElseSucceed(() => false),
  );

interface DecideAnswer {
  readonly exitCode: number;
  readonly answered: string | null;
}

const nothingAnswered = (exitCode: number): DecideAnswer => ({ exitCode, answered: null });

const reported = (
  runtime: CuratedRuntime,
  contract: OutcomeContract,
  result: unknown,
): DecideAnswer => ({
  exitCode: report(runtime, contract, result),
  answered: text(record(result)?.kind) ?? null,
});

const explainStop = (
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
  { answered, actionId }: { readonly answered: string | null; readonly actionId: string },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const stopped =
      answered === 'emergency_stop' ||
      (answered !== null && changedKinds.has(answered) && (yield* isStopped(connection, actionId)));
    if (stopped) runtime.afterOutput(`${HELD_ACTION_TEXT}\n`);
    if (answered === 'unavailable') {
      runtime.afterOutput(`${skippedLine(actionId, answered)}${rejectionLine(actionId)}\n`);
    }
    if (answered === 'unreadable') {
      runtime.afterOutput(`${skippedLine(actionId, answered)}\n`);
    }
  });

export const submitProposalDecision = (
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
  challenge: SignedProposalChallenge,
  verdict: ProposalVerdict,
): Effect.Effect<DecideAnswer, unknown> =>
  Effect.map(decisionResult(connection, challenge, verdict), (decided) =>
    decided.kind === 'malformed'
      ? nothingAnswered(malformed(runtime))
      : reported(runtime, decided.contract, decided.result),
  );

interface PromptExpectation {
  readonly actionId: string;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly challengePlanDigest: string;
}

type BegunPrompt =
  | { readonly kind: 'prompt'; readonly prompt: ProposalDecisionPrompt }
  | { readonly kind: 'unusable' | 'unreadable' };

const begunPrompt = (begun: RecordValue, expected: PromptExpectation): BegunPrompt => {
  if (begun.prompt === null) return { kind: 'unreadable' };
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
    if (begun.kind !== 'prompt') return { kind: 'refused', exitCode: malformed(runtime) };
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
  | { readonly kind: 'withheld'; readonly approval: Exclude<ProposalApproval, 'offered'> }
  | { readonly kind: 'malformed' };

const beginDecision = (
  connection: CuratedConnection,
  { actionId, outcome }: { readonly actionId: string; readonly outcome: ProposalOutcome },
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
    const begun = yield* invoke(connection, proposalDecisionBeginContract.operationId, {
      actionId,
      sessionId: connection.session.sessionId,
      proof: connection.sessionProof(CHALLENGE_BEGIN_METHOD, proofPayload, proofRequestId),
    });
    const started = record(begun);
    if (started === undefined || containsSecretField(begun)) return { kind: 'malformed' };
    if (started.kind !== 'begun') return { kind: 'answered', result: begun };
    const challenge = begunChallenge(started);
    if (challenge === undefined) return { kind: 'malformed' };
    const prompt = begunPrompt(started, {
      actionId,
      planDigest: listedPlanDigest,
      materialDigest,
      challengePlanDigest: challenge.planDigest,
    });
    if (prompt.kind === 'prompt' && outcome === 'approved_once') {
      const { approval } = prompt.prompt;
      if (approval !== 'offered') return { kind: 'withheld', approval };
    }
    if (prompt.kind === 'unreadable' && outcome === 'approved_once') {
      return { kind: 'withheld', approval: 'unavailable' };
    }
    return { kind: 'begun', actionId, materialVersions, materialDigest, challenge, prompt };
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
): Effect.Effect<DecideAnswer, unknown> =>
  Effect.gen(function* () {
    const { actionId, decision } = command;
    if (decision.outcome === 'approved_once') {
      const unavailable = unavailableTerminal(runtime.input, runtime.stderr);
      if (unavailable !== undefined) {
        return nothingAnswered(
          refuseProposalApproval(runtime, {
            actionId,
            confirmation: unavailable,
            phrase: confirmationPhrase,
          }),
        );
      }
    }
    const listed = yield* findListedProposal(connection, {
      actionId,
      ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
    });
    if (listed.kind === 'malformed') return nothingAnswered(malformed(runtime));
    if (listed.kind === 'refused') {
      return nothingAnswered(report(runtime, proposalAssignmentsListContract, listed.result));
    }
    if (listed.kind === 'missing') {
      output(runtime, { kind: 'unknown', actionId });
      return { exitCode: integrationExitCodes.rejection, answered: 'unknown' };
    }
    if (listed.kind === 'unfinished') {
      output(runtime, {
        kind: 'not_in_first_pages',
        actionId,
        pages: CURSOR_PAGE_LIMIT,
        cursor: listed.cursor,
      });
      return { exitCode: integrationExitCodes.rejection, answered: 'unknown' };
    }
    if (!('planDigest' in listed.entry)) {
      output(runtime, { kind: 'unreadable', actionId });
      return { exitCode: integrationExitCodes.rejection, answered: 'unreadable' };
    }
    const begun = yield* beginDecision(
      connection,
      { actionId, outcome: decision.outcome },
      listed.entry,
    );
    if (begun.kind === 'malformed') return nothingAnswered(malformed(runtime));
    if (begun.kind === 'answered') {
      return reported(runtime, proposalDecisionBeginContract, begun.result);
    }
    if (begun.kind === 'withheld') {
      output(runtime, { kind: begun.approval, actionId });
      return { exitCode: integrationExitCodes.rejection, answered: begun.approval };
    }
    const verdict = yield* verdictOf(runtime, decision, actionId, begun.prompt);
    if (verdict.kind === 'refused') return nothingAnswered(verdict.exitCode);
    return yield* submitProposalDecision(
      runtime,
      connection,
      signedChallenge(connection, begun),
      verdict.verdict,
    );
  });

const decideNamingAnyStop = (
  command: Extract<ProposalsCommand, { readonly kind: 'proposals-decide' }>,
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const { exitCode, answered } = yield* decideProposal(command, runtime, connection);
    yield* explainStop(runtime, connection, { answered, actionId: command.actionId });
    return exitCode;
  });

interface WaitingProposal {
  readonly actionId: string;
  readonly item: RecordValue;
  readonly material: DecisionMaterial | null;
  readonly materialVersions: Readonly<Record<string, number>>;
  readonly approval: ProposalApproval;
}

type WaitingProposals =
  | {
      readonly kind: 'listed';
      readonly newestFirst: readonly WaitingProposal[];
      readonly unreadable: readonly (string | null)[];
      readonly more: boolean;
    }
  | { readonly kind: 'refused'; readonly result: unknown }
  | { readonly kind: 'malformed' };

type WaitingEntry =
  | { readonly kind: 'waiting'; readonly proposal: WaitingProposal }
  | { readonly kind: 'unreadable'; readonly actionId: string | null }
  | { readonly kind: 'malformed' };

const malformedEntry: WaitingEntry = { kind: 'malformed' };

const waitingProposal = (entry: unknown): WaitingEntry => {
  const item = record(entry);
  const actionId = text(item?.actionId);
  if (item !== undefined && !('planDigest' in item)) {
    return { kind: 'unreadable', actionId: actionId ?? null };
  }
  if (item === undefined || actionId === undefined) return malformedEntry;
  const parsed = DecisionMaterialSchema.nullable().safeParse(item.material);
  const materialVersions = challengeMaterial(actionId, item);
  const approval = PROPOSAL_APPROVALS.find((known) => known === item.approval);
  if (
    approval === undefined ||
    !parsed.success ||
    materialVersions === undefined ||
    (parsed.data !== null && decisionMaterialDigest(parsed.data) !== text(item.materialDigest))
  ) {
    return malformedEntry;
  }
  return {
    kind: 'waiting',
    proposal: { actionId, item, material: parsed.data, materialVersions, approval },
  };
};

const waitingProposals = (
  connection: CuratedConnection,
): Effect.Effect<WaitingProposals, unknown> => {
  const newestFirst: WaitingProposal[] = [];
  const unreadable: (string | null)[] = [];
  const seen = new Set<string>();
  const collect = (entries: readonly unknown[]): 'collected' | 'malformed' => {
    for (const entry of entries) {
      const read = waitingProposal(entry);
      if (read.kind === 'malformed') return 'malformed';
      if (read.kind === 'unreadable') {
        if (read.actionId === null || !unreadable.includes(read.actionId)) {
          unreadable.push(read.actionId);
        }
        continue;
      }
      const { proposal } = read;
      if (!seen.has(proposal.actionId)) {
        seen.add(proposal.actionId);
        newestFirst.push(proposal);
      }
    }
    return 'collected';
  };
  return Effect.map(collectAssignments(connection, collect), (collected) =>
    collected.kind === 'collected'
      ? { kind: 'listed', newestFirst, unreadable, more: collected.more }
      : collected,
  );
};

type SkipReason =
  | 'skipped'
  | 'changed'
  | 'expired'
  | 'policy_denied'
  | 'emergency_stop'
  | 'unavailable'
  | 'unreadable';

type StopReason =
  | 'authentication_required'
  | 'challenge_limit'
  | 'challenge_capacity'
  | 'material_disagreement'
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
  if (kind === 'policy_denied' || kind === 'emergency_stop' || kind === 'unreadable') {
    return { kind: 'skipped', reason: kind };
  }
  if (
    kind === 'authentication_required' ||
    kind === 'challenge_limit' ||
    kind === 'challenge_capacity' ||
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
): Effect.Effect<CurrentAssignment, unknown> =>
  Effect.map(
    findListedProposal(connection, { actionId: shown.actionId }),
    (found): CurrentAssignment => {
      if (found.kind === 'refused' || found.kind === 'malformed') return found;
      if (found.kind !== 'found') return { kind: 'changed' };
      const read = waitingProposal(found.entry);
      if (read.kind === 'malformed') return { kind: 'malformed' };
      if (read.kind === 'unreadable') return { kind: 'changed' };
      return isDeepStrictEqual(read.proposal.materialVersions, shown.materialVersions) &&
        isDeepStrictEqual(read.proposal.material, shown.material)
        ? { kind: 'current', proposal: read.proposal }
        : { kind: 'changed' };
    },
  );

const reviewOne = (
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
  shown: WaitingProposal,
): Effect.Effect<Reviewed, unknown> =>
  Effect.gen(function* () {
    const { actionId, material, approval } = shown;
    if (approval !== 'offered') return { kind: 'skipped', reason: approval };
    if (material === null) return { kind: 'skipped', reason: 'unavailable' };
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
    const begun = yield* beginDecision(
      connection,
      { actionId, outcome: answer.kind === 'approved' ? 'approved_once' : answer.kind },
      current.proposal.item,
    );
    if (begun.kind === 'malformed') return begun;
    if (begun.kind === 'withheld') return { kind: 'skipped', reason: begun.approval };
    if (begun.kind === 'answered') {
      if (text(record(begun.result)?.kind) !== 'material_changed') {
        return reviewedFrom(begun.result, actionId);
      }
      const reread = yield* currentAssignment(connection, shown);
      if (reread.kind === 'changed') return { kind: 'skipped', reason: 'changed' };
      if (reread.kind !== 'current') return reread;
      return { kind: 'stopped', reason: 'material_disagreement' };
    }
    if (begun.prompt.kind === 'unreadable') return { kind: 'skipped', reason: 'unavailable' };
    if (
      begun.prompt.kind !== 'prompt' ||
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

const rejectionLine = (actionId: string): string =>
  ` To reject it, run stendar proposals decide ${posixWord(actionId)} --reject.`;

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
      return `Nothing was decided for ${actionId}. ${HELD_ACTION_TEXT}`;
    case 'unreadable':
      return `Stendar cannot read ${actionId}. Nothing was decided.`;
    case 'unavailable':
      return `Skipped ${actionId}: Stendar cannot read what it needs to offer this approval. Nothing was decided.`;
  }
};

const stoppedText = (reason: StopReason): string => {
  switch (reason) {
    case 'authentication_required':
      return 'The daemon refused the decision challenge for the next proposal. Your login session may have ended. Run stendar proposals review again to decide the rest.';
    case 'challenge_limit':
      return `The daemon already holds ${maximumOutstandingChallengesPerHuman} decision challenges open for you, so it began none for the next proposal. They expire within ${challengeLifetimeMilliseconds / 60_000} minutes. Run stendar proposals review again to decide the rest.`;
    case 'challenge_capacity':
      return `The daemon is holding every decision challenge it has room for, across everyone who decides here, so it began none for the next proposal. They expire within ${challengeLifetimeMilliseconds / 60_000} minutes. Run stendar proposals review again to decide the rest.`;
    case 'material_disagreement':
      return 'The daemon did not accept the decision material this command signed, although the proposal had not changed when it was read again. Check that stendar and the daemon are the same version, then run stendar proposals review again.';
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
    if (waiting.kind === 'refused') {
      return report(runtime, proposalAssignmentsListContract, waiting.result);
    }
    const oldestFirst = [...waiting.newestFirst].reverse();
    const total = oldestFirst.length;
    const decided: { readonly actionId: string; readonly outcome: ProposalOutcome }[] = [];
    const skipped: { readonly actionId: string; readonly reason: SkipReason }[] = [];
    const leftOut = waiting.unreadable.length === 0 ? {} : { unreadable: waiting.unreadable };
    const stoppedLine = (detail: string): string =>
      `Stopped after deciding ${decided.length} of ${total} proposals. Nothing more was decided. ${detail}\n`;
    if (total === 0 && waiting.unreadable.length === 0) {
      runtime.stderr.write('No proposals wait for your decision.\n');
    }
    for (const actionId of waiting.unreadable) {
      runtime.stderr.write(`${skippedLine(actionId ?? 'one more proposal', 'unreadable')}\n`);
    }
    for (const [index, shown] of oldestFirst.entries()) {
      runtime.stderr.write(`\nProposal ${index + 1} of ${total}\n`);
      const reviewed = yield* reviewOne(runtime, connection, shown).pipe(
        Effect.flatMap((answered) =>
          answered.kind === 'skipped' && answered.reason === 'changed'
            ? Effect.map(
                isStopped(connection, shown.actionId),
                (stopped): Reviewed =>
                  stopped ? { kind: 'skipped', reason: 'emergency_stop' } : answered,
              )
            : Effect.succeed(answered),
        ),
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
        return report(runtime, proposalAssignmentsListContract, reviewed.result);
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
          ...leftOut,
        });
        runtime.afterOutput(stoppedLine(stoppedText(reviewed.reason)));
        return 2;
      }
      if (reviewed.kind === 'decided') {
        decided.push({ actionId: shown.actionId, outcome: reviewed.outcome });
        runtime.stderr.write(`${decidedLine(shown.actionId, reviewed.outcome)}\n`);
      } else {
        skipped.push({ actionId: shown.actionId, reason: reviewed.reason });
        const rejection =
          shown.approval === 'emergency_stop' || reviewed.reason === 'unavailable'
            ? rejectionLine(shown.actionId)
            : '';
        runtime.stderr.write(`${skippedLine(shown.actionId, reviewed.reason)}${rejection}\n`);
      }
    }
    output(runtime, {
      kind: 'reviewed',
      decided,
      skipped,
      stopped: null,
      more: waiting.more,
      ...leftOut,
    });
    runtime.afterOutput(
      `Decided ${decided.length} of ${total} proposals.${waiting.more ? ' More proposals wait than one run reads. Run stendar proposals review again for the rest.' : ''}\n`,
    );
    return 0;
  });

const retryRouting = (
  actionId: string,
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const read = yield* invoke(connection, actionReadContract.operationId, { actionId });
    const visible = record(read);
    if (visible === undefined || containsSecretField(read)) return malformed(runtime);
    if (visible.kind !== 'visible') return report(runtime, actionReadContract, read);
    const expectedActionVersion = integer(record(visible.action)?.version);
    if (expectedActionVersion === undefined) return malformed(runtime);
    const { operationId } = proposalRoutingRetryContract;
    const result = yield* changeState(connection, succeededOrReported, operationId, {
      actionId,
      expectedActionVersion,
    });
    const { exitCode, answered } = reported(runtime, proposalRoutingRetryContract, result);
    yield* explainStop(runtime, connection, { answered, actionId });
    return exitCode;
  });

export const runProposalsCommand = (
  command: ProposalsCommand,
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'proposals-list':
      return simple(runtime, connection, proposalAssignmentsListContract, {
        ...(command.limit === undefined ? {} : { limit: command.limit }),
        ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
      });
    case 'proposals-decide':
      return decideNamingAnyStop(command, runtime, connection);
    case 'proposals-review':
      return reviewProposals(runtime, connection);
    case 'proposals-retry-routing':
      return retryRouting(command.actionId, runtime, connection);
  }
};
