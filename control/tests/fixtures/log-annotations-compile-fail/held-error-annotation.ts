import { Effect } from 'effect';
import { holdingFailures } from '@stendar/control/resources';

declare const carried: { readonly connectionId: string; readonly error: string };

export const held = holdingFailures(Effect.void, {
  whenHeld: undefined,
  message: 'the action stayed held',
  annotations: carried,
});
