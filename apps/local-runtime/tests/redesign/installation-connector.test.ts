import { createHash, generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { CeremonyMethodSchema } from '@stendar/client-protocol';
import { connectInstallation } from '@stendar/client-protocol/installation';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { afterEach, describe, expect, it } from 'vitest';
import { createTlsLocalIpcClientProtocolListener } from '../../src/adapters/client-protocol-listener.js';
import { encodeInstallationCertificate } from '../../src/adapters/installation-certificate.js';
import {
  createFixtureProtocolDispatcher,
  fixturePrincipal,
} from '../fixtures/redesign/client-protocol-fixture.js';

const protocolDispatcher = createFixtureProtocolDispatcher();
const principal = NonHumanCredentialPrincipalContextSchema.parse(fixturePrincipal);
const temporaryDirectories: string[] = [];

const pemCertificate = (der: Uint8Array): string => {
  const base64 = Buffer.from(der).toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/gu)!.join('\n')}\n-----END CERTIFICATE-----\n`;
};

const tlsIdentity = async () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const certificatePem = pemCertificate(
    await encodeInstallationCertificate({
      installationId: 'installation-connector-test',
      publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: new Date('2026-10-22T12:00:00.000Z'),
      serial: Uint8Array.from([7, 9, 2]),
      sign: async (payload) => new Uint8Array(sign('sha256', payload, pair.privateKey)),
    }),
  );
  return {
    certificatePem,
    secureContext: createSecureContext({
      cert: certificatePem,
      key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    }),
    fingerprint: createHash('sha256')
      .update(new X509Certificate(certificatePem).publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex'),
  };
};

const installedRuntime = async (input: {
  readonly recorded: Awaited<ReturnType<typeof tlsIdentity>>;
  readonly presented: Awaited<ReturnType<typeof tlsIdentity>>;
}) => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-installation-connector-'));
  temporaryDirectories.push(root);
  const configDirectory = join(root, 'config');
  const stateDirectory = join(root, 'state');
  await mkdir(configDirectory, { mode: 0o700 });
  await writeFile(
    join(configDirectory, 'installation-trust.json'),
    JSON.stringify({
      certificatePem: input.recorded.certificatePem,
      generation: 1,
      publicKeyFingerprint: input.recorded.fingerprint,
    }),
  );
  const authenticatedRequests = { count: 0 };
  const listener = await createTlsLocalIpcClientProtocolListener({
    authenticate: (credential) => {
      authenticatedRequests.count += 1;
      return credential.kind === 'non-human-credential' && credential.secret === 'fixture-token'
        ? principal
        : undefined;
    },
    protocolMajor: 1,
    catalogRevision: 'catalog_2026_10_22',
    requestBytes: 2048,
    responseBytes: 2048,
    maximumWaitMs: 1000,
    facilities: ['describe', 'invoke', 'query', 'recover', 'wait'],
    ceremonyMethods: CeremonyMethodSchema.options,
    ceremony: async (request) => ({
      kind: 'ceremony-result',
      method: request.method,
      payload: request.payload,
    }),
    describe: () => undefined,
    invocationExecutionShape: protocolDispatcher.invocationExecutionShape,
    invocationOutcome: protocolDispatcher.invocationOutcome,
    invoke: protocolDispatcher.invoke,
    query: protocolDispatcher.query,
    recover: protocolDispatcher.recover,
    wait: protocolDispatcher.wait,
    requestTimeoutMs: 6000,
    handlerDeadlineMs: 12000,
    maximumRequestsPerWindow: 100,
    rateLimitWindowMs: 1000,
    socketPath: join(stateDirectory, 'ipc', 'runtime.sock'),
    secureContext: input.presented.secureContext,
  });
  return {
    listener,
    authenticatedRequests,
    connection: connectInstallation({
      platform: 'linux',
      env: {
        HOME: join(root, 'home'),
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
      },
      credential: { kind: 'non-human-credential', secret: 'fixture-token' },
    }),
  };
};

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('installation connector over the TLS local IPC listener', () => {
  it('completes a capabilities call through the trust record and socket under the overridden directories', async () => {
    const identity = await tlsIdentity();
    const runtime = await installedRuntime({ recorded: identity, presented: identity });
    try {
      if (runtime.connection.kind !== 'connected') throw new Error('overrides were rejected');

      await expect(runtime.connection.client.capabilities()).resolves.toMatchObject({
        kind: 'capabilities',
        selectedMajor: 1,
        catalogRevision: 'catalog_2026_10_22',
      });
      expect(runtime.authenticatedRequests.count).toBe(1);
    } finally {
      await runtime.listener.close();
    }
  });

  it('fails with installation identity mismatch and sends no request when the presented certificate is not the recorded one', async () => {
    const runtime = await installedRuntime({
      recorded: await tlsIdentity(),
      presented: await tlsIdentity(),
    });
    try {
      if (runtime.connection.kind !== 'connected') throw new Error('overrides were rejected');

      await expect(runtime.connection.client.capabilities()).rejects.toMatchObject({
        code: 'INSTALLATION_IDENTITY_MISMATCH',
      });
      expect(runtime.authenticatedRequests.count).toBe(0);
    } finally {
      await runtime.listener.close();
    }
  });
});
