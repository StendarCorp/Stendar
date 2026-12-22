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

export interface TlsLocalIpcTestListener extends AsyncDisposable {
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

const fetchOver = (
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

export const fetchOverLocalIpc = (
  socketPath: string,
  path: string,
  init?: LocalIpcRequestInit,
): Promise<Response> => fetchOver(() => connectToLocalIpc(socketPath), path, init);

export const startTlsLocalIpcTestListener = async (
  options: ClientProtocolListenerOptions & { readonly peerUidReader?: PeerUidReader },
): Promise<TlsLocalIpcTestListener> => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-ipc-listener-'));
  try {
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
    const clients: TLSSocket[] = [];
    const connectClient = (): TLSSocket => {
      const client = connectToLocalIpc(socketPath);
      clients.push(client);
      return client;
    };
    const closeAndRemove = async (): Promise<void> => {
      try {
        await listener.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    };
    let firstClose: Promise<void> | undefined;
    const close = (): Promise<void> => {
      const closing = closeAndRemove();
      firstClose ??= closing;
      return closing;
    };
    return {
      socketPath,
      transport: (credential) =>
        createPinnedLocalIpcClientProtocolTransport({
          socketPath,
          trustRecordReader,
          ...(credential === undefined ? {} : { credential }),
        }),
      fetch: (path, init) => fetchOver(connectClient, path, init),
      connect: connectClient,
      close,
      [Symbol.asyncDispose]: async () => {
        for (const client of clients) client.destroy();
        await (firstClose ?? close());
      },
    };
  } catch (cause) {
    await rm(root, { recursive: true, force: true });
    throw cause;
  }
};
