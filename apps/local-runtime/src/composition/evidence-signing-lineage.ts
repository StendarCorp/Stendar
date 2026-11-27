import { Effect } from 'effect';
import type { EvidenceSigningLineageRecord } from '@stendar/control/audit';
import type {
  ProtectedSecretCustodyResource,
  ResourceUnavailable,
  ProtectedSecretMissing,
  ProtectedSecretProvenanceMissing,
} from '@stendar/control/resources';

export const prepareEvidenceSigningLineage = (input: {
  readonly custody: ProtectedSecretCustodyResource;
  readonly now: () => Date;
}): Effect.Effect<
  EvidenceSigningLineageRecord,
  ResourceUnavailable | ProtectedSecretMissing | ProtectedSecretProvenanceMissing
> =>
  input.custody.generate({ purpose: 'evidence-signing', rotation: 'forbid' }).pipe(
    Effect.catchTag('ProtectedSecretAlreadyExists', () =>
      input.custody.exportPublicMaterial('evidence-signing'),
    ),
    Effect.map((material) => ({
      keyId: material.fingerprint,
      purpose: 'evidence-signing' as const,
      generation: 1 as const,
      createdAt: input.now().toISOString(),
      publicKeyPem: material.publicKeyPem,
    })),
  );
