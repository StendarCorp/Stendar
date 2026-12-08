import { Cause, Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';
import { ResourceUnavailable } from '../src/resources/index.js';
import {
  createProtectedSecretCustodyResource,
  type ProtectedSecretValueStore,
} from '../src/resources/protected-secret-custody.js';

const createStore = (): ProtectedSecretValueStore & {
  readonly values: Map<string, string>;
} => {
  const values = new Map<string, string>();
  return {
    values,
    get: (secretRef) => Effect.succeed(values.get(secretRef) ?? null),
    set: (secretRef, value) =>
      Effect.sync(() => {
        values.set(secretRef, value);
      }),
    remove: (secretRef) => Effect.sync(() => values.delete(secretRef)),
  };
};

const generationFor = (purpose: 'installation-identity' | 'evidence-signing') =>
  purpose === 'installation-identity'
    ? {
        purpose,
        rotation: 'forbid' as const,
        installationStaging: { installationId: 'installation-1', stagingId: 'staging-1' },
      }
    : { purpose, rotation: 'forbid' as const };

describe('protected secret custody resource', () => {
  it.each(['installation-identity', 'evidence-signing'] as const)(
    'generates, signs, and verifies for %s without exporting private material',
    async (purpose) => {
      const store = createStore();
      const resource = createProtectedSecretCustodyResource(store);
      const payload = new TextEncoder().encode(`payload:${purpose}`);

      const generated = await Effect.runPromise(resource.generate(generationFor(purpose)));
      const signature = await Effect.runPromise(resource.sign({ purpose, payload }));

      await expect(
        Effect.runPromise(resource.verify({ purpose, payload, signature })),
      ).resolves.toBe(true);
      expect(generated).not.toHaveProperty('privateKeyPem');
      await expect(Effect.runPromise(resource.exportPublicMaterial(purpose))).resolves.toEqual(
        generated,
      );
    },
  );

  it.each(['installation-identity', 'evidence-signing'] as const)(
    'returns false when verifying a different payload or signature for %s',
    async (purpose) => {
      const resource = createProtectedSecretCustodyResource(createStore());
      const payload = new TextEncoder().encode(`payload:${purpose}`);
      const otherPayload = new TextEncoder().encode(`other:${purpose}`);
      await Effect.runPromise(resource.generate(generationFor(purpose)));
      const signature = await Effect.runPromise(resource.sign({ purpose, payload }));
      const otherSignature = await Effect.runPromise(
        resource.sign({ purpose, payload: otherPayload }),
      );

      await expect(
        Effect.runPromise(resource.verify({ purpose, payload: otherPayload, signature })),
      ).resolves.toBe(false);
      await expect(
        Effect.runPromise(resource.verify({ purpose, payload, signature: otherSignature })),
      ).resolves.toBe(false);
    },
  );

  it.each(['installation-identity', 'evidence-signing'] as const)(
    'fails sign, verify, and public export when no key exists for %s',
    async (purpose) => {
      const resource = createProtectedSecretCustodyResource(createStore());
      const payload = new TextEncoder().encode(`payload:${purpose}`);
      const signature = new Uint8Array(64);

      await expect(Effect.runPromise(resource.sign({ purpose, payload }))).rejects.toMatchObject({
        _tag: 'ProtectedSecretMissing',
        purpose,
      });
      await expect(
        Effect.runPromise(resource.verify({ purpose, payload, signature })),
      ).rejects.toMatchObject({
        _tag: 'ProtectedSecretMissing',
        purpose,
      });
      await expect(Effect.runPromise(resource.exportPublicMaterial(purpose))).rejects.toMatchObject(
        {
          _tag: 'ProtectedSecretMissing',
          purpose,
        },
      );
    },
  );

  it('lists only purposes that have generated keys', async () => {
    const resource = createProtectedSecretCustodyResource(createStore());

    await expect(Effect.runPromise(resource.listPurposes())).resolves.toEqual([]);
    await Effect.runPromise(
      resource.generate({
        purpose: 'evidence-signing',
        rotation: 'forbid',
      }),
    );
    await expect(Effect.runPromise(resource.listPurposes())).resolves.toEqual(['evidence-signing']);
  });

  it('rejects a second generation unless rotation is explicitly requested', async () => {
    const resource = createProtectedSecretCustodyResource(createStore());
    await Effect.runPromise(
      resource.generate({
        purpose: 'evidence-signing',
        rotation: 'forbid',
      }),
    );

    await expect(
      Effect.runPromise(
        resource.generate({
          purpose: 'evidence-signing',
          rotation: 'forbid',
        }),
      ),
    ).rejects.toMatchObject({
      _tag: 'ProtectedSecretAlreadyExists',
      purpose: 'evidence-signing',
    });
    await expect(
      Effect.runPromise(
        resource.generate({
          purpose: 'evidence-signing',
          rotation: 'replace',
        }),
      ),
    ).resolves.toMatchObject({
      purpose: 'evidence-signing',
    });
  });

  it('allows only one concurrent first generation for a purpose', async () => {
    const resource = createProtectedSecretCustodyResource(createStore());
    const attempts = await Promise.allSettled([
      Effect.runPromise(
        resource.generate({
          purpose: 'installation-identity',
          rotation: 'forbid',
          installationStaging: {
            installationId: 'installation-1',
            stagingId: 'staging-1',
          },
        }),
      ),
      Effect.runPromise(
        resource.generate({
          purpose: 'installation-identity',
          rotation: 'forbid',
          installationStaging: {
            installationId: 'installation-1',
            stagingId: 'staging-2',
          },
        }),
      ),
    ]);

    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === 'rejected')).toHaveLength(1);
  });

  it('fails public export as typed provenance missing when installation-identity staging is stripped', async () => {
    const store = createStore();
    const resource = createProtectedSecretCustodyResource(store);
    await Effect.runPromise(
      resource.generate({
        purpose: 'installation-identity',
        rotation: 'forbid',
        installationStaging: {
          installationId: 'installation-1',
          stagingId: 'staging-1',
        },
      }),
    );
    const stored = JSON.parse(
      store.values.get('protected-secret-custody:installation-identity') ?? '',
    ) as Record<string, unknown>;
    delete stored.installationStaging;
    store.values.set('protected-secret-custody:installation-identity', JSON.stringify(stored));

    const exit = await Effect.runPromiseExit(
      resource.exportPublicMaterial('installation-identity'),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) {
      throw new Error('expected exportPublicMaterial to fail');
    }
    expect(Cause.hasDies(exit.cause)).toBe(false);
    expect(Cause.hasFails(exit.cause)).toBe(true);
    expect(Cause.squash(exit.cause)).toMatchObject({
      _tag: 'ProtectedSecretProvenanceMissing',
      purpose: 'installation-identity',
    });
  });

  it('reports malformed stored private material as resource unavailability', async () => {
    const store = createStore();
    store.values.set('protected-secret-custody:evidence-signing', '{}');
    const resource = createProtectedSecretCustodyResource(store);

    await expect(
      Effect.runPromise(
        resource.sign({
          purpose: 'evidence-signing',
          payload: new Uint8Array([1]),
        }),
      ),
    ).rejects.toMatchObject({
      _tag: 'ResourceUnavailable',
      resource: 'protected-secret-custody',
    });
  });

  it('preserves storage unavailability across custody operations', async () => {
    const unavailable = new ResourceUnavailable({
      resource: 'protected-secret-custody',
      cause: new Error('secret store offline'),
    });
    const store: ProtectedSecretValueStore = {
      get: () => Effect.fail(unavailable),
      set: () => Effect.fail(unavailable),
      remove: () => Effect.fail(unavailable),
    };
    const resource = createProtectedSecretCustodyResource(store);

    await expect(Effect.runPromise(resource.listPurposes())).rejects.toMatchObject({
      _tag: 'ResourceUnavailable',
    });
  });
});
