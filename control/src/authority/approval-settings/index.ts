import { z } from 'zod';
import {
  CREDENTIAL_ID_PATTERN,
  DecimalSchema,
  compareDecimal,
  type Decimal,
} from '../../contracts/index.js';
import {
  ClockUncertaintyReportSchema,
  type ClockUncertaintyReport,
} from '../../lifecycle/index.js';
import { fieldsOrder, rankOrder, type Order } from '../../contracts/fact-order.js';

export const APPROVAL_SETTINGS_READ_OPERATION = 'authority.approval-settings.read' as const;
export const APPROVAL_SETTINGS_SET_OPERATION = 'authority.approval-settings.set' as const;

export const EXCHANGE_APPROVAL_VALIDITY_DEFAULT_MILLISECONDS = 900_000;

const millisecondsValiditySchema = z
  .object({
    kind: z.literal('milliseconds'),
    milliseconds: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

const noExpiryValiditySchema = z.object({ kind: z.literal('no_expiry') }).strict();

const defaultSettingValueSchema = z.object({ kind: z.literal('default') }).strict();

export const ApprovalValiditySchema = z.discriminatedUnion('kind', [
  millisecondsValiditySchema,
  noExpiryValiditySchema,
]);

export const ApprovalSettingValueSchema = z.discriminatedUnion('kind', [
  millisecondsValiditySchema,
  noExpiryValiditySchema,
  defaultSettingValueSchema,
]);

export type ApprovalSettingKey = 'global' | `effect_type:${string}`;

const approvalSettingKeyPattern = /^(?:global|effect_type:[a-z][a-z0-9_]{0,63})$/u;

const isApprovalSettingKey = (value: string): value is ApprovalSettingKey =>
  approvalSettingKeyPattern.test(value);

export const ApprovalSettingKeySchema = z
  .string()
  .regex(approvalSettingKeyPattern)
  .refine(isApprovalSettingKey);

export type ApprovalValidity = z.infer<typeof ApprovalValiditySchema>;
export type ApprovalSettingValue = z.infer<typeof ApprovalSettingValueSchema>;
export type ApprovalValidityKind = ApprovalSettingValue['kind'];

export const APPROVAL_VALIDITY_KINDS = ApprovalSettingValueSchema.options.map(
  (option) => option.shape.kind.value,
);

export const APPROVAL_VALIDITY_SOURCES = ['approval', 'effect_type', 'global', 'default'] as const;

export type ApprovalValiditySource = (typeof APPROVAL_VALIDITY_SOURCES)[number];

export interface ApprovalDeadline {
  readonly approvalValidUntil: string | null;
  readonly approvalNoExpiry: boolean;
}

const decidedAtSchema = z.iso.datetime({ offset: true });

export const approvalDeadline = (input: {
  readonly decidedAt: string;
  readonly validity: ApprovalValidity;
}): ApprovalDeadline => {
  if (!decidedAtSchema.safeParse(input.decidedAt).success) {
    throw new TypeError('approval decision time must be an offset datetime');
  }
  const { validity } = input;
  switch (validity.kind) {
    case 'milliseconds':
      return {
        approvalValidUntil: new Date(
          Date.parse(input.decidedAt) + validity.milliseconds,
        ).toISOString(),
        approvalNoExpiry: false,
      };
    case 'no_expiry':
      return { approvalValidUntil: null, approvalNoExpiry: true };
    default: {
      const unreachable: never = validity;
      throw new TypeError(`unknown approval validity ${String(unreachable)}`);
    }
  }
};

export const CardApprovalCapSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bounded'), amount: DecimalSchema }).strict(),
  z.object({ kind: z.literal('unbounded') }).strict(),
]);

export type CardApprovalCap = z.infer<typeof CardApprovalCapSchema>;

export const CARD_APPROVAL_CAP_KINDS = CardApprovalCapSchema.options.map(
  (option) => option.shape.kind.value,
);

const storedVersion = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const CardApprovalCapSettingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('unset'), version: z.literal(0) }).strict(),
  z
    .object({
      kind: z.literal('set'),
      cap: CardApprovalCapSchema,
      version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
]);

export type CardApprovalCapSetting = z.infer<typeof CardApprovalCapSettingSchema>;

export const cardApprovalCapAllows = (input: {
  readonly cap: CardApprovalCap;
  readonly worstCaseNotional: Decimal;
}): boolean =>
  input.cap.kind === 'unbounded' || compareDecimal(input.worstCaseNotional, input.cap.amount) <= 0;

export const AgentCardCapSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z.object({ kind: z.literal('bounded'), amount: DecimalSchema }).strict(),
]);

export type AgentCardCap = z.infer<typeof AgentCardCapSchema>;

export const AGENT_CARD_CAP_KINDS = AgentCardCapSchema.options.map(
  (option) => option.shape.kind.value,
);

const agentCardEndSchema = z.iso.datetime();

export const AgentCardApprovalsSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('off') }).strict(),
  z
    .object({
      kind: z.literal('on'),
      cap: AgentCardCapSchema,
      endsAt: agentCardEndSchema.nullable(),
    })
    .strict(),
]);

export type AgentCardApprovals = z.infer<typeof AgentCardApprovalsSchema>;

export const AGENT_CARD_APPROVALS_KINDS = AgentCardApprovalsSchema.options.map(
  (option) => option.shape.kind.value,
);

export const AGENT_CARD_APPROVALS_MAXIMUM_MILLISECONDS = 365 * 86_400_000;

export const AgentCardApprovalsDurationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('no_end') }).strict(),
  z
    .object({
      kind: z.literal('milliseconds'),
      milliseconds: z.number().int().positive().max(AGENT_CARD_APPROVALS_MAXIMUM_MILLISECONDS),
    })
    .strict(),
  z.object({ kind: z.literal('until'), endsAt: agentCardEndSchema }).strict(),
]);

export type AgentCardApprovalsDuration = z.infer<typeof AgentCardApprovalsDurationSchema>;

export const AgentCardApprovalsRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('off') }).strict(),
  z
    .object({
      kind: z.literal('on'),
      cap: AgentCardCapSchema,
      duration: AgentCardApprovalsDurationSchema,
    })
    .strict(),
]);

export type AgentCardApprovalsRequest = z.infer<typeof AgentCardApprovalsRequestSchema>;

export const AGENT_CARD_APPROVALS_STATES = ['on', 'off', 'ended', 'unknown'] as const;

export type AgentCardApprovalsState = (typeof AGENT_CARD_APPROVALS_STATES)[number];

export const AGENT_CARD_APPROVALS_LIST_OPERATION = 'authority.agent-card-approvals.list' as const;
export const AGENT_CARD_APPROVALS_SET_OPERATION = 'authority.agent-card-approvals.set' as const;
export const CARD_APPROVAL_CAP_READ_OPERATION = 'authority.card-approval-cap.read' as const;
export const CARD_APPROVAL_CAP_SET_OPERATION = 'authority.card-approval-cap.set' as const;

export const AgentCardCredentialIdSchema = z.string().regex(CREDENTIAL_ID_PATTERN);

const agentCardApprovalsListMaximumCredentials = 64;

export const AgentCardApprovalsListInputSchema = z
  .object({
    credentialIds: z
      .array(AgentCardCredentialIdSchema)
      .min(1)
      .max(agentCardApprovalsListMaximumCredentials)
      .optional(),
  })
  .strict();

export type AgentCardApprovalsListInput = z.infer<typeof AgentCardApprovalsListInputSchema>;

export const AgentCardApprovalsCarriedFromSchema = z
  .array(z.object({ credentialId: AgentCardCredentialIdSchema, version: storedVersion }).strict())
  .min(1)
  .max(agentCardApprovalsListMaximumCredentials);

export type AgentCardApprovalsCarriedFrom = z.infer<typeof AgentCardApprovalsCarriedFromSchema>;

export const AgentCardApprovalsSetInputSchema = z
  .object({
    credentialId: AgentCardCredentialIdSchema,
    approvals: AgentCardApprovalsRequestSchema,
    expectedVersion: storedVersion,
    carriedFrom: AgentCardApprovalsCarriedFromSchema.optional(),
  })
  .strict();

export type AgentCardApprovalsSetInput = z.infer<typeof AgentCardApprovalsSetInputSchema>;

export const AgentCardApprovalsSettingSchema = z
  .object({ approvals: AgentCardApprovalsSchema, version: storedVersion })
  .strict();

export type AgentCardApprovalsSetting = z.infer<typeof AgentCardApprovalsSettingSchema>;

export const AgentCardApprovalsEntrySchema = z
  .object({
    credentialId: AgentCardCredentialIdSchema,
    displayName: z.string().min(1).max(256),
    approvals: AgentCardApprovalsSchema,
    version: storedVersion,
    state: z.enum(AGENT_CARD_APPROVALS_STATES),
  })
  .strict();

export type AgentCardApprovalsEntry = z.infer<typeof AgentCardApprovalsEntrySchema>;

export const AgentCardApprovalsListedSchema = z
  .object({
    kind: z.literal('listed'),
    agents: z.array(AgentCardApprovalsEntrySchema),
    expired: z.array(AgentCardApprovalsEntrySchema),
  })
  .strict();

export type AgentCardApprovalsListed = z.infer<typeof AgentCardApprovalsListedSchema>;

export type CardApprovalClock =
  | { readonly kind: 'trusted'; readonly nowMilliseconds: number }
  | { readonly kind: 'clock_uncertain'; readonly clock: ClockUncertaintyReport };

export const AgentCardApprovalsSetResultSchema = z.union([
  z
    .object({
      kind: z.enum(['set', 'version_conflict']),
      credentialId: AgentCardCredentialIdSchema,
      setting: AgentCardApprovalsSettingSchema,
    })
    .strict(),
  z
    .object({
      kind: z.enum([
        'unknown_credential',
        'not_eligible',
        'end_time_out_of_range',
        'replaced_changed',
      ]),
    })
    .strict(),
  z.object({ kind: z.literal('clock_uncertain'), clock: ClockUncertaintyReportSchema }).strict(),
]);

export type AgentCardApprovalsSetResult = z.infer<typeof AgentCardApprovalsSetResultSchema>;

export const agentCardApprovalsState = (input: {
  readonly approvals: AgentCardApprovals;
  readonly clock: CardApprovalClock;
}): AgentCardApprovalsState => {
  const { approvals, clock } = input;
  if (approvals.kind === 'off') return 'off';
  if (clock.kind === 'clock_uncertain') return 'unknown';
  return approvals.endsAt !== null && Date.parse(approvals.endsAt) <= clock.nowMilliseconds
    ? 'ended'
    : 'on';
};

type AgentCardApprovalsOn = Omit<Extract<AgentCardApprovals, { readonly kind: 'on' }>, 'kind'>;

export type EffectiveAgentCardApprovals =
  | { readonly kind: 'off' }
  | { readonly kind: 'unknown' }
  | ({ readonly kind: 'on' } & AgentCardApprovalsOn);

export const effectiveAgentCardApprovals = (input: {
  readonly approvals: AgentCardApprovals;
  readonly clock: CardApprovalClock;
}): EffectiveAgentCardApprovals => {
  const state = agentCardApprovalsState(input);
  if (state === 'unknown') return { kind: 'unknown' };
  return state === 'on' && input.approvals.kind === 'on' ? input.approvals : { kind: 'off' };
};

const agentCapOrder: Order<AgentCardCap> = (before, after) => {
  if (before.kind === 'none') return after.kind === 'none' ? 'unchanged' : 'narrows';
  if (after.kind === 'none') return 'widens';
  const compared = compareDecimal(after.amount, before.amount);
  if (compared > 0) return 'widens';
  return compared < 0 ? 'narrows' : 'unchanged';
};

const agentCardEndOrder = rankOrder<string | null>((endsAt) =>
  endsAt === null ? Number.POSITIVE_INFINITY : Date.parse(endsAt),
);

const agentCardApprovalsOnOrder = fieldsOrder<AgentCardApprovalsOn>({
  cap: agentCapOrder,
  endsAt: agentCardEndOrder,
});

export const agentCardApprovalsOrder: Order<EffectiveAgentCardApprovals> = (before, after) => {
  if (before.kind === 'unknown' || after.kind === 'unknown') return 'unknown';
  if (after.kind === 'off') return before.kind === 'off' ? 'unchanged' : 'narrows';
  if (before.kind === 'off') return 'widens';
  return agentCardApprovalsOnOrder(before, after);
};

export const agentCardApprovalsText = (input: {
  readonly approvals: AgentCardApprovals;
  readonly state: AgentCardApprovalsState;
}): string => {
  const { approvals } = input;
  if (approvals.kind === 'off') return 'card approvals off';
  if (input.state === 'ended' && approvals.endsAt !== null) {
    return `card approvals ended at ${approvals.endsAt}`;
  }
  const cap =
    approvals.cap.kind === 'none' ? 'no agent cap' : `agent cap ${approvals.cap.amount} per card`;
  const end = approvals.endsAt === null ? 'no end time' : `until ${approvals.endsAt}`;
  const paused = input.state === 'unknown' ? ', paused until the clock is trusted' : '';
  return `card approvals on, ${cap}, ${end}${paused}`;
};

export const lowerAgentCardCap = (left: AgentCardCap, right: AgentCardCap): AgentCardCap => {
  if (left.kind === 'none') return right;
  if (right.kind === 'none') return left;
  return compareDecimal(right.amount, left.amount) < 0 ? right : left;
};

export const lowerCardApprovalCap = (input: {
  readonly shared: CardApprovalCapSetting;
  readonly agent: AgentCardCap;
}): CardApprovalCap => {
  const shared: AgentCardCap =
    input.shared.kind === 'set' && input.shared.cap.kind === 'bounded'
      ? input.shared.cap
      : { kind: 'none' };
  const lower = lowerAgentCardCap(shared, input.agent);
  return lower.kind === 'none' ? { kind: 'unbounded' } : lower;
};

export type CardApprovalLimit =
  | { readonly kind: 'off' }
  | { readonly kind: 'on'; readonly cap: CardApprovalCap };

export const cardApprovalLimit = (input: {
  readonly shared: CardApprovalCapSetting;
  readonly agent: AgentCardApprovals;
  readonly clock: CardApprovalClock;
}): CardApprovalLimit => {
  const { agent } = input;
  if (
    agent.kind === 'off' ||
    agentCardApprovalsState({ approvals: agent, clock: input.clock }) !== 'on'
  ) {
    return { kind: 'off' };
  }
  return { kind: 'on', cap: lowerCardApprovalCap({ shared: input.shared, agent: agent.cap }) };
};
