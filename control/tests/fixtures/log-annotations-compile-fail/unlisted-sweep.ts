import { Effect } from 'effect';
import { leaveSecretEffectForRecovery } from '@stendar/control/resources';

const OWN_SWEEPS = ['secret_effects'] as const;

export const left = leaveSecretEffectForRecovery<(typeof OWN_SWEEPS)[number]>(Effect.void, {
  message: 'sweep failed',
  annotations: { sweep: 'enrollment_secrets' },
});
