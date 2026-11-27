import { createPublicKey, X509Certificate } from 'node:crypto';
import {
  type InstallationTrustPublisherResource,
  type InstallationTrustRecord,
  type InstallationIdentityPublicMaterial,
  type ProtectedSecretCustodyResource,
} from '@stendar/control/resources';
import {
  installationId,
  installationIdentityStagingId,
  type InstallationId,
  type InstallationIdentityGeneration,
  type InstallationIdentityStagingId,
  type InstallationIdentityStagingRecord,
} from '@stendar/control/lifecycle';
import { Data, Effect, Semaphore } from 'effect';
import {
  INSTALLATION_CERTIFICATE_DNS_NAME,
  INSTALLATION_CERTIFICATE_VALIDITY_MILLISECONDS,
  encodeInstallationCertificate,
  hasFixedInstallationCertificateExtensions,
} from '../adapters/installation-certificate.js';

export interface InstallationIdentityGenerationStore {
  readonly readAll: () => Effect.Effect<readonly InstallationIdentityGeneration[], unknown>;
  readonly insertStaged: (
    generation: InstallationIdentityGeneration,
  ) => Effect.Effect<void, unknown>;
  readonly markPublished: (generation: number) => Effect.Effect<void, unknown>;
  readonly readStaging: () => Effect.Effect<InstallationIdentityStagingRecord | null, unknown>;
  readonly claimStaging: (
    mint: () => InstallationIdentityStagingRecord,
  ) => Effect.Effect<InstallationIdentityStagingRecord, unknown>;
}

export interface InstallationIdentityReconciliation {
  readonly installationId: InstallationId;
  readonly trust: InstallationTrustRecord;
}

export class TrustRepairRequired extends Data.TaggedError('TrustRepairRequired')<{
  readonly reason:
    | 'custody-without-generation'
    | 'generation-without-custody'
    | 'generation-history-conflict'
    | 'key-generation-mismatch'
    | 'trust-record-conflict'
    | 'certificate-profile-conflict';
}> {}

const permits = new WeakMap<InstallationIdentityGenerationStore, Semaphore.Semaphore>();
const renewalWindowMilliseconds = 30 * 24 * 60 * 60 * 1000;

const permitFor = (store: InstallationIdentityGenerationStore): Semaphore.Semaphore => {
  const existing = permits.get(store);
  if (existing !== undefined) {
    return existing;
  }
  const permit = Semaphore.makeUnsafe(1);
  permits.set(store, permit);
  return permit;
};

const pemCertificate = (der: Uint8Array): string => {
  const base64 = Buffer.from(der).toString('base64');
  const lines = base64.match(/.{1,64}/gu) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
};

const trustRecord = (generation: InstallationIdentityGeneration): InstallationTrustRecord => ({
  certificatePem: generation.certificatePem,
  generation: generation.generation,
  publicKeyFingerprint: generation.publicKeyFingerprint,
});

const recordsAgree = (left: InstallationTrustRecord, right: InstallationTrustRecord): boolean =>
  left.generation === right.generation &&
  left.publicKeyFingerprint === right.publicKeyFingerprint &&
  left.certificatePem === right.certificatePem;

const subjectCommonName = (subject: string): string | null => {
  if (!subject.startsWith('CN=')) {
    return null;
  }
  const encoded = subject.slice(3);
  let decoded = '';
  for (let index = 0; index < encoded.length; index += 1) {
    const character = encoded[index]!;
    if (character !== '\\') {
      decoded += character;
      continue;
    }
    const next = encoded[index + 1];
    if (next === undefined) {
      return null;
    }
    decoded += next;
    index += 1;
  }
  return decoded;
};

const validateCertificate = (
  generation: InstallationIdentityGeneration,
  key: InstallationIdentityPublicMaterial,
  now: Date,
): void => {
  const certificate = new X509Certificate(generation.certificatePem);
  const notBeforeMilliseconds = certificate.validFromDate.getTime();
  const notAfterMilliseconds = certificate.validToDate.getTime();
  if (
    subjectCommonName(certificate.subject) !==
      `Stendar Installation ${generation.installationId}` ||
    certificate.issuer !== certificate.subject ||
    certificate.ca ||
    certificate.subjectAltName !== `DNS:${INSTALLATION_CERTIFICATE_DNS_NAME}` ||
    certificate.keyUsage?.length !== 1 ||
    certificate.keyUsage[0] !== '1.3.6.1.5.5.7.3.1' ||
    !hasFixedInstallationCertificateExtensions(certificate.raw) ||
    !certificate.publicKey.equals(createPublicKey(key.publicKeyPem)) ||
    !certificate.verify(certificate.publicKey) ||
    notAfterMilliseconds - notBeforeMilliseconds !==
      INSTALLATION_CERTIFICATE_VALIDITY_MILLISECONDS ||
    now.getTime() < notBeforeMilliseconds ||
    generation.publicKeyFingerprint !== key.fingerprint ||
    new Date(certificate.validFrom).toISOString() !== generation.notBefore ||
    new Date(certificate.validTo).toISOString() !== generation.notAfter
  ) {
    throw new TrustRepairRequired({ reason: 'certificate-profile-conflict' });
  }
};

const readCustody = (
  custody: ProtectedSecretCustodyResource,
): Effect.Effect<InstallationIdentityPublicMaterial | null, unknown> =>
  Effect.flatMap(
    Effect.catchTags(custody.exportPublicMaterial('installation-identity'), {
      ProtectedSecretProvenanceMissing: () =>
        Effect.fail(new TrustRepairRequired({ reason: 'custody-without-generation' })),
      ProtectedSecretMissing: () => Effect.succeed(null),
    }),
    (material) => {
      if (material === null) {
        return Effect.succeed(null);
      }
      if (material.purpose === 'installation-identity') {
        return Effect.succeed(material);
      }
      return Effect.fail(new TrustRepairRequired({ reason: 'key-generation-mismatch' }));
    },
  );

const createGeneration = (input: {
  readonly installationId: InstallationId;
  readonly stagingId: InstallationIdentityStagingId;
  readonly generation: number;
  readonly key: InstallationIdentityPublicMaterial;
  readonly custody: ProtectedSecretCustodyResource;
  readonly now: Date;
  readonly serial: Uint8Array;
}): Effect.Effect<InstallationIdentityGeneration, unknown> =>
  Effect.tryPromise({
    try: async () => {
      const certificateDer = await encodeInstallationCertificate({
        installationId: input.installationId,
        publicKeyPem: input.key.publicKeyPem,
        notBefore: input.now,
        serial: input.serial,
        sign: (payload) =>
          Effect.runPromise(
            input.custody.sign({
              purpose: 'installation-identity',
              payload,
            }),
          ),
      });
      const certificatePem = pemCertificate(certificateDer);
      const certificate = new X509Certificate(certificatePem);
      return {
        installationId: input.installationId,
        stagingId: input.stagingId,
        generation: input.generation,
        certificatePem,
        publicKeyFingerprint: input.key.fingerprint,
        notBefore: new Date(certificate.validFrom).toISOString(),
        notAfter: new Date(certificate.validTo).toISOString(),
        state: 'staged',
      };
    },
    catch: (cause) => cause,
  });

const publishGeneration = (input: {
  readonly generation: InstallationIdentityGeneration;
  readonly generations: InstallationIdentityGenerationStore;
  readonly trust: InstallationTrustPublisherResource;
}): Effect.Effect<InstallationTrustRecord, unknown> =>
  Effect.gen(function* () {
    yield* input.generations.insertStaged(input.generation);
    const record = trustRecord(input.generation);
    yield* input.trust.stage(record);
    yield* input.trust.publish();
    yield* input.generations.markPublished(input.generation.generation);
    return record;
  });

interface ReconcileInput {
  readonly custody: ProtectedSecretCustodyResource;
  readonly generations: InstallationIdentityGenerationStore;
  readonly trust: InstallationTrustPublisherResource;
  readonly now: Date;
  readonly randomSerial: () => Uint8Array;
  readonly mintInstallationId: () => InstallationId;
  readonly mintStagingId: () => InstallationIdentityStagingId;
}

interface StartupObservation {
  readonly custodyBefore: InstallationIdentityPublicMaterial | null;
  readonly publishedBefore: InstallationTrustRecord | null;
}

const reconcileFirstGeneration = (
  input: ReconcileInput & StartupObservation,
): Effect.Effect<InstallationIdentityReconciliation, unknown> =>
  Effect.gen(function* () {
    if (input.publishedBefore !== null) {
      return yield* Effect.fail(new TrustRepairRequired({ reason: 'trust-record-conflict' }));
    }
    let key = input.custodyBefore;
    let staging: InstallationIdentityStagingRecord | null;
    if (key === null) {
      staging = yield* input.generations.claimStaging(() => ({
        installationId: input.mintInstallationId(),
        stagingId: input.mintStagingId(),
      }));
      const generated = yield* input.custody.generate({
        purpose: 'installation-identity',
        rotation: 'forbid',
        installationStaging: staging,
      });
      if (generated.purpose !== 'installation-identity') {
        return yield* Effect.fail(new TrustRepairRequired({ reason: 'key-generation-mismatch' }));
      }
      key = generated;
    } else {
      staging = yield* input.generations.readStaging();
    }
    if (
      staging === null ||
      key.installationStaging?.installationId !== staging.installationId ||
      key.installationStaging.stagingId !== staging.stagingId
    ) {
      return yield* Effect.fail(new TrustRepairRequired({ reason: 'custody-without-generation' }));
    }
    const generation = yield* createGeneration({
      installationId: staging.installationId,
      stagingId: staging.stagingId,
      generation: 1,
      key,
      custody: input.custody,
      now: input.now,
      serial: input.randomSerial(),
    });
    const trust = yield* publishGeneration({
      generation,
      generations: input.generations,
      trust: input.trust,
    });
    return { installationId: staging.installationId, trust };
  });

const reconcileHistory = (
  input: ReconcileInput &
    StartupObservation & {
      readonly installationId: InstallationId;
      readonly history: readonly InstallationIdentityGeneration[];
    },
): Effect.Effect<InstallationTrustRecord, unknown> =>
  Effect.gen(function* () {
    const { history, custodyBefore, publishedBefore } = input;
    if (
      history.some(
        (generation, index) =>
          generation.generation !== index + 1 || generation.installationId !== input.installationId,
      ) ||
      history.filter((generation) => generation.state === 'staged').length > 1 ||
      history.some(
        (generation, index) => generation.state === 'staged' && index !== history.length - 1,
      )
    ) {
      return yield* Effect.fail(new TrustRepairRequired({ reason: 'generation-history-conflict' }));
    }
    if (custodyBefore === null) {
      return yield* Effect.fail(new TrustRepairRequired({ reason: 'generation-without-custody' }));
    }
    const current = history.at(-1)!;
    if (
      custodyBefore.installationStaging?.installationId !== input.installationId ||
      custodyBefore.installationStaging.stagingId !== history[0]!.stagingId ||
      current.publicKeyFingerprint !== custodyBefore.fingerprint
    ) {
      return yield* Effect.fail(new TrustRepairRequired({ reason: 'key-generation-mismatch' }));
    }
    yield* Effect.try({
      try: () => validateCertificate(current, custodyBefore, input.now),
      catch: (cause) =>
        cause instanceof TrustRepairRequired
          ? cause
          : new TrustRepairRequired({ reason: 'certificate-profile-conflict' }),
    });
    const published = publishedBefore;
    if (current.state === 'staged') {
      const record = trustRecord(current);
      const previous = history.at(-2);
      const publishedIsPrevious =
        published !== null &&
        previous !== undefined &&
        previous.state === 'published' &&
        recordsAgree(published, trustRecord(previous));
      if (published !== null && !publishedIsPrevious && !recordsAgree(published, record)) {
        return yield* Effect.fail(new TrustRepairRequired({ reason: 'trust-record-conflict' }));
      }
      if (published === null || publishedIsPrevious) {
        yield* input.trust.stage(record);
        yield* input.trust.publish();
      }
      yield* input.generations.markPublished(current.generation);
      return record;
    }
    const currentRecord = trustRecord(current);
    if (published === null || !recordsAgree(published, currentRecord)) {
      return yield* Effect.fail(new TrustRepairRequired({ reason: 'trust-record-conflict' }));
    }
    const remaining = new Date(current.notAfter).getTime() - input.now.getTime();
    if (remaining >= renewalWindowMilliseconds) {
      return currentRecord;
    }
    const generation = yield* createGeneration({
      installationId: input.installationId,
      stagingId: input.mintStagingId(),
      generation: current.generation + 1,
      key: custodyBefore,
      custody: input.custody,
      now: input.now,
      serial: input.randomSerial(),
    });
    return yield* publishGeneration({
      generation,
      generations: input.generations,
      trust: input.trust,
    });
  });

const reconcile = (
  input: ReconcileInput,
): Effect.Effect<InstallationIdentityReconciliation, unknown> =>
  Effect.gen(function* () {
    const history = [...(yield* input.generations.readAll())].sort(
      (left, right) => left.generation - right.generation,
    );
    const custodyBefore = yield* readCustody(input.custody);
    const publishedBefore = yield* input.trust.readPublished();
    const first = history[0];
    if (first === undefined) {
      return yield* reconcileFirstGeneration({ ...input, custodyBefore, publishedBefore });
    }
    const trust = yield* reconcileHistory({
      ...input,
      installationId: first.installationId,
      history,
      custodyBefore,
      publishedBefore,
    });
    return { installationId: first.installationId, trust };
  });

export const reconcileInstallationIdentity = (input: {
  readonly mintInstallationId: () => string;
  readonly custody: ProtectedSecretCustodyResource;
  readonly generations: InstallationIdentityGenerationStore;
  readonly trust: InstallationTrustPublisherResource;
  readonly now: Date;
  readonly randomSerial: () => Uint8Array;
  readonly mintStagingId: () => string;
}): Effect.Effect<InstallationIdentityReconciliation, unknown> =>
  permitFor(input.generations).withPermit(
    reconcile({
      ...input,
      mintInstallationId: () => installationId(input.mintInstallationId()),
      mintStagingId: () => installationIdentityStagingId(input.mintStagingId()),
    }),
  );
