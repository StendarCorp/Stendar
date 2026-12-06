import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  createProtectedSecretCustodyResource,
  type ProtectedSecretValueStore,
} from '@stendar/control/resources/protected-secret-custody';
import { prepareEvidenceSigningLineage } from '../../src/composition/evidence-signing-lineage.js';

const slowStore = (): ProtectedSecretValueStore & {
  readonly writes: () => number;
  readonly stored: () => string;
} => {
  const values = new Map<string, string>();
  let writes = 0;
  return {
    writes: () => writes,
    stored: () => [...values.values()].join('\n'),
    get: (secretRef) =>
      Effect.promise(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
        return values.get(secretRef) ?? null;
      }),
    set: (secretRef, value) =>
      Effect.promise(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 10);
        });
        writes += 1;
        values.set(secretRef, value);
      }),
    remove: (secretRef) => Effect.sync(() => values.delete(secretRef)),
  };
};

describe('evidence-signing lineage preparation', () => {
  it('generates one evidence-signing key when preparations race on the shared custody', async () => {
    const store = slowStore();
    const custody = createProtectedSecretCustodyResource(store);
    const now = () => new Date('2026-09-28T12:00:00.000Z');

    const prepared = await Effect.runPromise(
      Effect.all(
        [1, 2, 3].map(() => prepareEvidenceSigningLineage({ custody, now })),
        { concurrency: 'unbounded' },
      ),
    );

    expect(new Set(prepared.map((lineage) => lineage.keyId)).size).toBe(1);
    expect(new Set(prepared.map((lineage) => lineage.publicKeyPem)).size).toBe(1);
    expect(store.writes()).toBe(1);
    expect(prepared[0]).toMatchObject({
      purpose: 'evidence-signing',
      generation: 1,
      createdAt: '2026-09-28T12:00:00.000Z',
    });
  });

  it('returns the existing evidence-signing key on a later preparation', async () => {
    const store = slowStore();
    const custody = createProtectedSecretCustodyResource(store);
    const now = () => new Date('2026-09-28T12:00:00.000Z');
    const first = await Effect.runPromise(prepareEvidenceSigningLineage({ custody, now }));

    const second = await Effect.runPromise(prepareEvidenceSigningLineage({ custody, now }));

    expect(second.keyId).toBe(first.keyId);
    expect(store.writes()).toBe(1);
  });

  it('keeps the private key in custody and gives the lineage only the public key', async () => {
    const store = slowStore();
    const custody = createProtectedSecretCustodyResource(store);

    const lineage = await Effect.runPromise(
      prepareEvidenceSigningLineage({ custody, now: () => new Date('2026-09-28T12:00:00.000Z') }),
    );

    expect(lineage.publicKeyPem).toContain('PUBLIC KEY');
    expect(JSON.stringify(lineage)).not.toContain('PRIVATE KEY');
    expect(store.stored()).toContain('PRIVATE KEY');
  });
});
