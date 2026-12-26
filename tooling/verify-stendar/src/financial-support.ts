import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ACTION_STATES, ACTION_TERMINAL_CAUSES } from '@stendar/control/actions';
import { TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS } from '@stendar/control/lifecycle';
import type {
  VenueExternalRecord,
  VerificationVenueConfigurationSchema,
} from '@stendar/verification-venue';
import { z } from 'zod';

import type { CommandOutput } from './product-command.js';
import { runCliAtTerminal, unparsed } from './scenario-support.js';
import type { ScenarioContext } from './types.js';
import { parseDescribedOperation } from './scenarios/credential-revocation.js';
import { delay } from './bounded-io.js';

export const financialAgentScopes = [
  'exchange:plan',
  'actions:propose',
  'actions:read',
  'actions:cancel',
  'standing-authorizations:read',
  'books:read',
] as const;

export const actionPollMilliseconds = 250;
export const actionWaitDefaultMilliseconds = 30_000;
export const trustedClockDeadlineMilliseconds = TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS + 15_000;

const randomHex = (): string => randomBytes(8).toString('hex');

const kindSchema = z.object({ kind: z.string() }).loose();
const issueSchema = z.object({
  kind: z.literal('credential-issued'),
  credentialId: z.string().min(1),
});
const invocationEnvelopeSchema = z.object({
  result: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('normalized-result'), output: z.unknown() }),
    z.object({ kind: z.literal('invocation-rejected'), code: z.string() }),
  ]),
});
const selfSchema = z.object({
  kind: z.literal('self'),
  principal: z.object({ principalId: z.string().min(1) }).loose(),
});

export const actionSchema = z
  .object({
    id: z.string().regex(/^act_[0-9a-f]{32}$/u),
    state: z.enum(ACTION_STATES),
    financialResult: z
      .object({
        filledQuantity: z.string(),
        unfilledQuantity: z.string(),
        incurredFees: z.string(),
      })
      .loose()
      .nullable(),
    objectiveMet: z.boolean().nullable(),
    attempts: z.array(z.object({ kind: z.string() }).loose()),
  })
  .loose();

export const actionWithCoverageSchema = actionSchema.extend({
  coverage: z.object({ kind: z.string(), standingAuthorizationId: z.string().nullable() }).loose(),
});

export const actionDetailSchema = actionWithCoverageSchema.extend({
  version: z.number().int().positive(),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  terminalCause: z.enum(ACTION_TERMINAL_CAUSES).nullable(),
  blocker: z.object({ code: z.string(), message: z.string() }).loose().nullable(),
});

const proposalListSchema = z.object({
  kind: z.literal('listed'),
  proposals: z.array(z.object({ actionId: z.string() }).loose()),
});

const plannedSchema = z
  .object({
    kind: z.literal('planned'),
    planId: z.string().regex(/^pln_[0-9a-f]{32}$/u),
    planDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    preview: z.object({ worstCaseNotional: z.string() }).loose(),
    policyExpectation: z.object({ decision: z.string(), ruleName: z.string().nullable() }).loose(),
  })
  .loose();

const proposalSchema = z.union([
  z.object({ kind: z.literal('accepted'), action: actionSchema, replayed: z.boolean() }).loose(),
  z.object({ kind: z.literal('rejected'), reason: z.string() }).loose(),
]);

const visibleActionSchema = z.object({ kind: z.literal('visible'), action: actionSchema });

const auditPageSchema = z.object({
  accepted: z.literal(true),
  records: z.array(z.object({ eventType: z.string() }).loose()),
  nextCursor: z.string().min(1).nullable(),
});

const lifecycleStatusSchema = z.object({ clock: z.enum(['trusted', 'clock_uncertain']) }).loose();

const verifiedAuditSchema = z.object({ kind: z.literal('verified'), ok: z.literal(true) });

export type Planned = z.infer<typeof plannedSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type Action = z.infer<typeof actionSchema>;
export type ActionState = Action['state'];
export type ActionDetail = z.infer<typeof actionDetailSchema>;
export type ProposedDetail =
  | { readonly kind: 'accepted'; readonly action: ActionDetail }
  | { readonly kind: 'rejected'; readonly reason: string };
export type PolicyExpectation = Planned['policyExpectation'];
export type Identity = ReturnType<typeof freshIdentity>;

export type Rejection =
  | { readonly kind: 'rejected'; readonly code: string }
  | { readonly kind: 'not-rejected' }
  | { readonly kind: 'unparsed' };

export interface AgentInvocation {
  readonly result: CommandOutput;
  readonly output: unknown;
  readonly rejection: Rejection;
}

export interface AgentSession {
  invoke(operationId: string, input: unknown, identity?: Identity): Promise<AgentInvocation>;
}

export const baseVenueConfiguration = (): z.input<typeof VerificationVenueConfigurationSchema> => ({
  revision: 'verification-venue-config.v1',
  accounts: [{ accountId: 'acct-1', cash: [{ asset: 'USD', amount: '100' }], holdings: [] }],
  instruments: [{ baseAsset: 'BTC', quoteAsset: 'USD', bid: '0.99', ask: '1' }],
  feePerFill: '0.01',
  maximumFillsPerOrder: 4,
  faults: [],
});

const standingWindowMilliseconds = 86_400_000;

export const liveSmokeGrantDocument = (grant: {
  readonly principalId: string;
  readonly expiresAt: string;
}) => ({
  subject: { principalKind: 'agent', principalId: grant.principalId },
  workspaceId: 'default',
  effectType: 'exchange',
  accounts: { kind: 'list', values: ['acct-1'] },
  instruments: { kind: 'list', values: ['BTC-USD'] },
  sides: { kind: 'list', values: ['buy'] },
  executionPostures: { kind: 'list', values: ['verification_fixture'] },
  executionBindings: { kind: 'list', values: [{ bindingId: 'verification-venue', revision: 1 }] },
  perActionNotional: { kind: 'bounded', amount: '5' },
  rollingNotional: {
    kind: 'bounded',
    amount: '10',
    windowMilliseconds: standingWindowMilliseconds,
  },
  rollingCount: { kind: 'bounded', count: 2, windowMilliseconds: standingWindowMilliseconds },
  expiry: { kind: 'at', expiresAt: grant.expiresAt },
  composition: { kind: 'standalone_only' },
  uncertainty: { kind: 'none' },
});

export const commandEvidence = (result: CommandOutput): string =>
  JSON.stringify({ status: result.status, stdout: result.stdout, stderr: result.stderr });

const jsonStdoutWhenPrinted = (result: Pick<CommandOutput, 'stdout'>): unknown => {
  if (result.stdout.trim().length === 0) return undefined;
  try {
    return JSON.parse(result.stdout);
  } catch (cause) {
    throw new Error('the command printed standard output that is not JSON', { cause });
  }
};

export const observedStdout = (result: Pick<CommandOutput, 'stdout'>): unknown => {
  if (result.stdout.trim().length === 0) return undefined;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return unparsed;
  }
};

type ParsedEnvelope =
  | {
      readonly kind: 'envelope';
      readonly result: z.infer<typeof invocationEnvelopeSchema>['result'];
    }
  | { readonly kind: 'unparsed' };

const parsedEnvelope = (result: CommandOutput): ParsedEnvelope => {
  const envelope = invocationEnvelopeSchema.safeParse(observedStdout(result));
  return envelope.success
    ? { kind: 'envelope', result: envelope.data.result }
    : { kind: 'unparsed' };
};

const rejectionOf = (envelope: ParsedEnvelope): Rejection => {
  if (envelope.kind === 'unparsed') return envelope;
  return envelope.result.kind === 'invocation-rejected'
    ? { kind: 'rejected', code: envelope.result.code }
    : { kind: 'not-rejected' };
};

export const runHuman = async (
  context: Pick<ScenarioContext, 'runCliResult' | 'passphrase'>,
  args: readonly string[],
): Promise<{ readonly result: CommandOutput; readonly output: unknown }> => {
  const result = await context.runCliResult([...args, '--automation'], `${context.passphrase}\n`);
  return { result, output: jsonStdoutWhenPrinted(result) };
};

export const waitFor = async <Value>(
  label: string,
  read: () => Promise<Value>,
  done: (value: Value) => boolean,
  timeoutMilliseconds: number,
): Promise<Value> => {
  const deadline = Date.now() + timeoutMilliseconds;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() >= deadline) throw new Error(`${label} after ${timeoutMilliseconds} ms`);
    await delay(actionPollMilliseconds);
  }
};

export const booksItems = async (
  context: Pick<ScenarioContext, 'runCliResult' | 'passphrase'>,
  name: string,
) => {
  const { result, output } = await runHuman(context, ['books', name]);
  const listed = z
    .object({ kind: z.literal('listed'), items: z.array(z.record(z.string(), z.unknown())) })
    .loose()
    .safeParse(output);
  if (result.status !== 0 || !listed.success) {
    throw new Error(`stendar books ${name} did not list items`);
  }
  return { evidence: commandEvidence(result), items: listed.data.items };
};

const proposalApprovalPrompt = 'Approve this proposal? Type yes to continue: ';
const proposalPagePrompt = 'Press Enter to see more of the proposal, or type no to stop: ';

export const approveAtTerminal = async (
  context: Pick<
    ScenarioContext,
    'runTerminal' | 'cli' | 'scratchRoot' | 'startupNonce' | 'passphrase'
  >,
  args: readonly string[],
): Promise<{ readonly result: CommandOutput; readonly output: unknown }> => {
  const run = await runCliAtTerminal(context, {
    args,
    confirmations: [{ prompt: proposalApprovalPrompt, input: 'yes' }],
    pagePrompt: proposalPagePrompt,
  });
  const result = { status: run.status, stdout: run.stdout, stderr: run.transcript };
  return { result, output: jsonStdoutWhenPrinted(result) };
};

const proposalReviewPrompt =
  'Type yes to approve, reject to reject, changes to request changes, or press Enter to skip: ';

export const reviewAtTerminal = async (
  context: Pick<
    ScenarioContext,
    'runTerminal' | 'cli' | 'scratchRoot' | 'startupNonce' | 'passphrase'
  >,
  answers: readonly string[],
): Promise<{ readonly result: CommandOutput; readonly output: unknown }> => {
  const run = await runCliAtTerminal(context, {
    args: ['proposals', 'review'],
    confirmations: answers.map((input) => ({ prompt: proposalReviewPrompt, input })),
    pagePrompt: proposalPagePrompt,
  });
  const result = { status: run.status, stdout: run.stdout, stderr: run.transcript };
  return { result, output: jsonStdoutWhenPrinted(result) };
};

export const commandOutputKind = (command: Awaited<ReturnType<typeof runHuman>>): string =>
  outputKind(command.output, `exit ${command.result.status ?? 'null'}`);

export const listProposals = async (context: ScenarioContext) => {
  const { result, output } = await runHuman(context, ['proposals', 'list']);
  const listed = proposalListSchema.safeParse(output);
  if (result.status !== 0 || !listed.success) {
    throw new Error('stendar proposals list did not list proposals');
  }
  return {
    evidence: commandEvidence(result),
    actionIds: listed.data.proposals.map((proposal) => proposal.actionId),
  };
};

export const enroll = async (context: ScenarioContext): Promise<string> => {
  if (context.enrollThroughDescriptor === undefined) {
    throw new Error('this daemon has no enrollment admission descriptor');
  }
  return context.enrollThroughDescriptor();
};

export const issueAgent = async (
  context: ScenarioContext,
  name: string,
  scopes: readonly string[] = financialAgentScopes,
): Promise<{ readonly credentialId: string; readonly secret: string }> => {
  const issued = await context.runCliWithOutputDescriptor(
    [
      'credential',
      'issue',
      '--kind',
      'agent',
      '--name',
      name,
      ...scopes.flatMap((scope) => ['--scope', scope]),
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
  if (issued.status !== 0) throw new Error('credential issue failed');
  return { credentialId: issueSchema.parse(JSON.parse(issued.stdout)).credentialId, secret };
};

export const createAgentSession = (context: ScenarioContext, secret: string): AgentSession => {
  const references = new Map<string, ReturnType<typeof parseDescribedOperation>>();
  const describe = async (operationId: string) => {
    const cached = references.get(operationId);
    if (cached !== undefined) return cached;
    const result = await context.runCliResult(['describe', operationId], `${secret}\n`);
    if (result.status !== 0) throw new Error(`describe ${operationId} failed`);
    const reference = parseDescribedOperation(JSON.parse(result.stdout));
    references.set(operationId, reference);
    return reference;
  };
  return {
    invoke: async (operationId, input, identity) => {
      const reference = await describe(operationId);
      const result = await context.runCliResult(
        [
          'invoke',
          reference.operationId,
          '--input',
          JSON.stringify(input),
          '--contract-version',
          String(reference.contractVersion),
          '--input-digest',
          reference.inputDigest,
          '--output-digest',
          reference.outputDigest,
          '--contract-digest',
          reference.contractDigest,
          ...(identity === undefined
            ? []
            : ['--idempotency-key', identity.idempotencyKey, '--request-id', identity.requestId]),
        ],
        `${secret}\n`,
      );
      const envelope = parsedEnvelope(result);
      return {
        result,
        output:
          envelope.kind === 'envelope' && envelope.result.kind === 'normalized-result'
            ? envelope.result.output
            : undefined,
        rejection: rejectionOf(envelope),
      };
    },
  };
};

export interface GuessedInvocation {
  readonly result: CommandOutput;
  readonly rejection: Rejection;
}

const guessedDigest = (character: string): string => character.repeat(64);

export const rejectionText = (rejection: Rejection): string => {
  if (rejection.kind === 'rejected') return `rejection ${rejection.code}`;
  return rejection.kind === 'unparsed' ? 'output that is not an invocation result' : 'no rejection';
};

export const rejectionSuffix = (rejection: Rejection): string => {
  if (rejection.kind === 'rejected') return `, rejected with ${rejection.code}`;
  return rejection.kind === 'unparsed' ? `, with ${rejectionText(rejection)}` : '';
};

export const unknownOperation = (rejection: Rejection): boolean =>
  rejection.kind === 'rejected' && rejection.code === 'OPERATION_UNKNOWN';

export const invokeGuessed = async (
  context: ScenarioContext,
  guess: { readonly secret: string; readonly operationId: string; readonly input: unknown },
): Promise<GuessedInvocation> => {
  const result = await context.runCliResult(
    [
      'invoke',
      guess.operationId,
      '--input',
      JSON.stringify(guess.input),
      '--contract-version',
      '1',
      '--input-digest',
      guessedDigest('a'),
      '--output-digest',
      guessedDigest('b'),
      '--contract-digest',
      guessedDigest('c'),
    ],
    `${guess.secret}\n`,
  );
  return { result, rejection: rejectionOf(parsedEnvelope(result)) };
};

const invokedOutput = async (
  session: AgentSession,
  operationId: string,
  input: unknown,
  identity?: Identity,
): Promise<unknown> => {
  const invoked = await session.invoke(operationId, input, identity);
  if (invoked.output === undefined) {
    throw new Error(
      `${operationId} exited ${invoked.result.status ?? 'null'} without a normalized result${rejectionSuffix(invoked.rejection)}`,
    );
  }
  return invoked.output;
};

export const freshIdentity = (
  prefix: string,
): { readonly idempotencyKey: string; readonly requestId: string } => ({
  idempotencyKey: `${prefix}-${randomHex()}`,
  requestId: `verify-${randomHex()}`,
});

export const agentPrincipalId = async (session: AgentSession): Promise<string> =>
  selfSchema.parse(await invokedOutput(session, 'identity.self.read', {})).principal.principalId;

export interface BuyTerms {
  readonly quantity: string;
  readonly limitPrice: string;
}

export const buyPlanInput = (terms: BuyTerms) => ({
  accountId: 'acct-1',
  baseAsset: 'BTC',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: terms.quantity,
  orderType: 'limit',
  limitPrice: terms.limitPrice,
  timeInForce: 'good_til_cancelled',
  completion: { kind: 'exact', quantity: terms.quantity },
  bindingId: 'verification-venue',
  executionPosture: 'verification_fixture',
});

export const planBuy = async (session: AgentSession, terms: BuyTerms): Promise<Planned> => {
  const output = await invokedOutput(session, 'exchange.plan', buyPlanInput(terms));
  const { kind } = kindSchema.parse(output);
  if (kind !== 'planned') {
    throw new Error(`exchange.plan of ${terms.quantity} at ${terms.limitPrice} returned ${kind}`);
  }
  return plannedSchema.parse(output);
};

export const propose = async (
  session: AgentSession,
  planned: Pick<Planned, 'planId' | 'planDigest'>,
  identity: Identity,
): Promise<Proposal> =>
  proposalSchema.parse(
    await invokedOutput(
      session,
      'action.propose',
      {
        idempotencyKey: identity.idempotencyKey,
        callerRequestId: identity.requestId,
        planId: planned.planId,
        planDigest: planned.planDigest,
      },
      identity,
    ),
  );

export const outputKind = (output: unknown, fallback: string): string => {
  const parsed = kindSchema.safeParse(output);
  return parsed.success ? parsed.data.kind : fallback;
};

export const acceptedAction = (label: string, proposal: Proposal): Action => {
  if (proposal.kind !== 'accepted') {
    throw new Error(`${label} proposal was rejected with reason ${proposal.reason}`);
  }
  return proposal.action;
};

export const readAction = async (session: AgentSession, actionId: string): Promise<Action> =>
  visibleActionSchema.parse(await invokedOutput(session, 'action.read', { actionId })).action;

const proposedDetail = (proposal: Proposal): ProposedDetail =>
  proposal.kind === 'accepted'
    ? { kind: 'accepted', action: actionDetailSchema.parse(proposal.action) }
    : { kind: 'rejected', reason: proposal.reason };

export const proposeBuyDetail = async (
  session: AgentSession,
  request: { readonly terms: BuyTerms; readonly idempotencyPrefix: string },
) => {
  const planned = await planBuy(session, request.terms);
  const proposal = await propose(session, planned, freshIdentity(request.idempotencyPrefix));
  return { planned, proposal, proposed: proposedDetail(proposal) };
};

export const proposeAcceptedBuy = async (
  session: AgentSession,
  request: { readonly terms: BuyTerms; readonly label: string; readonly idempotencyPrefix: string },
) => {
  const { planned, proposal, proposed } = await proposeBuyDetail(session, request);
  if (proposed.kind === 'rejected') {
    throw new Error(`${request.label} proposal was rejected with reason ${proposed.reason}`);
  }
  return { planned, proposal, action: proposed.action };
};

export const readActionDetail = async (
  session: AgentSession,
  actionId: string,
): Promise<ActionDetail> => actionDetailSchema.parse(await readAction(session, actionId));

export const waitForAction = async (
  session: AgentSession,
  actionId: string,
  states: readonly ActionState[],
  timeoutMilliseconds = actionWaitDefaultMilliseconds,
): Promise<Action> => {
  const deadline = Date.now() + timeoutMilliseconds;
  for (;;) {
    const action = await readAction(session, actionId);
    if (states.includes(action.state)) return action;
    if (Date.now() >= deadline) {
      throw new Error(
        `action ${actionId} was ${action.state} after ${timeoutMilliseconds} ms, expected ${states.join(' or ')}`,
      );
    }
    await delay(actionPollMilliseconds);
  }
};

export const waitForTrustedClock = async (
  session: AgentSession,
  deadlineMilliseconds: number,
): Promise<void> => {
  const deadline = Date.now() + deadlineMilliseconds;
  for (;;) {
    const { clock } = lifecycleStatusSchema.parse(
      await invokedOutput(session, 'lifecycle.status', {}),
    );
    if (clock === 'trusted') return;
    if (Date.now() >= deadline) {
      throw new Error(
        `daemon clock was ${clock} after ${deadlineMilliseconds} ms, expected trusted`,
      );
    }
    await delay(actionPollMilliseconds);
  }
};

const auditReadPageLimit = 50;
const auditReadMaximumPages = 40;

export const auditEventTypes = async (context: ScenarioContext): Promise<string[]> => {
  const eventTypes: string[] = [];
  let cursor: string | null = null;
  for (let pageCount = 0; pageCount < auditReadMaximumPages; pageCount += 1) {
    const { result, output } = await runHuman(context, [
      'audit',
      'read',
      '--limit',
      String(auditReadPageLimit),
      ...(cursor === null ? [] : ['--cursor', cursor]),
    ]);
    if (result.status !== 0) throw new Error('audit read failed');
    const page = auditPageSchema.parse(output);
    eventTypes.push(...page.records.map((record) => record.eventType));
    cursor = page.nextCursor;
    if (cursor === null) return eventTypes;
  }
  throw new Error(
    `audit read named a cursor on every one of ${auditReadMaximumPages} pages of ${auditReadPageLimit} records`,
  );
};

const exportedRecordSchema = z
  .object({ eventType: z.string(), evidence: z.record(z.string(), z.unknown()) })
  .loose();

export const exportedAudit = async (context: ScenarioContext, evidenceName: string) => {
  const exported = await context.runCliResult(
    ['audit', 'export', '--automation'],
    `${context.passphrase}\n`,
  );
  context.writeEvidence(evidenceName, commandEvidence(exported));
  const reference = z
    .object({ exportFileReference: z.string() })
    .loose()
    .safeParse(JSON.parse(exported.stdout || '{}'));
  if (exported.status !== 0 || !reference.success) {
    throw new Error('stendar audit export did not name an export file');
  }
  return readFileSync(
    join(context.scratchRoot, 'state', 'audit-exports', reference.data.exportFileReference),
    'utf8',
  )
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => exportedRecordSchema.parse(JSON.parse(line)));
};

export const auditVerified = async (context: ScenarioContext): Promise<boolean> => {
  const { result, output } = await runHuman(context, ['audit', 'verify']);
  return result.status === 0 && verifiedAuditSchema.safeParse(output).success;
};

export const writeScratchJson = (
  context: ScenarioContext,
  fileName: string,
  value: unknown,
): string => {
  const path = join(context.scratchRoot, 'workspace', fileName);
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  return path;
};

export const occurrences = (values: readonly string[], value: string): number =>
  values.filter((entry) => entry === value).length;

export type VenueRequestView = Pick<
  VenueExternalRecord['requests'][number],
  'kind' | 'correlationId'
>;

export const compareAsStrings = (left: unknown, right: unknown): number => {
  const leftText = String(left);
  const rightText = String(right);
  if (leftText === rightText) return 0;
  return leftText < rightText ? -1 : 1;
};

export const submitCorrelations = (requests: readonly VenueRequestView[]): (string | null)[] =>
  requests.filter((request) => request.kind === 'submit').map((request) => request.correlationId);

export const venueRecord = async (context: ScenarioContext): Promise<VenueExternalRecord> => {
  if (context.readVenueRecord === undefined) throw new Error('venue record is unavailable');
  return context.readVenueRecord();
};
