import { createHash, generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  connect as connectTls,
  createSecureContext,
  type ConnectionOptions,
  type TLSSocket,
} from 'node:tls';
import { Effect } from 'effect';
import {
  CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL,
  createPinnedLocalIpcClientProtocolTransport,
  type ClientProtocolCredential,
  type ClientProtocolTransport,
} from '@stendar/client-protocol';
import {
  createTlsLocalIpcClientProtocolListener,
  type ClientProtocolListenerOptions,
} from '../../../src/adapters/client-protocol-listener.js';
import { encodeInstallationCertificate } from '../../../src/adapters/installation-certificate.js';
import type { PeerUidReader } from '../../../src/adapters/peer-uid.js';

export const localIpcHost = 'stendar.localhost';

export const pemCertificate = (der: Uint8Array): string =>
  `-----BEGIN CERTIFICATE-----\n${Buffer.from(der)
    .toString('base64')
    .match(/.{1,64}/gu)!
    .join('\n')}\n-----END CERTIFICATE-----\n`;

export const createTlsListenerIdentity = async () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const certificatePem = pemCertificate(
    await encodeInstallationCertificate({
      installationId: 'installation-listener-test',
      publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: new Date('2026-09-22T12:00:00.000Z'),
      serial: Uint8Array.from([1, 2, 3, 4]),
      sign: async (payload) => new Uint8Array(sign('sha256', payload, pair.privateKey)),
    }),
  );
  const privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    certificatePem,
    privateKeyPem,
    secureContext: createSecureContext({ cert: certificatePem, key: privateKeyPem }),
    fingerprint: createHash('sha256')
      .update(new X509Certificate(certificatePem).publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex'),
  };
};

export interface LocalIpcRequestInit {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}

export type PinnedTransportTarget = Parameters<
  typeof createPinnedLocalIpcClientProtocolTransport
>[0];

export interface TlsLocalIpcTestListener {
  readonly pinned: Pick<PinnedTransportTarget, 'socketPath' | 'trustRecordReader'>;
  readonly socketPath: string;
  readonly transport: (credential?: ClientProtocolCredential) => ClientProtocolTransport;
  readonly fetch: (path: string, init?: LocalIpcRequestInit) => Promise<Response>;
  readonly connect: () => TLSSocket;
  readonly close: () => Promise<void>;
}

export const connectToLocalIpc = (
  socketPath: string,
  options: Pick<ConnectionOptions, 'maxVersion' | 'ALPNProtocols'> = {},
): TLSSocket =>
  connectTls({
    socket: connect(socketPath),
    servername: localIpcHost,
    ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
    rejectUnauthorized: false,
    ...options,
  });

const flattenedHeaders = (headers: Readonly<Record<string, string | string[] | undefined>>) =>
  Object.entries(headers).flatMap(([name, value]): [string, string][] =>
    value === undefined
      ? []
      : Array.isArray(value)
        ? value.map((each): [string, string] => [name, each])
        : [[name, value]],
  );

export const fetchOver = (
  connectClient: () => TLSSocket,
  path: string,
  init: LocalIpcRequestInit = {},
): Promise<Response> =>
  new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        createConnection: connectClient,
        path,
        method: init.method ?? 'GET',
        headers: { host: localIpcHost, ...init.headers },
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.once('error', reject);
        response.once('end', () => {
          const body = Buffer.concat(chunks);
          resolve(
            new Response(body.byteLength === 0 ? null : body, {
              status: response.statusCode ?? 0,
              headers: flattenedHeaders(response.headers),
            }),
          );
        });
      },
    );
    request.once('error', reject);
    request.end(init.body);
  });

type TlsLocalIpcTestListenerOptions = ClientProtocolListenerOptions & {
  readonly peerUidReader?: PeerUidReader;
};

export const startTlsLocalIpcTestListenerIn = async (
  root: string,
  options: TlsLocalIpcTestListenerOptions,
): Promise<TlsLocalIpcTestListener> => {
  const identity = await createTlsListenerIdentity();
  const socketPath = join(root, 'ipc', 'runtime.sock');
  const listener = await createTlsLocalIpcClientProtocolListener({
    ...options,
    socketPath,
    secureContext: identity.secureContext,
  });
  const trustRecordReader = {
    read: () =>
      Effect.succeed({
        certificatePem: identity.certificatePem,
        generation: 1,
        publicKeyFingerprint: identity.fingerprint,
      }),
  };
  const pinned = { socketPath, trustRecordReader };
  return {
    socketPath,
    pinned,
    transport: (credential) =>
      createPinnedLocalIpcClientProtocolTransport({
        ...pinned,
        ...(credential === undefined ? {} : { credential }),
      }),
    fetch: (path, init) => fetchOver(() => connectToLocalIpc(socketPath), path, init),
    connect: () => connectToLocalIpc(socketPath),
    close: listener.close,
  };
};

export const startTlsLocalIpcTestListener = async (
  options: TlsLocalIpcTestListenerOptions,
): Promise<TlsLocalIpcTestListener> => {
  await using opened = new AsyncDisposableStack();
  const root = opened.adopt(await mkdtemp(join(tmpdir(), 'stendar-ipc-listener-')), (directory) =>
    rm(directory, { recursive: true, force: true }),
  );
  const listener = await startTlsLocalIpcTestListenerIn(root, options);
  opened.defer(listener.close);
  const running = opened.move();
  return { ...listener, close: () => running.disposeAsync() };
};
