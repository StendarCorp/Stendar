import { Data } from 'effect';
import { z } from 'zod';
import { DecimalSchema, RefusedValueError, type Decimal } from '../../contracts/index.js';
import { PolicyRuleSchema } from '../policy/index.js';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
  type StandingAuthorizationWindowTotals,
} from '../standing-authorizations/index.js';

declare const ReservationIdTypeId: unique symbol;

export type ReservationId = string & {
  readonly [ReservationIdTypeId]: typeof ReservationIdTypeId;
};

const reservationIdPattern = /^rsv_[0-9a-f]{32}$/u;

const isReservationId = (value: string): value is ReservationId => reservationIdPattern.test(value);

export const reservationId = (value: string): ReservationId => {
  if (!isReservationId(value)) {
    throw new RefusedValueError('reservation ID must match the generated identifier');
  }
  return value;
};

export const CAPACITY_KINDS = [
  'standing_authorization',
  'policy_rule',
  'capability_control',
] as const;
export const RESERVATION_STATUSES = ['active', 'consumed', 'released'] as const;
export const USAGE_SOURCES = ['outcome', 'contradiction'] as const;

export const CAPABILITY_CONTROL_CAPACITY_LIMITS = ['rollingNotional', 'rollingOrderCount'] as const;

export type CapacityKind = (typeof CAPACITY_KINDS)[number];
export type CapabilityControlCapacityLimit = (typeof CAPABILITY_CONTROL_CAPACITY_LIMITS)[number];
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];
export type UsageSource = (typeof USAGE_SOURCES)[number];

const timestamp = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();
const windowMilliseconds = z.number().int().positive().nullable();

export const ReservationActionIdSchema = z.string().regex(/^act_[0-9a-f]{32}$/u);

const capabilityControlCapacityRefPattern = new RegExp(
  `^con_[0-9a-f]{32}:(?:${CAPABILITY_CONTROL_CAPACITY_LIMITS.join('|')})$`,
  'u',
);

export const CapacitySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('standing_authorization'),
      ref: z
        .string()
        .regex(/^sta_[0-9a-f]{32}$/u)
        .transform(standingAuthorizationId),
    })
    .strict(),
  z
    .object({
      kind: z.literal('policy_rule'),
      ref: PolicyRuleSchema.options[0].shape.name,
    })
    .strict(),
  z
    .object({
      kind: z.literal('capability_control'),
      ref: z.string().regex(capabilityControlCapacityRefPattern),
    })
    .strict(),
]);

export type Capacity = z.infer<typeof CapacitySchema>;

export const capabilityControlCapacityRef = (
  bindingId: string,
  limit: CapabilityControlCapacityLimit,
): string => {
  const ref = `${bindingId}:${limit}`;
  if (!capabilityControlCapacityRefPattern.test(ref)) {
    throw new TypeError(
      'capability-control capacity must name a connection ID and a rolling limit',
    );
  }
  return ref;
};

export const capacityKey = (capacity: Capacity): string => `${capacity.kind}:${capacity.ref}`;

export const NotionalLimitSchema = z.object({ limit: DecimalSchema, windowMilliseconds }).strict();

export const CountLimitSchema = z.object({ limit: count, windowMilliseconds }).strict();

export type NotionalLimit = z.infer<typeof NotionalLimitSchema>;
export type CountLimit = z.infer<typeof CountLimitSchema>;

export const ReservationRequestSchema = z
  .object({
    capacity: CapacitySchema,
    notional: DecimalSchema,
    count,
    notionalLimit: NotionalLimitSchema.optional(),
    countLimit: CountLimitSchema.optional(),
  })
  .strict();

export type ReservationRequest = z.infer<typeof ReservationRequestSchema>;

export const ActualUsageSchema = z.object({ notional: DecimalSchema, count }).strict();

export type ActualUsage = z.infer<typeof ActualUsageSchema>;

export const UncertaintyAllowanceSchema = StandingAuthorizationDocumentSchema.shape.uncertainty;

export type UncertaintyAllowance = z.infer<typeof UncertaintyAllowanceSchema>;

export const ReservationSchema = z
  .object({
    id: z.string().regex(reservationIdPattern).transform(reservationId),
    actionId: ReservationActionIdSchema,
    capacity: CapacitySchema,
    notional: DecimalSchema,
    count,
    notionalLimit: NotionalLimitSchema.nullable(),
    countLimit: CountLimitSchema.nullable(),
    status: z.enum(RESERVATION_STATUSES),
    allowanceApplied: z.boolean(),
    createdAt: timestamp,
    resolvedAt: timestamp.nullable(),
  })
  .strict()
  .refine((reservation) => (reservation.status === 'active') === (reservation.resolvedAt === null));

export type Reservation = z.infer<typeof ReservationSchema>;

export const UsageSchema = z
  .object({
    actionId: ReservationActionIdSchema,
    capacity: CapacitySchema,
    sequence: z.number().int().positive(),
    notional: DecimalSchema,
    count,
    aboveLimit: z.boolean(),
    source: z.enum(USAGE_SOURCES),
    recordedAt: timestamp,
  })
  .strict();

export type Usage = z.infer<typeof UsageSchema>;

export type CapacityTotals = StandingAuthorizationWindowTotals;

export const UnreadableAmountSchema = z
  .object({
    table: z.enum(['stendar_authority_reservations', 'stendar_authority_usage']),
    row: z.number().int(),
    actionId: ReservationActionIdSchema.optional(),
  })
  .strict();
export type UnreadableAmount = z.infer<typeof UnreadableAmountSchema>;

export interface ClosedLimits {
  readonly kind: 'limits_closed';
  readonly unreadable: readonly [UnreadableAmount, ...UnreadableAmount[]];
}

export const areClosedLimits = (value: object): value is ClosedLimits =>
  'kind' in value && value.kind === 'limits_closed';

export type CapacityRoom =
  | { readonly kind: 'fits' }
  | { readonly kind: 'insufficient'; readonly capacity: Capacity };

export type ReservationResult =
  | { readonly kind: 'reserved'; readonly reservations: readonly Reservation[] }
  | { readonly kind: 'insufficient'; readonly capacity: Capacity }
  | ClosedLimits;

export type UncertaintyAllowanceResult =
  | { readonly applied: false }
  | { readonly applied: true; readonly notional: Decimal };

export type ReservationInputField =
  | 'actionId'
  | 'capacity'
  | 'requests'
  | 'actual'
  | 'notional'
  | 'count'
  | 'notionalLimit'
  | 'countLimit'
  | 'windowMilliseconds'
  | 'excludeActionId'
  | 'grantId'
  | 'uncertainty'
  | 'uncertainSince'
  | 'now'
  | 'recordedAt';

export class ReservationInputError extends Data.TaggedError('ReservationInputError')<{
  readonly field: ReservationInputField;
}> {}

export class ReservationStoredFactError extends Data.TaggedError('ReservationStoredFactError')<{
  readonly fact: 'reservation' | 'usage';
  readonly id: string;
}> {}
