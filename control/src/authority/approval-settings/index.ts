import { z } from 'zod';
import { DecimalSchema, compareDecimal, type Decimal } from '../../contracts/index.js';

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

export type CardApprovalCapSetting =
  | { readonly kind: 'unset'; readonly version: 0 }
  | { readonly kind: 'set'; readonly cap: CardApprovalCap; readonly version: number };

export const cardApprovalCapAllows = (input: {
  readonly setting: CardApprovalCapSetting;
  readonly worstCaseNotional: Decimal;
}): boolean => {
  if (input.setting.kind === 'unset') return true;
  const { cap } = input.setting;
  return cap.kind === 'unbounded' || compareDecimal(input.worstCaseNotional, cap.amount) <= 0;
};
