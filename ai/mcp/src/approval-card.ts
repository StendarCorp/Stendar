import { randomBytes } from 'node:crypto';

import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type InputRequest,
  type McpServer,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { actionProposeContract, actionReadContract } from '@stendar/control/actions/operations';
import {
  proposalCardActionSchema,
  proposalCardAnswerContract,
  proposalCardReadContract,
} from '@stendar/control/authority/financial-operations';
import {
  AgentAppHostSchema,
  CARD_ANSWER_REFUSALS,
  CARD_ANSWERS,
  CARD_APPROVE_OFFERS,
  CARD_DECIDED_OUTCOMES,
  type AgentAppHost,
  type CardAnswer,
  type CardApproveOffer,
  type DecisionMaterial,
} from '@stendar/control/authority/proposals';
import type { OperationReference } from '@stendar/control/contracts/domain-envelopes';
import { posixCommand, posixWord } from '@stendar/control/contracts/shell-words';
import { z } from 'zod';

import { APP_CARD_MIME_TYPE } from './approval-card-resource.js';
import { connectionClientIdentity } from './connection-client-identity.js';

export const CARD_INPUT_KEY = 'approval';

export const APP_CARD_META_KEY = 'stendar/approval-card';

export const APP_CARD_ANSWER_TOOL = 'stendar_approval_card_answer';

const UI_EXTENSION = 'io.modelcontextprotocol/ui';

const CARD_STATE_TTL_SECONDS = 600;

export const CardOutcomeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('decided'),
      outcome: z.enum(CARD_DECIDED_OUTCOMES),
      action: proposalCardActionSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('not_decided'),
      reason: z.enum([
        'dismissed',
        'not_sent',
        'not_shown',
        'clock_uncertain',
        'unknown',
        ...CARD_ANSWER_REFUSALS,
      ]),
    })
    .strict(),
  z.object({ kind: z.literal('outcome_unknown') }).strict(),
]);

export type CardOutcome = z.infer<typeof CardOutcomeSchema>;

type Proposal = z.infer<typeof actionProposeContract.output>;

const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/u);

const CardStateSchema = z
  .object({
    idempotencyKey: z.string().min(1).max(256),
    binding: z
      .object({
        actionId: z.string().min(1).max(128),
        planDigest: DigestSchema,
        materialDigest: DigestSchema,
        assignmentVersion: z.number().int().positive(),
      })
      .strict(),
    offer: z.enum(CARD_APPROVE_OFFERS),
    host: AgentAppHostSchema,
    proposal: actionProposeContract.output,
  })
  .strict();

export type CardState = z.infer<typeof CardStateSchema>;

export type CardInvocation =
  | { readonly kind: 'answered'; readonly output: unknown }
  | { readonly kind: 'not_sent' }
  | { readonly kind: 'outcome_unknown' };

export type CardRelay = (
  contract: { readonly operationId: OperationReference['operationId'] },
  input: unknown,
) => Promise<CardInvocation>;

export interface CardShown {
  readonly state: CardState;
  readonly material: DecisionMaterial;
}

type CardSurface = 'form' | 'app';

interface CardHost {
  readonly host: AgentAppHost;
  readonly surface: CardSurface;
}

export type CardHostRead =
  | { readonly kind: 'host'; readonly host: CardHost }
  | { readonly kind: 'no-card-surface' }
  | { readonly kind: 'unrecognized-client' };

export type CardRead =
  | { readonly kind: 'ask'; readonly card: CardShown }
  | { readonly kind: 'not-asking' | 'no-longer-asking' }
  | { readonly kind: 'unreadable' };

export type CurrentProposal =
  | { readonly kind: 'read'; readonly proposal: Proposal }
  | { readonly kind: 'unreadable' };

export type ReturnedCard =
  | { readonly kind: 'card'; readonly state: CardState }
  | { readonly kind: 'no-card' }
  | { readonly kind: 'other-call' }
  | { readonly kind: 'unverified' };

export type AppCardRead =
  | { readonly kind: 'card'; readonly state: CardState }
  | { readonly kind: 'other-card' }
  | { readonly kind: 'unverified' };

const UNVERIFIED_STATE = { kind: 'unverified' } as const;

export const createCardVerifier = () => {
  const codec = createRequestStateCodec<CardState>({
    key: randomBytes(32),
    ttlSeconds: CARD_STATE_TTL_SECONDS,
  });
  return {
    mint: (state: CardState) => codec.mint(state),
    verify: (state: string, context: ServerContext) =>
      codec.verify(state, context).catch(() => UNVERIFIED_STATE),
  };
};

const CHOICE_TITLES: Readonly<Record<CardAnswer, string>> = {
  approve: 'Approve',
  reject: 'Reject',
};

const offeredAnswers = (offer: CardApproveOffer): readonly CardAnswer[] =>
  offer === 'offered' ? CARD_ANSWERS : ['reject'];

const choiceSchema = (offer: CardApproveOffer) => {
  const answers = offeredAnswers(offer);
  return {
    type: 'object' as const,
    properties: {
      decision: {
        type: 'string' as const,
        title: 'Decision',
        enum: [...answers],
        enumNames: answers.map((answer) => CHOICE_TITLES[answer]),
      },
    },
    required: ['decision'],
  };
};

const CARD_HEADING = 'Stendar asks you to approve';

const expiryLine = (material: DecisionMaterial) => `This request expires at ${material.expiresAt}.`;

export const decideCommand = (actionId: string): string =>
  posixCommand(['stendar', 'proposals', 'decide', actionId]);

const ownerRoutes = (actionId: string) =>
  `use your paired phone or Telegram, or run \`${decideCommand(actionId)}\` in a terminal`;

const cardNotice = (offer: CardApproveOffer, actionId: string) =>
  offer === 'offered'
    ? 'Approve lets Stendar run this action once. Reject denies it. Only you should answer.'
    : `This trade is above your card approval cap, so this card can only reject it. To approve it, ${ownerRoutes(actionId)}. Only you should answer.`;

const cardMessage = (material: DecisionMaterial, offer: CardApproveOffer, actionId: string) =>
  [
    `${CARD_HEADING}: ${material.title}`,
    ...material.lines.map((line) => `${line.label}: ${line.value}`),
    material.consequences,
    material.feeExplanation,
    expiryLine(material),
    cardNotice(offer, actionId),
  ].join('\n');

const appOutcomeTexts = (actionId: string) => ({
  approved_once: 'Approved. Stendar runs this action once.',
  rejected: 'Rejected. Stendar will not run this action.',
  outcome_unknown: `Stendar could not confirm your answer, so it may have been recorded. Run \`stendar actions show ${posixWord(actionId)}\` to see whether it decided the action.`,
  above_cap: `This trade is above your card approval cap. To approve it, ${ownerRoutes(actionId)}.`,
  emergency_stop:
    'An emergency stop holds this action, so it cannot start. After a resume, ask for a new proposal.',
  not_asking: `This action no longer waits for a decision. Run \`stendar actions show ${posixWord(actionId)}\` to see where it stands.`,
  retry: 'Your answer did not reach Stendar, and nothing was decided. You can answer again.',
  not_decided: `Nothing was decided. To decide, ${ownerRoutes(actionId)}.`,
});

const ClientFactsSchema = z.object({
  capabilities: z.looseObject({
    elicitation: z.looseObject({}).optional(),
    extensions: z.record(z.string(), z.unknown()).optional(),
  }),
  info: z.looseObject({ name: z.unknown(), version: z.unknown() }),
});

const UiExtensionSchema = z.looseObject({ mimeTypes: z.array(z.string()) });

type ClientFacts = z.infer<typeof ClientFactsSchema>;

const declaresForms = ({ elicitation }: ClientFacts['capabilities']) =>
  elicitation !== undefined && ('form' in elicitation || !('url' in elicitation));

const declaresApps = ({ extensions }: ClientFacts['capabilities']) =>
  UiExtensionSchema.safeParse(extensions?.[UI_EXTENSION]).data?.mimeTypes.includes(
    APP_CARD_MIME_TYPE,
  ) === true;

const EnvelopeSchema = z.record(z.string(), z.unknown());

const envelopeValue = (context: ServerContext, key: string): unknown =>
  EnvelopeSchema.safeParse(context.mcpReq.envelope).data?.[key];

type ClientFactsRead =
  | { readonly kind: 'facts'; readonly facts: ClientFacts }
  | { readonly kind: 'unrecognized-client' };

const clientFacts = (server: McpServer, context: ServerContext): ClientFactsRead => {
  const connection = connectionClientIdentity(server);
  const facts = ClientFactsSchema.safeParse({
    capabilities: envelopeValue(context, CLIENT_CAPABILITIES_META_KEY) ?? connection.capabilities,
    info: envelopeValue(context, CLIENT_INFO_META_KEY) ?? connection.info,
  });
  return facts.success ? { kind: 'facts', facts: facts.data } : { kind: 'unrecognized-client' };
};

const surfaceOf = (capabilities: ClientFacts['capabilities']): CardSurface | null => {
  if (declaresForms(capabilities)) return 'form';
  return declaresApps(capabilities) ? 'app' : null;
};

export const cardHost = (server: McpServer, context: ServerContext): CardHostRead => {
  const read = clientFacts(server, context);
  if (read.kind === 'unrecognized-client') return read;
  const surface = surfaceOf(read.facts.capabilities);
  if (surface === null) return { kind: 'no-card-surface' };
  const host = AgentAppHostSchema.safeParse({
    name: read.facts.info.name,
    version: read.facts.info.version,
  });
  return host.success
    ? { kind: 'host', host: { host: host.data, surface } }
    : { kind: 'unrecognized-client' };
};

export const showsApps = (server: McpServer, context: ServerContext): boolean => {
  const read = clientFacts(server, context);
  return read.kind === 'facts' && declaresApps(read.facts.capabilities);
};

const stopCodes: ReadonlySet<string> = new Set(['EMERGENCY_STOP', 'EMERGENCY_STOP_UNKNOWN']);

export const canBeDecided = (
  proposal: Proposal,
): proposal is Extract<Proposal, { readonly kind: 'accepted' }> =>
  proposal.kind === 'accepted' &&
  proposal.action.state === 'awaiting_approval' &&
  !stopCodes.has(proposal.action.blocker?.code ?? '');

export const isHeld = (proposal: Proposal): boolean =>
  proposal.kind === 'accepted' && proposal.action.blocker?.code === 'EMERGENCY_STOP';

export const currentProposal = async (
  relay: CardRelay,
  proposal: Proposal,
): Promise<CurrentProposal> => {
  if (proposal.kind !== 'accepted') return { kind: 'unreadable' };
  const read = await relay(actionReadContract, { actionId: proposal.action.id });
  if (read.kind !== 'answered') return { kind: 'unreadable' };
  const current = actionReadContract.output.safeParse(read.output);
  return current.success && current.data.kind === 'visible'
    ? { kind: 'read', proposal: { ...proposal, action: current.data.action } }
    : { kind: 'unreadable' };
};

export const readCard = async (request: {
  readonly relay: CardRelay;
  readonly proposal: Proposal;
  readonly idempotencyKey: string;
  readonly host: AgentAppHost;
}): Promise<CardRead> => {
  const { proposal } = request;
  if (!canBeDecided(proposal) || proposal.action.pendingReason !== null) {
    return { kind: 'not-asking' };
  }
  const actionId = proposal.action.id;
  const read = await request.relay(proposalCardReadContract, { actionId });
  if (read.kind !== 'answered') return { kind: 'not-asking' };
  const card = proposalCardReadContract.output.safeParse(read.output);
  if (!card.success) return { kind: 'unreadable' };
  if (card.data.kind === 'not_asking') return { kind: 'no-longer-asking' };
  if (card.data.kind !== 'asking') return { kind: 'not-asking' };
  const { planDigest, materialDigest, assignmentVersion, material, approve } = card.data.card;
  return {
    kind: 'ask',
    card: {
      state: {
        idempotencyKey: request.idempotencyKey,
        binding: { actionId, planDigest, materialDigest, assignmentVersion },
        offer: approve,
        host: request.host,
        proposal,
      },
      material,
    },
  };
};

export const cardRequest = ({ state, material }: CardShown): InputRequest =>
  inputRequired.elicit({
    message: cardMessage(material, state.offer, state.binding.actionId),
    requestedSchema: choiceSchema(state.offer),
  });

export const appCardMeta = ({ state, material }: CardShown, token: string) => ({
  [APP_CARD_META_KEY]: {
    token,
    actionId: state.binding.actionId,
    planDigest: state.binding.planDigest,
    materialDigest: state.binding.materialDigest,
    choices: offeredAnswers(state.offer).map((answer) => ({
      answer,
      title: CHOICE_TITLES[answer],
    })),
    heading: CARD_HEADING,
    title: material.title,
    lines: material.lines.map(({ label, value }) => ({ label, value })),
    consequences: material.consequences,
    feeExplanation: material.feeExplanation,
    expiry: expiryLine(material),
    notice: cardNotice(state.offer, state.binding.actionId),
    outcomes: appOutcomeTexts(state.binding.actionId),
  },
});

export const AppCardAnswerSchema = z
  .object({
    card: z.string().min(1).max(16_384),
    actionId: z.string().min(1).max(128),
    planDigest: DigestSchema,
    materialDigest: DigestSchema,
    decision: z.enum(CARD_ANSWERS),
  })
  .strict();

export type AppCardAnswer = z.infer<typeof AppCardAnswerSchema>;

export const appCardState = (verified: unknown, answer: AppCardAnswer): AppCardRead => {
  const parsed = CardStateSchema.safeParse(verified);
  if (!parsed.success) return { kind: 'unverified' };
  const { binding } = parsed.data;
  return binding.actionId === answer.actionId &&
    binding.planDigest === answer.planDigest &&
    binding.materialDigest === answer.materialDigest
    ? { kind: 'card', state: parsed.data }
    : { kind: 'other-card' };
};

const CardChoiceSchema = z.object({ decision: z.enum(CARD_ANSWERS) }).strict();

export type CardChoice =
  | { readonly kind: 'answer'; readonly answer: CardAnswer }
  | { readonly kind: 'none' };

export const cardChoice = (responses: Record<string, unknown> | undefined): CardChoice => {
  const response = inputResponse(responses, CARD_INPUT_KEY);
  if (response.kind !== 'elicit' || response.action !== 'accept') return { kind: 'none' };
  const content = acceptedContent(responses, CARD_INPUT_KEY, CardChoiceSchema);
  return content === undefined ? { kind: 'none' } : { kind: 'answer', answer: content.decision };
};

export const returnedCard = (context: ServerContext, idempotencyKey: string): ReturnedCard => {
  const state = context.mcpReq.requestState();
  if (state === undefined) return { kind: 'no-card' };
  const parsed = CardStateSchema.safeParse(state);
  if (!parsed.success) return { kind: 'unverified' };
  return parsed.data.idempotencyKey === idempotencyKey
    ? { kind: 'card', state: parsed.data }
    : { kind: 'other-call' };
};

export const relayCardAnswer = async (request: {
  readonly relay: CardRelay;
  readonly state: CardState;
  readonly choice: CardChoice;
}): Promise<CardOutcome> => {
  const { state, choice } = request;
  if (choice.kind === 'none') return { kind: 'not_decided', reason: 'dismissed' };
  if (!offeredAnswers(state.offer).includes(choice.answer)) {
    return { kind: 'not_decided', reason: 'above_cap' };
  }
  const answered = await request.relay(proposalCardAnswerContract, {
    ...state.binding,
    answer: choice.answer,
    host: state.host,
  });
  if (answered.kind === 'outcome_unknown') return { kind: 'outcome_unknown' };
  if (answered.kind === 'not_sent') return { kind: 'not_decided', reason: 'not_sent' };
  const parsed = proposalCardAnswerContract.output.safeParse(answered.output);
  if (!parsed.success) return { kind: 'outcome_unknown' };
  const result = parsed.data;
  switch (result.kind) {
    case 'decided':
      return { kind: 'decided', outcome: result.outcome, action: result.action };
    case 'clock_uncertain':
    case 'unknown':
      return { kind: 'not_decided', reason: result.kind };
    case 'above_cap':
    case 'not_asking':
    case 'stale':
    case 'emergency_stop':
    case 'policy_denied':
      return { kind: 'not_decided', reason: result.kind };
  }
};
