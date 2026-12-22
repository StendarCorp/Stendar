import { Effect } from 'effect';
import type { EvidenceSigningLineageRecord } from '@stendar/control/audit';
import { readTrustedTime, recordedInstant } from '@stendar/control/lifecycle';
import type {
  ProtectedSecretCustodyResource,
  ResourceUnavailable,
  ProtectedSecretMissing,
  ProtectedSecretProvenanceMissing,
  TrustedClockResource,
} from '@stendar/control/resources';

export const prepareEvidenceSigningLineage = (input: {
  readonly custody: ProtectedSecretCustodyResource;
  readonly clock: TrustedClockResource;
}): Effect.Effect<
  EvidenceSigningLineageRecord,
  ResourceUnavailable | ProtectedSecretMissing | ProtectedSecretProvenanceMissing
> =>
  input.custody.generate({ purpose: 'evidence-signing', rotation: 'forbid' }).pipe(
    Effect.catchTag('ProtectedSecretAlreadyExists', () =>
      input.custody.exportPublicMaterial('evidence-signing'),
    ),
    Effect.zip(readTrustedTime(input.clock)),
    Effect.map(([material, time]) => ({
      keyId: material.fingerprint,
      purpose: 'evidence-signing' as const,
      generation: 1 as const,
      createdAt: recordedInstant(time),
      publicKeyPem: material.publicKeyPem,
    })),
  );
