import { Effect } from 'effect';
import { leaveSecretEffectForRecovery } from '@stendar/control/resources';

declare const carried: { readonly secretEffectId: string; readonly error: string };

export const left = leaveSecretEffectForRecovery(Effect.void, {
  message: 'the sweep left the secret effect',
  annotations: carried,
});
