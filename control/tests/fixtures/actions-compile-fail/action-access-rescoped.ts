import type { ActionScopedAccess } from '@stendar/control/actions';

declare const scoped: ActionScopedAccess;

export const rescoped: ActionScopedAccess = { ...scoped, correlationId: 'another-attempt' };
