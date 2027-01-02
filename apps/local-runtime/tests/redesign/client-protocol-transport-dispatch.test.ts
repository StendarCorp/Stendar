import { createHash, generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer as createTlsServer, type TLSSocket } from 'node:tls';
import { OperationReferenceSchema } from '@stendar/control/contracts/domain-envelopes';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeInstallationCertificate } from '../../src/adapters/installation-certificate.js';
import {
  CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL,
  ClientProtocolError,
  ClientProtocolTransportNotSent,
  ClientProtocolTransportUncertain,
  classifyClientProtocolFailure,
  InvocationRequestSchema,
  OUTCOME_UNKNOWN_PROTOCOL_CODES,
  type ClientProtocolRequest,
} from '@stendar/client-protocol';
import { createPinnedLocalIpcClientProtocolTransport } from '@stendar/client-wire';
import { createInstallationTrustRecordReader } from '@stendar/client-protocol/installation';

const pemCertificate = (der: Uint8Array): string =>
  `-----BEGIN CERTIFICATE-----\n${Buffer.from(der)
    .toString('base64')
    .match(/.{1,64}/gu)!
    .join('\n')}\n-----END CERTIFICATE-----\n`;

const identity = async () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const certificatePem = pemCertificate(
    await encodeInstallationCertificate({
      installationId: 'installation-transport-dispatch-test',
      publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: new Date('2026-09-22T12:00:00.000Z'),
      serial: Uint8Array.from([5, 6, 7, 8]),
      sign: async (payload) => new Uint8Array(sign('sha256', payload, pair.privateKey)),
    }),
  );
  return {
    certificatePem,
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    fingerprint: createHash('sha256')
      .update(new X509Certificate(certificatePem).publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex'),
  };
};

const directories: string[] = [];
const servers: Server[] = [];
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

const listen = (server: Server, socketPath: string): Promise<void> => {
  servers.push(server);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
  });
  return new Promise((resolve) => {
    server.listen(socketPath, resolve);
  });
};

type Fault =
  | 'reset-at-accept'
  | 'reset-while-writing'
  | 'broken-record-after-request'
  | 'close-after-request';

const daemonBehind = async (fault: Fault) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'stendar-transport-dispatch-'));
  directories.push(directory);
  const tls = await identity();
  const trustRecordPath = path.join(directory, 'installation-trust.json');
  await writeFile(
    trustRecordPath,
    JSON.stringify({
      certificatePem: tls.certificatePem,
      generation: 1,
      publicKeyFingerprint: tls.fingerprint,
    }),
  );
  const daemonPath = path.join(directory, 'daemon.sock');
  const frontPath = path.join(directory, 'front.sock');
  let requestArrived: (() => void) | undefined;
  const requests = { received: 0 };
  const daemon = createTlsServer(
    {
      cert: tls.certificatePem,
      key: tls.privateKeyPem,
      ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
    },
    (socket: TLSSocket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => {
        requests.received += 1;
        requestArrived?.();
      });
    },
  );
  await listen(daemon, daemonPath);
  const front = createServer((client: Socket) => {
    client.on('error', () => undefined);
    if (fault === 'reset-at-accept') {
      client.destroy();
      return;
    }
    const upstream = connect(daemonPath);
    sockets.add(upstream);
    upstream.on('error', () => undefined);
    client.pipe(upstream);
    upstream.pipe(client);
    requestArrived = () => {
      upstream.unpipe(client);
      switch (fault) {
        case 'reset-while-writing':
          client.unpipe(upstream);
          client.destroy();
          return;
        case 'broken-record-after-request':
          client.end(Buffer.from('these bytes are not a TLS record'));
          return;
        case 'close-after-request':
          client.end();
          return;
      }
    };
  });
  await listen(front, frontPath);
  return {
    requests,
    transport: createPinnedLocalIpcClientProtocolTransport({
      socketPath: frontPath,
      credential: { kind: 'non-human-credential', secret: 'fixture-secret' },
      trustRecordReader: createInstallationTrustRecordReader(trustRecordPath),
    }),
  };
};

const digest = 'a'.repeat(64);

const invokeWith = (input: unknown): ClientProtocolRequest => ({
  kind: 'invoke',
  protocolMajor: 1,
  invocation: InvocationRequestSchema.parse({
    operation: OperationReferenceSchema.parse({
      revision: 'operation-reference.v1',
      kind: 'operation-reference',
      operationId: 'fixture.account.change',
      contractVersion: 1,
      inputDigest: digest,
      outputDigest: digest,
      contractDigest: digest,
    }),
    input,
  }),
});

const invoke = (paddingBytes: number): ClientProtocolRequest =>
  invokeWith({ padding: 'x'.repeat(paddingBytes) });

const failureOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error('the request unexpectedly succeeded');
    },
    (cause: unknown) => cause,
  );

describe('client protocol transport failures, tagged by whether the request was sent', () => {
  it('tags a connection the daemon resets before the TLS handshake ends as not sent, keeping the socket error code', async () => {
    const { transport, requests } = await daemonBehind('reset-at-accept');

    const failure = await failureOf(transport.request(invoke(16)));

    expect(failure).toBeInstanceOf(ClientProtocolTransportNotSent);
    expect(failure).toMatchObject({ reason: 'connect', code: 'ECONNRESET' });
    expect(requests.received).toBe(0);
    expect(classifyClientProtocolFailure(failure)).toBe('not-sent');
  });

  it('tags a socket path with no daemon behind it as not sent', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'stendar-transport-dispatch-'));
    directories.push(directory);
    const trustRecordPath = path.join(directory, 'installation-trust.json');
    const tls = await identity();
    await writeFile(
      trustRecordPath,
      JSON.stringify({
        certificatePem: tls.certificatePem,
        generation: 1,
        publicKeyFingerprint: tls.fingerprint,
      }),
    );
    const transport = createPinnedLocalIpcClientProtocolTransport({
      socketPath: path.join(directory, 'absent.sock'),
      credential: { kind: 'non-human-credential', secret: 'fixture-secret' },
      trustRecordReader: createInstallationTrustRecordReader(trustRecordPath),
    });

    const failure = await failureOf(transport.request(invoke(16)));

    expect(failure).toBeInstanceOf(ClientProtocolTransportNotSent);
    expect(failure).toMatchObject({ reason: 'connect', code: 'ENOENT' });
    expect(classifyClientProtocolFailure(failure)).toBe('not-sent');
  });

  it('tags a TLS handshake the daemon cannot complete, here one that offers only TLS 1.2, as not sent', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'stendar-transport-dispatch-'));
    directories.push(directory);
    const tls = await identity();
    const trustRecordPath = path.join(directory, 'installation-trust.json');
    await writeFile(
      trustRecordPath,
      JSON.stringify({
        certificatePem: tls.certificatePem,
        generation: 1,
        publicKeyFingerprint: tls.fingerprint,
      }),
    );
    const socketPath = path.join(directory, 'tls12.sock');
    let received = 0;
    const older = createTlsServer(
      {
        cert: tls.certificatePem,
        key: tls.privateKeyPem,
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
      },
      (socket) => {
        socket.on('data', () => {
          received += 1;
        });
      },
    );
    older.on('tlsClientError', () => undefined);
    await listen(older, socketPath);
    const transport = createPinnedLocalIpcClientProtocolTransport({
      socketPath,
      credential: { kind: 'non-human-credential', secret: 'fixture-secret' },
      trustRecordReader: createInstallationTrustRecordReader(trustRecordPath),
    });

    const failure = await failureOf(transport.request(invoke(16)));

    expect(failure).toBeInstanceOf(ClientProtocolTransportNotSent);
    expect(failure).toMatchObject({ reason: 'tls' });
    expect(received).toBe(0);
    expect(classifyClientProtocolFailure(failure)).toBe('not-sent');
  });

  it('tags a request that cannot be encoded after the TLS handshake as not sent, so it never reaches the daemon', async () => {
    const { transport, requests } = await daemonBehind('close-after-request');
    const failure = await failureOf(transport.request(invokeWith({ amount: BigInt(1) })));

    expect(failure).toBeInstanceOf(ClientProtocolTransportNotSent);
    expect(failure).toMatchObject({ reason: 'request_invalid' });
    expect(requests.received).toBe(0);
    expect(classifyClientProtocolFailure(failure)).toBe('not-sent');
  });

  it('tags a connection reset while the request is being written as uncertain, keeping the socket error code and message', async () => {
    const { transport } = await daemonBehind('reset-while-writing');

    const failure = await failureOf(transport.request(invoke(4_000_000)));

    expect(failure).toBeInstanceOf(ClientProtocolTransportUncertain);
    expect(failure).toMatchObject({ reason: 'reset' });
    const { code, message } = failure as ClientProtocolTransportUncertain;
    expect(['ECONNRESET', 'EPIPE']).toContain(code);
    expect(message).toContain(code);
    expect(classifyClientProtocolFailure(failure)).toBe('uncertain');
  });

  it('tags a connection that breaks with bytes that are not TLS after the daemon read the request as uncertain', async () => {
    const { transport, requests } = await daemonBehind('broken-record-after-request');

    const failure = await failureOf(transport.request(invoke(16)));

    expect(requests.received).toBe(1);
    expect(failure).toBeInstanceOf(ClientProtocolTransportUncertain);
    expect(failure).toMatchObject({ reason: 'response_invalid' });
    expect((failure as ClientProtocolTransportUncertain).code).toMatch(/^ERR_SSL_/u);
    expect(classifyClientProtocolFailure(failure)).toBe('uncertain');
  });

  it('keeps a connection the daemon closes cleanly after it read the request as the MALFORMED_RESPONSE the client inferred, not a daemon answer', async () => {
    const { transport, requests } = await daemonBehind('close-after-request');

    const failure = await failureOf(transport.request(invoke(16)));

    expect(requests.received).toBe(1);
    expect(failure).toBeInstanceOf(ClientProtocolError);
    expect(failure).toMatchObject({ status: 0, code: 'MALFORMED_RESPONSE', origin: 'client' });
    expect(classifyClientProtocolFailure(failure)).toBe('uncertain');
  });
});

const jsonAnswer = (answer: unknown): string => {
  const body = JSON.stringify(answer);
  return `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
};

const answeringDaemon = async (
  credential: { readonly kind: 'non-human-credential'; readonly secret: string } | undefined,
  response: string,
) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'stendar-transport-framing-'));
  directories.push(directory);
  const tls = await identity();
  const trustRecordPath = path.join(directory, 'installation-trust.json');
  await writeFile(
    trustRecordPath,
    JSON.stringify({
      certificatePem: tls.certificatePem,
      generation: 1,
      publicKeyFingerprint: tls.fingerprint,
    }),
  );
  const socketPath = path.join(directory, 'daemon.sock');
  const requests: string[] = [];
  const daemon = createTlsServer(
    {
      cert: tls.certificatePem,
      key: tls.privateKeyPem,
      ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
    },
    (socket: TLSSocket) => {
      socket.on('error', () => undefined);
      socket.once('data', (chunk: Buffer) => {
        requests.push(chunk.toString('utf8'));
        socket.end(response);
      });
    },
  );
  await listen(daemon, socketPath);
  return {
    requests,
    transport: createPinnedLocalIpcClientProtocolTransport({
      socketPath,
      ...(credential === undefined ? {} : { credential }),
      trustRecordReader: createInstallationTrustRecordReader(trustRecordPath),
    }),
  };
};

const headerLines = (request: string | undefined): readonly string[] =>
  (request ?? '').split('\r\n\r\n')[0]!.split('\r\n');

describe('client protocol credential framing over the pinned transport', () => {
  it('sends no credential framing on public liveness', async () => {
    const { transport, requests } = await answeringDaemon(
      { kind: 'non-human-credential', secret: 'fixture-secret' },
      jsonAnswer({ kind: 'live' }),
    );

    await expect(transport.request({ kind: 'liveness', protocolMajor: 1 })).resolves.toEqual({
      status: 200,
      body: { kind: 'live' },
    });
    expect(requests).toHaveLength(1);
    expect(headerLines(requests[0])[0]).toBe('GET /stendar/v1/live HTTP/1.1');
    expect(headerLines(requests[0]).some((line) => /^authorization:/iu.test(line))).toBe(false);
  });

  it('omits the credential on a ceremony when none is supplied', async () => {
    const answer = {
      kind: 'ceremony-result',
      method: 'identity.enrollment.begin',
      payload: { kind: 'uninitialized' },
    };
    const { transport, requests } = await answeringDaemon(undefined, jsonAnswer(answer));

    await expect(
      transport.request({
        kind: 'ceremony',
        protocolMajor: 1,
        ceremony: { method: 'identity.enrollment.begin', payload: {} },
      }),
    ).resolves.toEqual({ status: 200, body: answer });
    expect(requests).toHaveLength(1);
    expect(headerLines(requests[0])[0]).toBe('POST /stendar/v1/ceremonies HTTP/1.1');
    expect(headerLines(requests[0]).some((line) => /^authorization:/iu.test(line))).toBe(false);
  });

  it('refuses a non-ceremony request when no credential is supplied, before any request byte is sent', async () => {
    const { transport, requests } = await answeringDaemon(undefined, jsonAnswer({ kind: 'live' }));

    const failure = await failureOf(transport.request({ kind: 'capabilities', protocolMajor: 1 }));

    expect(failure).toBeInstanceOf(ClientProtocolError);
    expect(failure).toMatchObject({ status: 401, code: 'AUTHENTICATION_REQUIRED' });
    expect(requests).toEqual([]);
  });
});

describe('client protocol answer framing over the pinned transport', () => {
  it.each([
    [
      'a plain-text body',
      'HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nContent-Length: 16\r\nConnection: close\r\n\r\nupstream failure',
    ],
    [
      'a JSON body cut short',
      'HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"kind":"protocol-er',
    ],
  ])(
    'keeps the status and reports MALFORMED_RESPONSE as its own inference when the daemon answers with %s',
    async (_body, response) => {
      const { transport, requests } = await answeringDaemon(
        { kind: 'non-human-credential', secret: 'fixture-secret' },
        response,
      );

      const failure = await failureOf(transport.request(invoke(16)));

      expect(requests).toHaveLength(1);
      expect(failure).toBeInstanceOf(ClientProtocolError);
      expect(failure).toMatchObject({
        status: Number(response.slice(9, 12)),
        code: 'MALFORMED_RESPONSE',
        origin: 'client',
      });
      expect(classifyClientProtocolFailure(failure)).toBe('uncertain');
    },
  );
});

describe('the shared client protocol failure classifier', () => {
  it.each(OUTCOME_UNKNOWN_PROTOCOL_CODES)(
    'classifies %s, which the listener can send after a handler ran, as uncertain at any status',
    (code) => {
      for (const status of [0, 200, 500, 503]) {
        expect(
          classifyClientProtocolFailure(new ClientProtocolError({ status, code, message: code })),
        ).toBe('uncertain');
      }
    },
  );

  it.each(['INSTALLATION_TRUST_UNAVAILABLE', 'INSTALLATION_IDENTITY_MISMATCH'] as const)(
    'classifies %s, which the client raises before it sends protocol data, as not sent',
    (code) => {
      expect(
        classifyClientProtocolFailure(new ClientProtocolError({ status: 0, code, message: code })),
      ).toBe('not-sent');
    },
  );

  it.each([
    { status: 401, code: 'AUTHENTICATION_REQUIRED' },
    { status: 413, code: 'REQUEST_BODY_TOO_LARGE' },
    { status: 429, code: 'RATE_LIMITED' },
    { status: 400, code: 'MALFORMED_FRAME' },
  ] as const)(
    'classifies a $status $code refusal, which comes before any handler runs, as refused',
    ({ status, code }) => {
      expect(
        classifyClientProtocolFailure(new ClientProtocolError({ status, code, message: code })),
      ).toBe('refused');
    },
  );

  it('classifies a failure it cannot place, such as a plain error, as uncertain', () => {
    expect(classifyClientProtocolFailure(new Error('fixture failure'))).toBe('uncertain');
    expect(classifyClientProtocolFailure('not an error')).toBe('uncertain');
  });
});
