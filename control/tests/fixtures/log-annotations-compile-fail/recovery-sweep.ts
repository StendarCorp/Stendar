import { Effect } from 'effect';
import { leaveSecretEffectForRecovery } from '@stendar/control/resources';

export const left = leaveSecretEffectForRecovery(Effect.void, {
  message: 'sweep failed',
  annotations: { sweep: 'secret_effects' },
});
