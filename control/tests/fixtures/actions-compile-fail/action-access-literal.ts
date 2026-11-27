import type { ActionScopedAccess } from '@stendar/control/actions';

declare const scoped: ActionScopedAccess;

export const literal: ActionScopedAccess = {
  actionId: scoped.actionId,
  bindingId: scoped.bindingId,
  correlationId: scoped.correlationId,
};
