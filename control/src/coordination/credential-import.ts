import { Effect } from 'effect';
import {
  leaveSecretEffectForRecovery,
  storageTransactionError,
  type HeldLogAnnotations,
  type ResourceUnavailable,
  type StorageTransactionError,
} from '../resources/index.js';

export const credentialImportCleanup = (
  removal: Effect.Effect<void, ResourceUnavailable | StorageTransactionError>,
  failure: { readonly message: string; readonly annotations: HeldLogAnnotations },
) => ({
  bestEffort: leaveSecretEffectForRecovery(removal, failure),
  afterFailedWrite: removal.pipe(
    Effect.tapError((error) => leaveSecretEffectForRecovery(Effect.fail(error), failure)),
    Effect.mapError(storageTransactionError),
  ),
});
