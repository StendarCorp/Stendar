import { z } from 'zod';
import type { ActionRow } from '../actions/assembly.js';
import type { StoredPlan } from '../actions/index.js';
import { roomFor, readClosedLimits } from '../authority/reservations/assembly.js';
import { UnreadableAmountSchema, type ClosedLimits } from '../authority/reservations/index.js';
import type { TransactionContext } from '../resources/index.js';
import {
  policyBudgetCapacityRequests,
  type EvaluatedPolicy,
  type FinancialCoordinationAccess,
} from './financial-support.js';
import {
  exhaustedLimitBlocker,
  type ActionBlocker,
  type CapabilityControlRequest,
} from './live-controls.js';

const LIMITS_UNREADABLE = 'LIMITS_UNREADABLE';

const LimitsUnreadableBlockerSchema = z.object({
  code: z.literal(LIMITS_UNREADABLE),
  details: UnreadableAmountSchema,
});

export const limitsUnreadableBlocker = ({ unreadable: [first] }: ClosedLimits): ActionBlocker => ({
  code: LIMITS_UNREADABLE,
  message:
    'an amount held or used under a limit cannot be read, so no order starts that counts toward a limit; stendar doctor names the record',
  details: {
    table: first.table,
    row: first.row,
    ...(first.actionId === undefined ? {} : { actionId: first.actionId }),
  },
});

export const isLimitsUnreadableBlocker = (blocker: ActionRow['blocker']): boolean =>
  LimitsUnreadableBlockerSchema.safeParse(blocker).success;

export const closedLimitsFor = (
  context: TransactionContext,
  { access, action }: { readonly access: FinancialCoordinationAccess; readonly action: ActionRow },
): ClosedLimits | null => {
  const seen = LimitsUnreadableBlockerSchema.safeParse(action.blocker);
  return seen.success
    ? readClosedLimits(context, { access, lastSeen: seen.data.details })
    : readClosedLimits(context, { access });
};

export const countsTowardLimits = (input: {
  readonly document: EvaluatedPolicy['document'];
  readonly plan: StoredPlan;
  readonly controls: readonly CapabilityControlRequest[];
}): boolean =>
  input.controls.length > 0 ||
  policyBudgetCapacityRequests({
    document: input.document,
    facts: input.plan.effectFacts,
  }).length > 0;

export const limitBlocker = (
  context: TransactionContext,
  input: {
    readonly access: FinancialCoordinationAccess;
    readonly actionId: string;
    readonly controls: readonly CapabilityControlRequest[];
    readonly now: number;
  },
): ActionBlocker | null => {
  for (const control of input.controls) {
    const room = roomFor(context, { ...input, request: control.request });
    if (room.kind === 'limits_closed') return limitsUnreadableBlocker(room);
    if (room.kind === 'insufficient') return exhaustedLimitBlocker(control);
  }
  return null;
};
