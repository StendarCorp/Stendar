import { generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import type {
  InstallationTrustRecord,
  InstallationTrustPublisherResource,
  ProtectedPublicMaterial,
  ProtectedSecretCustodyResource,
} from '@stendar/control/resources';
import {
  TrustRepairRequired,
  reconcileInstallationIdentity,
  type InstallationIdentityGenerationStore,
} from '../../src/composition/installation-identity.js';
import {
  installationId,
  installationIdentityStagingId,
  type InstallationIdentityGeneration,
  type InstallationIdentityStagingRecord,
} from '@stendar/control/lifecycle';
import { createProtectedSecretCustodyResource } from '@stendar/control/resources/protected-secret-custody';
import type { ProtectedSecretValueStore } from '@stendar/control/resources/protected-secret-custody';
import { encodeInstallationCertificate } from '../../src/adapters/installation-certificate.js';
import { matching } from '../../../../tests/matchers.js';

const createCustody = (): {
  readonly resource: ProtectedSecretCustodyResource;
  readonly values: Map<string, string>;
} => {
  const values = new Map<string, string>();
  const store: ProtectedSecretValueStore = {
    get: (key) => Effect.succeed(values.get(key) ?? null),
    set: (key, value) =>
      Effect.sync(() => {
        values.set(key, value);
      }),
    remove: (key) => Effect.sync(() => values.delete(key)),
  };
  return {
    resource: createProtectedSecretCustodyResource(store),
    values,
  };
};

const createGenerationStore = (): InstallationIdentityGenerationStore & {
  readonly generations: InstallationIdentityGeneration[];
  staging: InstallationIdentityStagingRecord | null;
} => {
  const generations: InstallationIdentityGeneration[] = [];
  const state: { staging: InstallationIdentityStagingRecord | null } = { staging: null };
  return {
    generations,
    get staging() {
      return state.staging;
    },
    set staging(staging) {
      state.staging = staging;
    },
    readAll: () => Effect.succeed(generations),
    insertStaged: (generation) =>
      Effect.sync(() => {
        generations.push(generation);
        state.staging = null;
      }),
    markPublished: (generation) =>
      Effect.sync(() => {
        const index = generations.findIndex((candidate) => candidate.generation === generation);
        generations[index] = { ...generations[index]!, state: 'published' };
      }),
    readStaging: () => Effect.sync(() => state.staging),
    claimStaging: (mint) =>
      Effect.sync(() => {
        state.staging ??= mint();
        return state.staging;
      }),
  };
};

const createTrustPublisher = (): InstallationTrustPublisherResource & {
  current: InstallationTrustRecord | null;
  staged: InstallationTrustRecord | null;
} => ({
  current: null,
  staged: null,
  readPublished: function () {
    return Effect.succeed(this.current);
  },
  stage: function (record) {
    return Effect.sync(() => {
      this.staged = record;
    });
  },
  publish: function () {
    return Effect.sync(() => {
      this.current = this.staged;
      this.staged = null;
    });
  },
});

const serials = [
  Uint8Array.from([1, 2, 3, 4]),
  Uint8Array.from([5, 6, 7, 8]),
  Uint8Array.from([9, 10, 11, 12]),
];

const reconcileIdentity = (input: {
  readonly custody: ProtectedSecretCustodyResource;
  readonly generations: InstallationIdentityGenerationStore;
  readonly trust: InstallationTrustPublisherResource;
  readonly now?: Date;
  readonly installationId?: string;
}) => {
  let serialIndex = 0;
  let stagingIndex = 0;
  return Effect.runPromise(
    reconcileInstallationIdentity({
      mintInstallationId: () => input.installationId ?? 'installation-123',
      custody: input.custody,
      generations: input.generations,
      trust: input.trust,
      now: input.now ?? new Date('2026-09-21T12:00:00.000Z'),
      randomSerial: () => serials[serialIndex++]!,
      mintStagingId: () => `staging-${++stagingIndex}`,
    }),
  );
};

const reconcile = async (input: Parameters<typeof reconcileIdentity>[0]) =>
  (await reconcileIdentity(input)).trust;

describe('installation identity reconciliation', () => {
  it.each(['key', 'generation', 'trust-stage', 'trust-publish'] as const)(
    'reconciles a %s port failure to one published generation with the same key',
    async (failurePort) => {
      const custody = createCustody();
      const generations = createGenerationStore();
      const trust = createTrustPublisher();
      let failureInjected = false;
      const failingCustody: ProtectedSecretCustodyResource = {
        ...custody.resource,
        generate: (input) =>
          Effect.flatMap(custody.resource.generate(input), (material) =>
            failurePort === 'key' && !failureInjected
              ? Effect.sync(() => {
                  failureInjected = true;
                  throw new Error('interrupted after key');
                })
              : Effect.succeed(material),
          ),
      };
      const failingGenerations: InstallationIdentityGenerationStore = {
        ...generations,
        insertStaged: (generation) =>
          Effect.flatMap(generations.insertStaged(generation), () =>
            failurePort === 'generation' && !failureInjected
              ? Effect.sync(() => {
                  failureInjected = true;
                  throw new Error('interrupted after generation');
                })
              : Effect.void,
          ),
      };
      const failingTrust: InstallationTrustPublisherResource = {
        ...trust,
        stage: (record) =>
          Effect.flatMap(trust.stage(record), () =>
            failurePort === 'trust-stage' && !failureInjected
              ? Effect.sync(() => {
                  failureInjected = true;
                  throw new Error('interrupted after trust-stage');
                })
              : Effect.void,
          ),
        publish: () =>
          Effect.flatMap(trust.publish(), () =>
            failurePort === 'trust-publish' && !failureInjected
              ? Effect.sync(() => {
                  failureInjected = true;
                  throw new Error('interrupted after trust-publish');
                })
              : Effect.void,
          ),
      };

      await expect(
        reconcile({
          custody: failingCustody,
          generations: failingGenerations,
          trust: failingTrust,
        }),
      ).rejects.toThrow(`interrupted after ${failurePort}`);
      const fingerprint = (
        await Effect.runPromise(custody.resource.exportPublicMaterial('installation-identity'))
      ).fingerprint;

      const result = await reconcile({
        custody: custody.resource,
        generations,
        trust,
      });

      expect(result.generation).toBe(1);
      expect(result.publicKeyFingerprint).toBe(fingerprint);
      expect(generations.generations).toHaveLength(1);
      expect(generations.generations[0]?.state).toBe('published');
      expect(trust.current?.generation).toBe(1);
    },
  );

  it('renews at 29 days with the same public key and the next generation', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    const initial = await reconcile({
      custody: custody.resource,
      generations,
      trust,
      now: new Date('2026-09-21T12:00:00.000Z'),
    });
    const certificate = new X509Certificate(initial.certificatePem);
    const renewalTime = new Date(
      new Date(certificate.validTo).getTime() - 29 * 24 * 60 * 60 * 1000,
    );

    const renewed = await reconcile({
      custody: custody.resource,
      generations,
      trust,
      now: renewalTime,
    });

    expect(renewed.generation).toBe(2);
    expect(renewed.publicKeyFingerprint).toBe(initial.publicKeyFingerprint);
    expect(generations.generations).toHaveLength(2);
  });

  it('reconciles renewal interrupted after staging the next generation while the previous trust remains published', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    const initial = await reconcile({
      custody: custody.resource,
      generations,
      trust,
      now: new Date('2026-09-21T12:00:00.000Z'),
    });
    const certificate = new X509Certificate(initial.certificatePem);
    const renewalTime = new Date(
      new Date(certificate.validTo).getTime() - 29 * 24 * 60 * 60 * 1000,
    );

    await expect(
      Effect.runPromise(
        reconcileInstallationIdentity({
          mintInstallationId: () => 'installation-123',
          custody: custody.resource,
          generations: {
            ...generations,
            insertStaged: (generation) =>
              Effect.flatMap(generations.insertStaged(generation), () =>
                Effect.fail(new Error('interrupted after generation')),
              ),
          },
          trust,
          now: renewalTime,
          randomSerial: () => Uint8Array.from([5, 6, 7, 8]),
          mintStagingId: () => 'staging-renewal',
        }),
      ),
    ).rejects.toThrow('interrupted after generation');
    expect(trust.current).toEqual(initial);

    const reconciled = await reconcile({
      custody: custody.resource,
      generations,
      trust,
      now: renewalTime,
    });

    expect(reconciled.generation).toBe(2);
    expect(generations.generations[1]?.state).toBe('published');
    expect(trust.current).toEqual(reconciled);
  });

  it('keeps a published certificate whose installation id contains DN separators', async () => {
    const installationId = 'acme,inc+cn=x';
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    const published = await reconcile({
      custody: custody.resource,
      generations,
      trust,
      installationId,
    });
    const originalKey = await Effect.runPromise(
      custody.resource.exportPublicMaterial('installation-identity'),
    );

    const unchanged = await reconcile({
      custody: custody.resource,
      generations,
      trust,
      installationId,
    });

    expect(unchanged).toEqual(published);
    expect(generations.generations).toHaveLength(1);
    await expect(
      Effect.runPromise(custody.resource.exportPublicMaterial('installation-identity')),
    ).resolves.toEqual(originalKey);
  });

  it('leaves a certificate with 31 days remaining untouched', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    const initial = await reconcile({
      custody: custody.resource,
      generations,
      trust,
      now: new Date('2026-09-21T12:00:00.000Z'),
    });
    const certificate = new X509Certificate(initial.certificatePem);
    const observationTime = new Date(
      new Date(certificate.validTo).getTime() - 31 * 24 * 60 * 60 * 1000,
    );

    const unchanged = await reconcile({
      custody: custody.resource,
      generations,
      trust,
      now: observationTime,
    });

    expect(unchanged).toEqual(initial);
    expect(generations.generations).toHaveLength(1);
  });

  it('blocks a published certificate whose validity has not started at the observation time', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    await reconcile({
      custody: custody.resource,
      generations,
      trust,
      now: new Date('2026-09-21T12:00:00.000Z'),
    });

    await expect(
      reconcile({
        custody: custody.resource,
        generations,
        trust,
        now: new Date('2026-09-21T11:59:59.000Z'),
      }),
    ).rejects.toMatchObject({
      _tag: 'TrustRepairRequired',
      reason: 'certificate-profile-conflict',
    });
  });

  it('blocks stripped installation-identity staging as custody-without-generation without minting a replacement key', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    await Effect.runPromise(
      custody.resource.generate({
        purpose: 'installation-identity',
        rotation: 'forbid',
        installationStaging: {
          installationId: 'installation-123',
          stagingId: 'staging-1',
        },
      }),
    );
    const originalStored =
      custody.values.get('protected-secret-custody:installation-identity') ?? '';
    const stored = JSON.parse(originalStored) as Record<string, unknown>;
    delete stored.installationStaging;
    custody.values.set('protected-secret-custody:installation-identity', JSON.stringify(stored));
    let mintCount = 0;
    const guardedCustody: ProtectedSecretCustodyResource = {
      ...custody.resource,
      generate: (input) => {
        mintCount += 1;
        return custody.resource.generate(input);
      },
    };

    await expect(
      reconcile({
        custody: guardedCustody,
        generations,
        trust,
      }),
    ).rejects.toMatchObject({
      _tag: 'TrustRepairRequired',
      reason: 'custody-without-generation',
    });
    expect(mintCount).toBe(0);
    expect(generations.generations).toHaveLength(0);
    expect(trust.current).toBeNull();
    expect(custody.values.get('protected-secret-custody:installation-identity')).toBe(
      JSON.stringify(stored),
    );
  });

  it('blocks a published generation whose custody is missing as generation-without-custody without minting a replacement key', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    await reconcile({
      custody: custody.resource,
      generations,
      trust,
    });
    custody.values.delete('protected-secret-custody:installation-identity');
    let mintCount = 0;
    const guardedCustody: ProtectedSecretCustodyResource = {
      ...custody.resource,
      generate: (input) => {
        mintCount += 1;
        return custody.resource.generate(input);
      },
    };

    await expect(
      reconcile({
        custody: guardedCustody,
        generations,
        trust,
      }),
    ).rejects.toMatchObject({
      _tag: 'TrustRepairRequired',
      reason: 'generation-without-custody',
    });
    expect(mintCount).toBe(0);
    expect(generations.generations).toHaveLength(1);
    expect(generations.generations[0]?.state).toBe('published');
    await expect(
      Effect.runPromise(custody.resource.exportPublicMaterial('installation-identity')),
    ).rejects.toMatchObject({ _tag: 'ProtectedSecretMissing' });
  });

  it('blocks an unexplained custody key without a generation record', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    const key = await Effect.runPromise(
      custody.resource.generate({
        purpose: 'installation-identity',
        rotation: 'forbid',
        installationStaging: {
          installationId: 'different-installation',
          stagingId: 'unknown-staging',
        },
      }),
    );

    await expect(
      reconcile({
        custody: custody.resource,
        generations,
        trust,
      }),
    ).rejects.toBeInstanceOf(TrustRepairRequired);
    expect(generations.generations).toHaveLength(0);
    expect(trust.current).toBeNull();
    await expect(
      Effect.runPromise(custody.resource.exportPublicMaterial('installation-identity')),
    ).resolves.toEqual(key);
  });

  it('reconciles an interruption after key generation to the staging installation ID when the next start mints another ID', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    const interruptedCustody: ProtectedSecretCustodyResource = {
      ...custody.resource,
      generate: (input) =>
        Effect.flatMap(custody.resource.generate(input), () =>
          Effect.sync(() => {
            throw new Error('interrupted after key');
          }),
        ),
    };

    await expect(
      reconcileIdentity({
        custody: interruptedCustody,
        generations,
        trust,
        installationId: 'installation-first',
      }),
    ).rejects.toThrow('interrupted after key');
    const key = await Effect.runPromise(
      custody.resource.exportPublicMaterial('installation-identity'),
    );
    if (key.purpose !== 'installation-identity') throw new Error('expected an installation key');

    const result = await reconcileIdentity({
      custody: custody.resource,
      generations,
      trust,
      installationId: 'installation-second',
    });

    expect(result.installationId).toBe('installation-first');
    expect(result.trust.publicKeyFingerprint).toBe(key.fingerprint);
    expect(generations.generations).toEqual([
      matching.objectContaining({
        generation: 1,
        installationId: 'installation-first',
        stagingId: key.installationStaging.stagingId,
        state: 'published',
      }),
    ]);
    expect(trust.current).toEqual(result.trust);
  });

  it.each([
    { installationId: 'installation-other', stagingId: 'staging-1' },
    { installationId: 'installation-123', stagingId: 'staging-other' },
  ])(
    'blocks a custody key staged as $installationId/$stagingId against staging row installation-123/staging-1 as custody-without-generation',
    async (installationStaging) => {
      const custody = createCustody();
      const generations = createGenerationStore();
      const trust = createTrustPublisher();
      const staging = {
        installationId: installationId('installation-123'),
        stagingId: installationIdentityStagingId('staging-1'),
      };
      generations.staging = staging;
      await Effect.runPromise(
        custody.resource.generate({
          purpose: 'installation-identity',
          rotation: 'forbid',
          installationStaging,
        }),
      );

      await expect(
        reconcile({ custody: custody.resource, generations, trust }),
      ).rejects.toMatchObject({
        _tag: 'TrustRepairRequired',
        reason: 'custody-without-generation',
      });
      expect(generations.generations).toHaveLength(0);
      expect(generations.staging).toEqual(staging);
      expect(trust.current).toBeNull();
    },
  );

  it('blocks a published trust record when no custody key or generation exists', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    trust.current = {
      certificatePem: 'orphan-certificate',
      generation: 1,
      publicKeyFingerprint: '00'.repeat(32),
    };

    await expect(
      reconcile({
        custody: custody.resource,
        generations,
        trust,
      }),
    ).rejects.toMatchObject({
      _tag: 'TrustRepairRequired',
      reason: 'trust-record-conflict',
    });
    await expect(
      Effect.runPromise(custody.resource.exportPublicMaterial('installation-identity')),
    ).rejects.toMatchObject({ _tag: 'ProtectedSecretMissing' });
  });

  it('blocks a published trust record that names a different key without generating another key', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    const initial = await reconcile({
      custody: custody.resource,
      generations,
      trust,
    });
    const originalKey: ProtectedPublicMaterial = await Effect.runPromise(
      custody.resource.exportPublicMaterial('installation-identity'),
    );
    trust.current = {
      ...initial,
      publicKeyFingerprint: '00'.repeat(32),
    };

    await expect(
      reconcile({
        custody: custody.resource,
        generations,
        trust,
      }),
    ).rejects.toBeInstanceOf(TrustRepairRequired);
    await expect(
      Effect.runPromise(custody.resource.exportPublicMaterial('installation-identity')),
    ).resolves.toEqual(originalKey);
    expect(generations.generations).toHaveLength(1);
  });

  it('blocks history when an older staged generation exists before the current published generation', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    await reconcile({
      custody: custody.resource,
      generations,
      trust,
    });
    const published = generations.generations[0]!;
    generations.generations[0] = { ...published, state: 'staged' };
    generations.generations.push({
      ...published,
      generation: 2,
      stagingId: installationIdentityStagingId('staging-2'),
      state: 'published',
    });
    trust.current = {
      certificatePem: published.certificatePem,
      generation: 2,
      publicKeyFingerprint: published.publicKeyFingerprint,
    };

    await expect(
      reconcile({
        custody: custody.resource,
        generations,
        trust,
      }),
    ).rejects.toMatchObject({
      _tag: 'TrustRepairRequired',
      reason: 'generation-history-conflict',
    });
  });

  it('blocks a generation certificate signed by a key other than its embedded custody key', async () => {
    const custody = createCustody();
    const generations = createGenerationStore();
    const trust = createTrustPublisher();
    await reconcile({
      custody: custody.resource,
      generations,
      trust,
    });
    const custodyMaterial = await Effect.runPromise(
      custody.resource.exportPublicMaterial('installation-identity'),
    );
    if (custodyMaterial.purpose !== 'installation-identity') {
      throw new Error('expected installation identity material');
    }
    const rogue = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const invalidDer = await encodeInstallationCertificate({
      installationId: 'installation-123',
      publicKeyPem: custodyMaterial.publicKeyPem,
      notBefore: new Date(generations.generations[0]!.notBefore),
      serial: Uint8Array.from([9, 10, 11, 12]),
      sign: async (payload) => new Uint8Array(sign('sha256', payload, rogue.privateKey)),
    });
    const invalidPem = `-----BEGIN CERTIFICATE-----\n${Buffer.from(invalidDer)
      .toString('base64')
      .match(/.{1,64}/gu)!
      .join('\n')}\n-----END CERTIFICATE-----\n`;
    generations.generations[0] = {
      ...generations.generations[0]!,
      certificatePem: invalidPem,
    };
    trust.current = {
      ...trust.current!,
      certificatePem: invalidPem,
    };

    await expect(
      reconcile({
        custody: custody.resource,
        generations,
        trust,
      }),
    ).rejects.toMatchObject({
      _tag: 'TrustRepairRequired',
      reason: 'certificate-profile-conflict',
    });
  });
});
