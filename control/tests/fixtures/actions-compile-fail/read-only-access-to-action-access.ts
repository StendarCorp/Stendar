import type { ActionScopedAccess, ReadOnlyAccess } from '@stendar/control/actions';

declare const readOnly: ReadOnlyAccess;
declare const scoped: ActionScopedAccess;

export const promoted: ActionScopedAccess = {
  ...readOnly,
  actionId: scoped.actionId,
  correlationId: scoped.correlationId,
};
