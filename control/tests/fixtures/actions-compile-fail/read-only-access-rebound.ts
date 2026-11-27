import type { ReadOnlyAccess } from '@stendar/control/actions';

declare const readOnly: ReadOnlyAccess;

export const rebound: ReadOnlyAccess = { ...readOnly, bindingId: 'another-binding' };
