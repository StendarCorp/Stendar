import { generateKeyPairSync, randomBytes, randomInt, sign } from 'node:crypto';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { inspect } from 'node:util';
import {
  PROVIDER_REQUEST_TIMEOUT_DEFAULT_MILLISECONDS,
  ProtectedSecretMissing,
  ProviderTransportNotSent,
  ProviderTransportUncertain,
  ResourceUnavailable,
  type ProtectedBearerDestination,
  type ProtectedBearerEntry,
  type ProtectedBearerReadPort,
  type ProviderHttpRequest,
  type ProviderHttpResponse,
} from '@stendar/control/resources';
import type { ExecutionPosture } from '@stendar/control/contracts';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { encodeInstallationCertificate } from '../../src/adapters/installation-certificate.js';
import {
  createProtectedSecretCustodyResource,
  type ProtectedSecretValueStore,
} from '@stendar/control/resources/protected-secret-custody';
import {
  makeProviderHttpTransport,
  type ProviderHostRule,
  type ProviderTransportDiagnostic,
  type ResolvedProviderAddress,
} from '../../src/adapters/provider-http-transport.js';
import { matching } from '../../../../tests/matchers.js';
import { systemNow } from '../../../../tests/test-clock.js';

const CREDENTIAL_HOST = 'stendar.localhost';
const MARKET_HOST = 'market.stendar.localhost';
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;
const NODE_TIMER_RESOLUTION_MILLISECONDS = 1;

const hostRules: ReadonlyArray<ProviderHostRule> = [
  {
    connectorId: 'sample-exchange',
    rail: 'live_rail',
    host: CREDENTIAL_HOST,
    pathPrefix: '/api/v3/brokerage/',
    role: 'brokerage',
    credentials: 'allowed',
    bearerHeaders: [],
  },
  {
    connectorId: 'sample-exchange',
    rail: 'live_rail',
    host: MARKET_HOST,
    pathPrefix: '/products/',
    role: 'public_market_data',
    credentials: 'forbidden',
    bearerHeaders: [],
  },
];

interface TlsIdentity {
  readonly certificatePem: string;
  readonly privateKeyPem: string;
}

const pemCertificate = (der: Uint8Array): string => {
  const base64 = Buffer.from(der).toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/gu)!.join('\n')}\n-----END CERTIFICATE-----\n`;
};

const tlsIdentity = async (): Promise<TlsIdentity> => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const certificatePem = pemCertificate(
    await encodeInstallationCertificate({
      installationId: 'provider-transport-test',
      publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: new Date(systemNow() - DAY_MILLISECONDS),
      serial: Uint8Array.from([5, 9, 7]),
      sign: async (payload) => new Uint8Array(sign('sha256', payload, pair.privateKey)),
    }),
  );
  return {
    certificatePem,
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
};

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: string;
  readonly bytes: Buffer;
}

interface LoopbackServer {
  readonly port: number;
  readonly connections: () => number;
  readonly requests: ReadonlyArray<RecordedRequest>;
}

interface TlsLoopbackServer extends LoopbackServer {
  readonly requestReceived: Promise<void>;
  readonly connectionClosed: Promise<void>;
}

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const startTlsServer = async (
  identity: TlsIdentity,
  respond: (request: RecordedRequest, response: ServerResponse) => void,
): Promise<TlsLoopbackServer> => {
  const requests: RecordedRequest[] = [];
  let connections = 0;
  const requestReceived = Promise.withResolvers<void>();
  const connectionClosed = Promise.withResolvers<void>();
  const server: HttpsServer = createHttpsServer(
    { cert: identity.certificatePem, key: identity.privateKeyPem },
    (incoming, response) => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      incoming.on('end', () => {
        const recorded = {
          method: incoming.method ?? '',
          url: incoming.url ?? '',
          headers: incoming.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          bytes: Buffer.concat(chunks),
        };
        requests.push(recorded);
        requestReceived.resolve();
        respond(recorded, response);
      });
    },
  );
  server.on('connection', (socket: Socket) => {
    connections += 1;
    socket.on('close', () => connectionClosed.resolve());
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    requests,
    requestReceived: requestReceived.promise,
    connectionClosed: connectionClosed.promise,
  };
};

const startPlaintextServer = async (): Promise<LoopbackServer> => {
  const requests: RecordedRequest[] = [];
  let connections = 0;
  const server = createHttpServer((_incoming, response) => {
    response.end('{}');
  });
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    requests,
  };
};

const startTcpServer = async (
  onSocket: (socket: Socket) => void,
): Promise<{ readonly port: number; readonly closed: Promise<void> }> => {
  const sockets = new Set<Socket>();
  let markClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      sockets.delete(socket);
      markClosed();
    });
    onSocket(socket);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close(() => resolve());
      }),
  );
  return { port: (server.address() as AddressInfo).port, closed };
};

const unusedLoopbackPort = async (): Promise<number> => {
  const server = createNetServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  return port;
};

const recordingResolver = (addresses: Readonly<Record<string, ResolvedProviderAddress>>) => {
  const calls: string[] = [];
  return {
    calls,
    resolveHost: (host: string) =>
      Effect.suspend(() => {
        calls.push(host);
        const address = addresses[host];
        return address === undefined
          ? Effect.fail(new Error(`no loopback address for ${host}`))
          : Effect.succeed(address);
      }),
  };
};

const loopback = (port: number): ResolvedProviderAddress => ({ address: '127.0.0.1', port });

type DestinationOverrides = Partial<Omit<ProviderHttpRequest, 'destination'>>;

type RequestOverrides = DestinationOverrides & {
  readonly rail?: ExecutionPosture;
  readonly host?: string;
};

const providerRequest = ({
  rail = 'live_rail',
  host = CREDENTIAL_HOST,
  ...overrides
}: RequestOverrides = {}): ProviderHttpRequest => ({
  destination: { kind: 'connector_rail', rail, host },
  method: 'GET',
  path: '/api/v3/brokerage/accounts',
  pathTemplate: '/api/v3/brokerage/accounts',
  query: [],
  headers: {},
  body: null,
  timeoutMilliseconds: 5_000,
  credential: { kind: 'none' },
  ...overrides,
});

const railHost = (request: ProviderHttpRequest): string => {
  if (request.destination.kind !== 'connector_rail') throw new Error('expected a connector rail');
  return request.destination.host;
};

const sendFailure = async (
  transport: ReturnType<typeof makeProviderHttpTransport>,
  request: ProviderHttpRequest,
): Promise<ProviderTransportNotSent | ProviderTransportUncertain> =>
  Effect.runPromise(Effect.flip(transport.send(request)));

const sendSuccess = (
  transport: ReturnType<typeof makeProviderHttpTransport>,
  request: ProviderHttpRequest,
): Promise<ProviderHttpResponse> => Effect.runPromise(transport.send(request));

let trusted: TlsIdentity;

beforeAll(async () => {
  trusted = await tlsIdentity();
});

const transportFor = (
  port: number,
  overrides: Partial<Parameters<typeof makeProviderHttpTransport>[0]> = {},
) => {
  const resolver = recordingResolver({ [CREDENTIAL_HOST]: loopback(port) });
  const transport = makeProviderHttpTransport({
    hostRules,
    resolveHost: resolver.resolveHost,
    trustRoots: [trusted.certificatePem],
    ...overrides,
  });
  return { transport, resolver };
};

describe('provider HTTP transport adapter', () => {
  it('returns the status, only the allowlisted response headers, and the body from an allowlisted host and path', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.writeHead(201, {
        'Content-Type': 'application/json',
        Date: 'Thu, 22 Oct 2026 12:00:00 GMT',
        'Retry-After': '7',
        'X-Provider-Trace': 'trace-value',
        'Set-Cookie': 'session=provider-cookie',
      });
      response.end('{"accounts":[]}');
    });
    const { transport } = transportFor(server.port);

    const response = await sendSuccess(transport, providerRequest());

    expect(response).toEqual({
      status: 201,
      headers: {
        'content-type': 'application/json',
        date: 'Thu, 22 Oct 2026 12:00:00 GMT',
        'retry-after': '7',
      },
      body: '{"accounts":[]}',
    });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({
      method: 'GET',
      url: '/api/v3/brokerage/accounts',
    });
    expect(server.requests[0]!.headers.host).toBe(CREDENTIAL_HOST);
  });

  it('returns the headers of a configured allowlist under lower-case names', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'X-RateLimit-Remaining': '9',
      });
      response.end('{}');
    });
    const { transport } = transportFor(server.port, {
      responseHeaderAllowlist: ['X-RateLimit-Remaining'],
    });

    const response = await sendSuccess(transport, providerRequest());

    expect(response.headers).toEqual({ 'x-ratelimit-remaining': '9' });
  });

  it("sends the request's host as the host header whatever host header the caller supplies", async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const { transport } = transportFor(server.port);

    await sendSuccess(transport, providerRequest({ headers: { HOST: 'elsewhere.example' } }));

    expect(server.requests[0]!.headers.host).toBe(CREDENTIAL_HOST);
  });

  it("rejects a certificate outside Node's default trust store when no trust roots are given", async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const transport = makeProviderHttpTransport({
      hostRules,
      resolveHost: recordingResolver({ [CREDENTIAL_HOST]: loopback(server.port) }).resolveHost,
    });

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'tls', host: CREDENTIAL_HOST });
    expect(server.requests).toEqual([]);
  });

  it('sends the query to the server exactly as providerRequestTarget form-encodes it, in array order', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const { transport } = transportFor(server.port);

    await sendSuccess(
      transport,
      providerRequest({
        query: [
          ['limit', '250'],
          ['cursor', 'a b&c='],
          ['limit', '1'],
        ],
      }),
    );

    expect(server.requests.map((request) => request.url)).toEqual([
      '/api/v3/brokerage/accounts?limit=250&cursor=a+b%26c%3D&limit=1',
    ]);
  });

  it('sends a POST request with its method, headers, and body', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const { transport } = transportFor(server.port);

    await sendSuccess(
      transport,
      providerRequest({
        method: 'POST',
        path: '/api/v3/brokerage/orders',
        headers: { 'content-type': 'application/json' },
        body: '{"side":"BUY","note":"é"}',
      }),
    );

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]).toMatchObject({
      method: 'POST',
      url: '/api/v3/brokerage/orders',
      body: '{"side":"BUY","note":"é"}',
    });
    expect(server.requests[0]!.headers['content-type']).toBe('application/json');
  });

  it('sends a byte body exactly as given', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const { transport } = transportFor(server.port);
    const bytes = Uint8Array.of(0x00, 0xff, 0x80, 0x02, 0xc3);

    await sendSuccess(
      transport,
      providerRequest({ method: 'POST', path: '/api/v3/brokerage/orders', body: bytes }),
    );

    expect(server.requests[0]?.bytes.equals(Buffer.from(bytes))).toBe(true);
  });

  it('records one diagnostic per request with host, method, path template, status, outcome, and latency, and no header, query, path, or body text', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('response-body-text');
    });
    const diagnostics: ProviderTransportDiagnostic[] = [];
    const { transport } = transportFor(server.port, {
      onDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic);
      },
    });

    await sendSuccess(
      transport,
      providerRequest({
        method: 'POST',
        path: '/api/v3/brokerage/orders/order-path-value',
        pathTemplate: '/api/v3/brokerage/orders/{order_id}',
        query: [['query-name', 'query-value']],
        headers: { 'x-header-name': 'header-value' },
        body: 'request-body-text',
      }),
    );

    expect(diagnostics).toHaveLength(1);
    const [diagnostic] = diagnostics;
    expect(Object.keys(diagnostic!).sort()).toEqual([
      'host',
      'latencyMilliseconds',
      'method',
      'outcome',
      'pathTemplate',
      'status',
    ]);
    expect(diagnostic).toMatchObject({
      host: CREDENTIAL_HOST,
      method: 'POST',
      pathTemplate: '/api/v3/brokerage/orders/{order_id}',
      status: 200,
      outcome: 'response',
    });
    expect(diagnostic!.latencyMilliseconds).toBeGreaterThanOrEqual(0);
    const recorded = JSON.stringify(diagnostics);
    for (const forbidden of [
      'order-path-value',
      'query-name',
      'query-value',
      'x-header-name',
      'header-value',
      'request-body-text',
      'response-body-text',
    ]) {
      expect(recorded).not.toContain(forbidden);
    }
  });

  it('records the failure reason as the diagnostic outcome, with the status only when a response arrived', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.writeHead(302, { Location: '/api/v3/brokerage/elsewhere' });
      response.end();
    });
    const diagnostics: ProviderTransportDiagnostic[] = [];
    const { transport } = transportFor(server.port, {
      onDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic);
      },
    });
    const unresolvable = makeProviderHttpTransport({
      hostRules,
      resolveHost: () => Effect.fail(new Error('resolver unavailable')),
      onDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic);
      },
    });

    await sendFailure(transport, providerRequest({ rail: 'verification_fixture' }));
    await sendFailure(unresolvable, providerRequest());
    await sendFailure(transport, providerRequest());

    expect(
      diagnostics.map(({ host, method, pathTemplate, status, outcome }) => ({
        host,
        method,
        pathTemplate,
        status,
        outcome,
      })),
    ).toEqual([
      {
        host: CREDENTIAL_HOST,
        method: 'GET',
        pathTemplate: '/api/v3/brokerage/accounts',
        status: null,
        outcome: 'rail_not_allowed',
      },
      {
        host: CREDENTIAL_HOST,
        method: 'GET',
        pathTemplate: '/api/v3/brokerage/accounts',
        status: null,
        outcome: 'dns',
      },
      {
        host: CREDENTIAL_HOST,
        method: 'GET',
        pathTemplate: '/api/v3/brokerage/accounts',
        status: 302,
        outcome: 'redirect_refused',
      },
    ]);
  });

  it.each<{
    readonly condition: string;
    readonly request: RequestOverrides;
    readonly reason: ProviderTransportNotSent['reason'];
  }>([
    {
      condition: 'the rail is verification_fixture',
      request: { rail: 'verification_fixture' },
      reason: 'rail_not_allowed',
    },
    {
      condition: 'no rule lists the host',
      request: { host: 'other.stendar.localhost' },
      reason: 'host_not_allowed',
    },
    {
      condition: 'no rule lists the host on the request rail',
      request: { rail: 'paper_mode' },
      reason: 'host_not_allowed',
    },
    {
      condition: "the path falls outside the rule's path prefix",
      request: { path: '/api/v3/other/accounts' },
      reason: 'host_not_allowed',
    },
    {
      condition: 'a credential-bearing request targets a host whose rule forbids credentials',
      request: {
        host: MARKET_HOST,
        path: '/products/BTC-USD/ticker',
        credential: { kind: 'caller_signed' },
      },
      reason: 'credential_host_not_allowed',
    },
    {
      condition: 'a request that is not credential-bearing carries an authorization header',
      request: { headers: { AuThOrIzAtIoN: 'Bearer provider-token' } },
      reason: 'request_invalid',
    },
    {
      condition: 'the path does not start with a slash',
      request: { path: 'api/v3/brokerage/accounts' },
      reason: 'request_invalid',
    },
    {
      condition: 'the path contains a question mark',
      request: { path: '/api/v3/brokerage/accounts?limit=1' },
      reason: 'request_invalid',
    },
    {
      condition: 'the path contains a fragment marker',
      request: { path: '/api/v3/brokerage/accounts#top' },
      reason: 'request_invalid',
    },
    {
      condition: 'the timeout is zero',
      request: { timeoutMilliseconds: 0 },
      reason: 'request_invalid',
    },
    {
      condition: 'the timeout is negative',
      request: { timeoutMilliseconds: -1 },
      reason: 'request_invalid',
    },
    {
      condition: 'the timeout is fractional',
      request: { timeoutMilliseconds: 1.5 },
      reason: 'request_invalid',
    },
    {
      condition: 'the timeout is not a number',
      request: { timeoutMilliseconds: Number.NaN },
      reason: 'request_invalid',
    },
    {
      condition: 'the timeout is infinite',
      request: { timeoutMilliseconds: Number.POSITIVE_INFINITY },
      reason: 'request_invalid',
    },
    {
      condition: 'a header value contains a line break',
      request: { headers: { 'x-provider-note': 'value\r\nx-injected: yes' } },
      reason: 'request_invalid',
    },
    {
      condition: 'a header name is not an HTTP token',
      request: { headers: { 'x provider note': 'value' } },
      reason: 'request_invalid',
    },
    {
      condition: 'the path contains whitespace',
      request: { path: '/api/v3/brokerage/accounts HTTP/1.1\r\nx-injected: yes' },
      reason: 'request_invalid',
    },
  ])(
    'refuses with $reason before resolving or connecting when $condition',
    async ({ request, reason }) => {
      const server = await startTlsServer(trusted, (_request, response) => {
        response.end('{}');
      });
      const resolver = recordingResolver({
        [CREDENTIAL_HOST]: loopback(server.port),
        [MARKET_HOST]: loopback(server.port),
        'other.stendar.localhost': loopback(server.port),
      });
      const transport = makeProviderHttpTransport({
        hostRules,
        resolveHost: resolver.resolveHost,
        trustRoots: [trusted.certificatePem],
      });
      const sent = providerRequest(request);

      const failure = await sendFailure(transport, sent);

      expect(failure).toBeInstanceOf(ProviderTransportNotSent);
      expect(failure).toMatchObject({ reason, host: railHost(sent) });
      expect(resolver.calls).toEqual([]);
      expect(server.connections()).toBe(0);
    },
  );

  it('sends a credential-bearing request with its authorization header to a host whose rule allows credentials', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const { transport } = transportFor(server.port);

    const response = await sendSuccess(
      transport,
      providerRequest({
        credential: { kind: 'caller_signed' },
        headers: { Authorization: 'Bearer provider-token' },
      }),
    );

    expect(response.status).toBe(200);
    expect(server.requests[0]!.headers.authorization).toBe('Bearer provider-token');
  });

  it('refuses the reserved fixture host coinbase.verification.invalid on live_rail even when a rule lists it', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const resolver = recordingResolver({
      'coinbase.verification.invalid': loopback(server.port),
    });
    const transport = makeProviderHttpTransport({
      hostRules: [
        {
          connectorId: 'coinbase-advanced-trade',
          rail: 'live_rail',
          host: 'coinbase.verification.invalid',
          pathPrefix: '/',
          role: 'brokerage',
          credentials: 'allowed',
          bearerHeaders: [],
        },
      ],
      resolveHost: resolver.resolveHost,
      trustRoots: [trusted.certificatePem],
    });

    const failure = await sendFailure(
      transport,
      providerRequest({ host: 'coinbase.verification.invalid' }),
    );

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({
      reason: 'host_not_allowed',
      host: 'coinbase.verification.invalid',
    });
    expect(resolver.calls).toEqual([]);
    expect(server.connections()).toBe(0);
  });

  it('reports a plaintext HTTP server at the resolved address as not sent with reason tls', async () => {
    const server = await startPlaintextServer();
    const { transport } = transportFor(server.port);

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'tls', host: CREDENTIAL_HOST });
    expect(server.connections()).toBe(1);
  });

  it('reports a server certificate the trust roots do not contain as not sent with reason tls', async () => {
    const server = await startTlsServer(await tlsIdentity(), (_request, response) => {
      response.end('{}');
    });
    const { transport } = transportFor(server.port);

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'tls', host: CREDENTIAL_HOST });
    expect(server.requests).toEqual([]);
  });

  it('keeps verifying the server certificate when NODE_TLS_REJECT_UNAUTHORIZED is 0 in the environment', async () => {
    const server = await startTlsServer(await tlsIdentity(), (_request, response) => {
      response.end('{}');
    });
    const { transport } = transportFor(server.port);
    const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const failure = await sendFailure(transport, providerRequest());

      expect(failure).toBeInstanceOf(ProviderTransportNotSent);
      expect(failure).toMatchObject({ reason: 'tls', host: CREDENTIAL_HOST });
      expect(server.requests).toEqual([]);
    } finally {
      if (previous === undefined) {
        delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      } else {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
      }
    }
  });

  it("reports a trusted certificate issued for another host name than the request's host as not sent with reason tls", async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const resolver = recordingResolver({ [MARKET_HOST]: loopback(server.port) });
    const transport = makeProviderHttpTransport({
      hostRules,
      resolveHost: resolver.resolveHost,
      trustRoots: [trusted.certificatePem],
    });

    const failure = await sendFailure(
      transport,
      providerRequest({ host: MARKET_HOST, path: '/products/BTC-USD/ticker' }),
    );

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'tls', host: MARKET_HOST });
    expect(server.requests).toEqual([]);
  });

  it('reports a loopback port with no listener as not sent with reason connect', async () => {
    const { transport } = transportFor(await unusedLoopbackPort());

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'connect', host: CREDENTIAL_HOST });
  });

  it('reports a failing host resolver as not sent with reason dns', async () => {
    const transport = makeProviderHttpTransport({
      hostRules,
      resolveHost: () => Effect.fail(new Error('resolver unavailable')),
      trustRoots: [trusted.certificatePem],
    });

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'dns', host: CREDENTIAL_HOST });
  });

  it('reports a host that does not exist as not sent with reason dns', async () => {
    const host = 'absent.test';
    const transport = makeProviderHttpTransport({
      hostRules: hostRules.map((rule) =>
        rule.host === CREDENTIAL_HOST ? { ...rule, host } : rule,
      ),
    });

    const failure = await sendFailure(transport, providerRequest({ host }));

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'dns', host });
  });

  it('reports a server that accepts the connection and never completes the TLS handshake as not sent with reason connect after the timeout', async () => {
    const server = await startTcpServer(() => undefined);
    const { transport } = transportFor(server.port);
    const started = performance.now();

    const failure = await sendFailure(transport, providerRequest({ timeoutMilliseconds: 200 }));

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'connect', host: CREDENTIAL_HOST });
    expect(performance.now() - started).toBeGreaterThanOrEqual(
      200 - NODE_TIMER_RESOLUTION_MILLISECONDS,
    );
  });

  it('reports a server that resets the connection before the TLS handshake completes as not sent with reason connect', async () => {
    const server = await startTcpServer((socket) => {
      socket.once('data', () => {
        socket.resetAndDestroy();
      });
    });
    const { transport } = transportFor(server.port);

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'connect', host: CREDENTIAL_HOST });
  });

  it('reports a server that reads the request and never answers as uncertain with reason timeout after the request timeout', async () => {
    const server = await startTlsServer(trusted, () => undefined);
    const { transport } = transportFor(server.port);
    const started = performance.now();

    const failure = await sendFailure(transport, providerRequest({ timeoutMilliseconds: 300 }));

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'timeout', host: CREDENTIAL_HOST });
    expect(performance.now() - started).toBeGreaterThanOrEqual(
      300 - NODE_TIMER_RESOLUTION_MILLISECONDS,
    );
    expect(server.requests).toHaveLength(1);
  });

  it('reports a server that destroys the socket after reading the request as uncertain with reason reset', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.socket?.destroy();
    });
    const { transport } = transportFor(server.port);

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'reset', host: CREDENTIAL_HOST });
    expect(server.requests).toHaveLength(1);
  });

  it('reports a connection lost partway through the response body as uncertain with reason reset', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.writeHead(200, { 'Content-Length': '100' });
      response.write('{"partial":', () => {
        response.socket?.destroy();
      });
    });
    const { transport } = transportFor(server.port);

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'reset', host: CREDENTIAL_HOST });
  });

  it('refuses a 302 redirect as uncertain with reason redirect_refused and sends the server exactly one request', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.writeHead(302, { Location: '/api/v3/brokerage/elsewhere' });
      response.end();
    });
    const { transport } = transportFor(server.port);

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'redirect_refused', host: CREDENTIAL_HOST });
    await server.connectionClosed;
    expect(server.connections()).toBe(1);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.url).toBe('/api/v3/brokerage/accounts');
  });

  it('destroys the outgoing request when the send program is interrupted', async () => {
    const server = await startTlsServer(trusted, () => undefined);
    const { transport } = transportFor(server.port);
    const fiber = Effect.runFork(transport.send(providerRequest({ timeoutMilliseconds: 20_000 })));
    await server.requestReceived;

    await Effect.runPromise(Fiber.interrupt(fiber));

    await server.connectionClosed;
    expect(Exit.hasInterrupts(await Effect.runPromise(Effect.exit(Fiber.join(fiber))))).toBe(true);
  });

  it('reports a body one byte over the default bound of 1,048,576 bytes as uncertain with reason response_too_large', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('a'.repeat(1_048_577));
    });
    const { transport } = transportFor(server.port);

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'response_too_large', host: CREDENTIAL_HOST });
  });

  it('returns a body exactly at the default bound of 1,048,576 bytes', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('a'.repeat(1_048_576));
    });
    const { transport } = transportFor(server.port);

    const response = await sendSuccess(transport, providerRequest());

    expect(response.body).toHaveLength(1_048_576);
  });

  it('applies a configured response bound counted in bytes, not characters', async () => {
    const server = await startTlsServer(trusted, (request, response) => {
      response.end(request.url.endsWith('/over') ? 'é'.repeat(5) : 'é'.repeat(4));
    });
    const { transport } = transportFor(server.port, { maximumResponseBytes: 9 });

    const atBound = await sendSuccess(transport, providerRequest({ path: '/api/v3/brokerage/at' }));
    const overBound = await sendFailure(
      transport,
      providerRequest({ path: '/api/v3/brokerage/over' }),
    );

    expect(atBound.body).toBe('éééé');
    expect(overBound).toBeInstanceOf(ProviderTransportUncertain);
    expect(overBound).toMatchObject({ reason: 'response_too_large' });
  });

  it('reports a body that is not valid UTF-8 as uncertain with reason response_invalid', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end(Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
    });
    const { transport } = transportFor(server.port);

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'response_invalid', host: CREDENTIAL_HOST });
  });

  it('reports a reply that is not an HTTP response as uncertain with reason response_invalid', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.socket?.end('not an http response\r\n\r\n');
    });
    const { transport } = transportFor(server.port);

    const failure = await sendFailure(transport, providerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'response_invalid', host: CREDENTIAL_HOST });
  });
});

const SWAP_CONNECTOR = 'sample-swap';
const SWAP_SLOT = 'swap_api_key';
const SWAP_HEADER = 'x-api-key';
const BEARER_HANDLE = `pcr_${'4'.repeat(32)}`;
const EXCHANGE_HOST = 'exchange.stendar.localhost';
const OTHER_SWAP_HOST = 'other-swap.stendar.localhost';
const RPC_HOST = 'rpc.stendar.localhost';
const BUILD_BOUND_BYTES = 1_048_580;

const swapBrokerageRule = (pathPrefix: string): ProviderHostRule => ({
  connectorId: SWAP_CONNECTOR,
  rail: 'live_rail',
  host: CREDENTIAL_HOST,
  pathPrefix,
  role: 'brokerage',
  credentials: 'allowed',
  bearerHeaders: [{ slot: SWAP_SLOT, name: SWAP_HEADER }],
});

const bearerHostRules: ReadonlyArray<ProviderHostRule> = [
  { ...swapBrokerageRule('/swap/v2/build'), maximumResponseBytes: BUILD_BOUND_BYTES },
  swapBrokerageRule('/price/v3'),
  {
    connectorId: SWAP_CONNECTOR,
    rail: 'live_rail',
    host: CREDENTIAL_HOST,
    pathPrefix: '/rpc',
    role: 'chain_rpc',
    credentials: 'forbidden',
    bearerHeaders: [],
  },
  {
    connectorId: SWAP_CONNECTOR,
    rail: 'live_rail',
    host: RPC_HOST,
    pathPrefix: '',
    role: 'chain_rpc',
    credentials: 'forbidden',
    bearerHeaders: [],
  },
  {
    connectorId: 'sample-exchange',
    rail: 'live_rail',
    host: EXCHANGE_HOST,
    pathPrefix: '/api',
    role: 'brokerage',
    credentials: 'allowed',
    bearerHeaders: [],
  },
  {
    connectorId: 'other-swap',
    rail: 'live_rail',
    host: OTHER_SWAP_HOST,
    pathPrefix: '/price/v3',
    role: 'brokerage',
    credentials: 'allowed',
    bearerHeaders: [{ slot: SWAP_SLOT, name: SWAP_HEADER }],
  },
];

const swapDestination: ProtectedBearerDestination = {
  kind: 'connector_rail',
  connectorId: SWAP_CONNECTOR,
  rail: 'live_rail',
  slot: SWAP_SLOT,
};

const bearerKey = (): string => `bearer-${randomBytes(16).toString('hex')}`;

type StoredBearer = ProtectedBearerEntry | 'unavailable';

type StoredBearerCase =
  | 'entry'
  | 'other-slot'
  | 'other-rail'
  | 'unavailable'
  | 'line-break'
  | 'empty';

const recordingBearerReader = (entries: Readonly<Record<string, StoredBearer>>) => {
  const reads: Array<{ readonly purpose: string; readonly handle: string }> = [];
  const reader: ProtectedBearerReadPort = {
    readBearer: (input) =>
      Effect.suspend(
        (): Effect.Effect<ProtectedBearerEntry, ProtectedSecretMissing | ResourceUnavailable> => {
          reads.push({ purpose: input.purpose, handle: input.handle });
          const entry = entries[input.handle];
          if (entry === undefined) {
            return Effect.fail(new ProtectedSecretMissing(input));
          }
          return entry === 'unavailable'
            ? Effect.fail(
                new ResourceUnavailable({
                  resource: 'protected-secret-custody',
                  cause: new Error('injected custody fault'),
                }),
              )
            : Effect.succeed(entry);
        },
      ),
  };
  return { reads, reader };
};

const bearerEntry = (
  value: string,
  destination: ProtectedBearerDestination = swapDestination,
): ProtectedBearerEntry => ({ kind: 'opaque_bearer', value, destination });

const bearerRequest = (overrides: RequestOverrides = {}): ProviderHttpRequest =>
  providerRequest({
    path: '/price/v3',
    pathTemplate: '/price/v3',
    query: [['ids', 'So11111111111111111111111111111111111111112']],
    credential: { kind: 'opaque_bearer', handle: BEARER_HANDLE },
    ...overrides,
  });

const bearerTransportFor = (
  port: number,
  entries: Readonly<Record<string, StoredBearer>>,
  diagnostics: ProviderTransportDiagnostic[] = [],
) => {
  const resolver = recordingResolver({
    [CREDENTIAL_HOST]: loopback(port),
    [EXCHANGE_HOST]: loopback(port),
    [OTHER_SWAP_HOST]: loopback(port),
    [RPC_HOST]: loopback(port),
    'unlisted.stendar.localhost': loopback(port),
  });
  const bearer = recordingBearerReader(entries);
  const transport = makeProviderHttpTransport({
    hostRules: bearerHostRules,
    bearerReader: bearer.reader,
    resolveHost: resolver.resolveHost,
    trustRoots: [trusted.certificatePem],
    onDiagnostic: (diagnostic) => {
      diagnostics.push(diagnostic);
    },
  });
  return { transport, resolver, reads: bearer.reads };
};

const expectNoTrace = (value: unknown, key: string): void => {
  expect(inspect(value, { depth: null, showHidden: true })).not.toContain(key);
  expect(JSON.stringify(value) ?? '').not.toContain(key);
};

describe('provider HTTP transport adapter for web push', () => {
  const pushRequest = (overrides: Partial<ProviderHttpRequest> = {}): ProviderHttpRequest => ({
    destination: { kind: 'web_push', host: 'fcm.googleapis.com' },
    method: 'POST',
    path: '/fcm/send/subscription-1',
    pathTemplate: '/{subscription}',
    query: [],
    headers: { authorization: 'vapid t=a.b.c, k=key', 'content-encoding': 'aes128gcm' },
    body: Uint8Array.of(1, 2, 3),
    timeoutMilliseconds: 5_000,
    credential: { kind: 'caller_signed' },
    ...overrides,
  });

  it.each([
    {
      why: 'a host that is not a push service Stendar sends to',
      request: pushRequest({ destination: { kind: 'web_push', host: CREDENTIAL_HOST } }),
      reason: 'host_not_allowed',
    },
    {
      why: 'a push service host spelled with a trailing dot',
      request: pushRequest({ destination: { kind: 'web_push', host: 'fcm.googleapis.com.' } }),
      reason: 'host_not_allowed',
    },
    {
      why: 'no VAPID authorization',
      request: pushRequest({ headers: { 'content-encoding': 'aes128gcm' } }),
      reason: 'request_invalid',
    },
    { why: 'a GET', request: pushRequest({ method: 'GET' }), reason: 'request_invalid' },
    {
      why: 'a bearer from custody',
      request: pushRequest({
        headers: {},
        credential: { kind: 'opaque_bearer', handle: 'provider-handle' },
      }),
      reason: 'credential_host_not_allowed',
    },
  ])('refuses $why before resolving any host', async ({ request, reason }) => {
    const resolver = recordingResolver({});
    const transport = makeProviderHttpTransport({
      hostRules,
      resolveHost: resolver.resolveHost,
      trustRoots: [trusted.certificatePem],
    });

    const failure = await sendFailure(transport, request);

    expect(failure).toMatchObject({ _tag: 'ProviderTransportNotSent', reason });
    expect(resolver.calls).toEqual([]);
  });

  it('resolves only the push service host of an admitted push', async () => {
    const resolver = recordingResolver({});
    const transport = makeProviderHttpTransport({
      hostRules,
      resolveHost: resolver.resolveHost,
      trustRoots: [trusted.certificatePem],
    });

    const failure = await sendFailure(transport, pushRequest());

    expect(failure).toMatchObject({ _tag: 'ProviderTransportNotSent', reason: 'dns' });
    expect(resolver.calls).toEqual(['fcm.googleapis.com']);
  });
});

describe('provider HTTP transport adapter with an opaque bearer entry', () => {
  it("inserts the bound bearer as its slot's declared header on a request to its connector's brokerage host, reading it once from provider-credential custody", async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const key = bearerKey();
    const { transport, reads } = bearerTransportFor(server.port, {
      [BEARER_HANDLE]: bearerEntry(key),
    });

    const response = await sendSuccess(transport, bearerRequest());

    expect(response.status).toBe(200);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.url).toBe(
      '/price/v3?ids=So11111111111111111111111111111111111111112',
    );
    expect(server.requests[0]!.headers[SWAP_HEADER]).toBe(key);
    expect(server.requests[0]!.headers.authorization).toBeUndefined();
    expect(reads).toEqual([{ purpose: 'provider-credential', handle: BEARER_HANDLE }]);
  });

  it('sends a chain_rpc request with no credential header and never reads custody', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{"jsonrpc":"2.0","result":0,"id":1}');
    });
    const key = bearerKey();
    const { transport, reads } = bearerTransportFor(server.port, {
      [BEARER_HANDLE]: bearerEntry(key),
    });

    const response = await sendSuccess(
      transport,
      providerRequest({
        method: 'POST',
        path: '/rpc',
        pathTemplate: '/rpc',
        headers: { 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"getBalance","params":[]}',
      }),
    );

    expect(response.status).toBe(200);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.headers[SWAP_HEADER]).toBeUndefined();
    expect(server.requests[0]!.headers.authorization).toBeUndefined();
    expect(JSON.stringify(server.requests[0])).not.toContain(key);
    expect(reads).toEqual([]);
  });

  it.each<{
    readonly condition: string;
    readonly request: RequestOverrides;
    readonly stored: StoredBearerCase | null;
    readonly reason: ProviderTransportNotSent['reason'];
    readonly custodyReads: number;
  }>([
    {
      condition: 'the path falls outside every path prefix of the bound host',
      request: { path: '/swap/v1/quote' },
      stored: 'entry',
      reason: 'host_not_allowed',
      custodyReads: 0,
    },
    {
      condition: 'no rule lists the host',
      request: { host: 'unlisted.stendar.localhost' },
      stored: 'entry',
      reason: 'host_not_allowed',
      custodyReads: 0,
    },
    {
      condition: 'the request targets a chain_rpc path of the bound host',
      request: { path: '/rpc' },
      stored: 'entry',
      reason: 'credential_host_not_allowed',
      custodyReads: 0,
    },
    {
      condition: 'the request targets the chain_rpc host',
      request: { host: RPC_HOST, path: '/' },
      stored: 'entry',
      reason: 'credential_host_not_allowed',
      custodyReads: 0,
    },
    {
      condition:
        "the request targets another connector's brokerage host that declares no bearer slot",
      request: { host: EXCHANGE_HOST, path: '/api/accounts' },
      stored: 'entry',
      reason: 'credential_host_not_allowed',
      custodyReads: 0,
    },
    {
      condition: 'the request carries an authorization header',
      request: { headers: { Authorization: 'Bearer caller-token' } },
      stored: 'entry',
      reason: 'request_invalid',
      custodyReads: 0,
    },
    {
      condition:
        "the request targets another connector's brokerage host that declares the same slot name",
      request: { host: OTHER_SWAP_HOST },
      stored: 'entry',
      reason: 'credential_host_not_allowed',
      custodyReads: 1,
    },
    {
      condition: 'the entry is bound to another slot of the same connector and rail',
      request: {},
      stored: 'other-slot',
      reason: 'credential_host_not_allowed',
      custodyReads: 1,
    },
    {
      condition: 'the entry is bound to another rail of the same connector',
      request: {},
      stored: 'other-rail',
      reason: 'credential_host_not_allowed',
      custodyReads: 1,
    },
    {
      condition: 'custody holds no entry under the handle',
      request: {},
      stored: null,
      reason: 'credential_unavailable',
      custodyReads: 1,
    },
    {
      condition: 'custody is unavailable',
      request: {},
      stored: 'unavailable',
      reason: 'credential_unavailable',
      custodyReads: 1,
    },
    {
      condition: "the caller already supplies the slot's header",
      request: { headers: { 'X-Api-Key': 'caller-chosen' } },
      stored: 'entry',
      reason: 'request_invalid',
      custodyReads: 1,
    },
    {
      condition: 'the stored value cannot be carried as a header value',
      request: {},
      stored: 'line-break',
      reason: 'request_invalid',
      custodyReads: 1,
    },
    {
      condition: 'the stored value is empty',
      request: {},
      stored: 'empty',
      reason: 'request_invalid',
      custodyReads: 1,
    },
  ])(
    'refuses with $reason before resolving or connecting, and leaves no trace of the key, when $condition',
    async ({ request, stored, reason, custodyReads }) => {
      const server = await startTlsServer(trusted, (_request, response) => {
        response.end('{}');
      });
      const key = bearerKey();
      const storedEntries: Readonly<Record<StoredBearerCase, StoredBearer>> = {
        entry: bearerEntry(key),
        'other-slot': bearerEntry(key, { ...swapDestination, slot: 'wallet' }),
        'other-rail': bearerEntry(key, { ...swapDestination, rail: 'paper_mode' }),
        unavailable: 'unavailable',
        'line-break': bearerEntry(`${key}\r\nx-injected: yes`),
        empty: bearerEntry(''),
      };
      const diagnostics: ProviderTransportDiagnostic[] = [];
      const { transport, resolver, reads } = bearerTransportFor(
        server.port,
        stored === null ? {} : { [BEARER_HANDLE]: storedEntries[stored] },
        diagnostics,
      );
      const sent = bearerRequest(request);

      const failure = await sendFailure(transport, sent);

      expect(failure).toBeInstanceOf(ProviderTransportNotSent);
      expect(failure).toMatchObject({ reason, host: railHost(sent) });
      expect(resolver.calls).toEqual([]);
      expect(server.connections()).toBe(0);
      expect(reads).toHaveLength(custodyReads);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatchObject({ outcome: reason, status: null });
      expectNoTrace(failure, key);
      expectNoTrace(diagnostics, key);
    },
  );

  it('refuses a redirect from the bound brokerage host as uncertain, follows nothing, and records no trace of the key', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.writeHead(302, { Location: `https://${OTHER_SWAP_HOST}/price/v3` });
      response.end();
    });
    const key = bearerKey();
    const diagnostics: ProviderTransportDiagnostic[] = [];
    const { transport, resolver } = bearerTransportFor(
      server.port,
      { [BEARER_HANDLE]: bearerEntry(key) },
      diagnostics,
    );

    const failure = await sendFailure(transport, bearerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportUncertain);
    expect(failure).toMatchObject({ reason: 'redirect_refused', host: CREDENTIAL_HOST });
    await server.connectionClosed;
    expect(server.connections()).toBe(1);
    expect(server.requests).toHaveLength(1);
    expect(resolver.calls).toEqual([CREDENTIAL_HOST]);
    expect(diagnostics).toEqual([
      matching.objectContaining({ outcome: 'redirect_refused', status: 302 }),
    ]);
    expectNoTrace(failure, key);
    expectNoTrace(diagnostics, key);
  });

  it('records a diagnostic for a delivered bearer request with the path template and no trace of the key', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const key = bearerKey();
    const diagnostics: ProviderTransportDiagnostic[] = [];
    const { transport } = bearerTransportFor(
      server.port,
      { [BEARER_HANDLE]: bearerEntry(key) },
      diagnostics,
    );

    const response = await sendSuccess(transport, bearerRequest());

    expect(diagnostics).toEqual([
      matching.objectContaining({
        host: CREDENTIAL_HOST,
        method: 'GET',
        pathTemplate: '/price/v3',
        status: 200,
        outcome: 'response',
      }),
    ]);
    expectNoTrace(diagnostics, key);
    expectNoTrace(response, key);
  });

  it("applies the matching host rule's declared response bound above one mebibyte and the default bound on the host's other rules", async () => {
    const server = await startTlsServer(trusted, (request, response) => {
      response.end(
        'a'.repeat(
          request.url.startsWith('/swap/v2/build/over') ? BUILD_BOUND_BYTES + 1 : BUILD_BOUND_BYTES,
        ),
      );
    });
    const { transport } = bearerTransportFor(server.port, {});

    const atBound = await sendSuccess(
      transport,
      providerRequest({ path: '/swap/v2/build', pathTemplate: '/swap/v2/build' }),
    );
    const overBound = await sendFailure(
      transport,
      providerRequest({ path: '/swap/v2/build/over', pathTemplate: '/swap/v2/build/over' }),
    );
    const otherFamily = await sendFailure(
      transport,
      providerRequest({ path: '/price/v3', pathTemplate: '/price/v3' }),
    );

    expect(atBound.body).toHaveLength(BUILD_BOUND_BYTES);
    expect(overBound).toBeInstanceOf(ProviderTransportUncertain);
    expect(overBound).toMatchObject({ reason: 'response_too_large' });
    expect(otherFamily).toBeInstanceOf(ProviderTransportUncertain);
    expect(otherFamily).toMatchObject({ reason: 'response_too_large' });
  });
});

describe('provider HTTP transport adapter without a bearer reader', () => {
  it('refuses an opaque bearer request with credential_unavailable before resolving or connecting', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const resolver = recordingResolver({ [CREDENTIAL_HOST]: loopback(server.port) });
    const transport = makeProviderHttpTransport({
      hostRules: bearerHostRules,
      resolveHost: resolver.resolveHost,
      trustRoots: [trusted.certificatePem],
    });

    const failure = await sendFailure(transport, bearerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'credential_unavailable', host: CREDENTIAL_HOST });
    expect(resolver.calls).toEqual([]);
    expect(server.connections()).toBe(0);
  });
});

describe('provider HTTP transport adapter with overlapping path prefixes on one host', () => {
  it('applies the response bound of the rule with the longest matching path prefix', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('a'.repeat(BUILD_BOUND_BYTES));
    });
    const resolver = recordingResolver({ [CREDENTIAL_HOST]: loopback(server.port) });
    const transport = makeProviderHttpTransport({
      hostRules: [
        { ...swapBrokerageRule(''), bearerHeaders: [] },
        { ...swapBrokerageRule('/swap/v2/build'), maximumResponseBytes: BUILD_BOUND_BYTES },
      ],
      resolveHost: resolver.resolveHost,
      trustRoots: [trusted.certificatePem],
    });

    const specific = await sendSuccess(
      transport,
      providerRequest({ path: '/swap/v2/build', pathTemplate: '/swap/v2/build' }),
    );
    const general = await sendFailure(
      transport,
      providerRequest({ path: '/tokens/v2/search', pathTemplate: '/tokens/v2/search' }),
    );

    expect(specific.body).toHaveLength(BUILD_BOUND_BYTES);
    expect(general).toBeInstanceOf(ProviderTransportUncertain);
    expect(general).toMatchObject({ reason: 'response_too_large' });
  });
});

describe('provider HTTP transport adapter with a caller-signed request', () => {
  it('refuses a caller-signed request with credential_host_not_allowed when the only matching rule is not a brokerage rule, even if it allows credentials', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const resolver = recordingResolver({ [CREDENTIAL_HOST]: loopback(server.port) });
    const transport = makeProviderHttpTransport({
      hostRules: [
        {
          connectorId: SWAP_CONNECTOR,
          rail: 'live_rail',
          host: CREDENTIAL_HOST,
          pathPrefix: '/rpc',
          role: 'chain_rpc',
          credentials: 'allowed',
          bearerHeaders: [],
        },
      ],
      resolveHost: resolver.resolveHost,
      trustRoots: [trusted.certificatePem],
    });

    const failure = await sendFailure(
      transport,
      providerRequest({
        path: '/rpc',
        credential: { kind: 'caller_signed' },
        headers: { Authorization: 'Bearer provider-token' },
      }),
    );

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'credential_host_not_allowed', host: CREDENTIAL_HOST });
    expect(resolver.calls).toEqual([]);
    expect(server.connections()).toBe(0);
  });
});

const TELEGRAM_HOST = 'api.telegram.org';
const TELEGRAM_HANDLE = `mcr_${'4'.repeat(32)}`;
const TELEGRAM_LONG_POLL_TIMEOUT_MILLISECONDS = 35_000;

const derLength = (length: number): number[] =>
  length < 0x80 ? [length] : length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff];

const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag, ...derLength(body.length)]), body]);
};

const derUtcTime = (date: Date): Buffer =>
  der(0x17, Buffer.from(`${date.toISOString().slice(2, 19).replace(/[-T:]/gu, '')}Z`, 'ascii'));

const selfSignedIdentity = (dnsName: string): TlsIdentity => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdsaWithSha256 = der(
    0x30,
    der(0x06, Buffer.from([0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2])),
  );
  const name = der(
    0x30,
    der(0x31, der(0x30, der(0x06, Buffer.from([0x55, 4, 3])), der(0x0c, Buffer.from(dnsName)))),
  );
  const subjectAlternativeName = der(
    0x30,
    der(0x06, Buffer.from([0x55, 0x1d, 0x11])),
    der(0x04, der(0x30, der(0x82, Buffer.from(dnsName, 'ascii')))),
  );
  const tbsCertificate = der(
    0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    ecdsaWithSha256,
    name,
    der(
      0x30,
      derUtcTime(new Date(systemNow() - DAY_MILLISECONDS)),
      derUtcTime(new Date(systemNow() + DAY_MILLISECONDS)),
    ),
    name,
    pair.publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, der(0x30, subjectAlternativeName)),
  );
  const signature = sign('sha256', tbsCertificate, pair.privateKey);
  return {
    certificatePem: pemCertificate(
      der(0x30, tbsCertificate, ecdsaWithSha256, der(0x03, Buffer.from([0]), signature)),
    ),
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
};

const botToken = (): string =>
  `${randomInt(100_000_000, 999_999_999)}:AA${randomBytes(33).toString('base64url').slice(0, 33)}`;

const telegramEntry = (value: string): ProtectedBearerEntry => ({
  kind: 'opaque_bearer',
  value,
  destination: { kind: 'telegram' },
});

const telegramRequest = (overrides: DestinationOverrides = {}): ProviderHttpRequest => ({
  destination: { kind: 'telegram' },
  method: 'POST',
  path: '/getUpdates',
  pathTemplate: '/getUpdates',
  query: [],
  headers: { 'content-type': 'application/json' },
  body: '{"timeout":30,"allowed_updates":["message","callback_query"]}',
  timeoutMilliseconds: TELEGRAM_LONG_POLL_TIMEOUT_MILLISECONDS,
  credential: { kind: 'opaque_bearer', handle: TELEGRAM_HANDLE },
  ...overrides,
});

let telegramIdentity: TlsIdentity;

beforeAll(() => {
  telegramIdentity = selfSignedIdentity(TELEGRAM_HOST);
});

const telegramTransportFor = (
  port: number,
  entries: Readonly<Record<string, StoredBearer>>,
  diagnostics: ProviderTransportDiagnostic[] = [],
) => {
  const resolver = recordingResolver({ [TELEGRAM_HOST]: loopback(port) });
  const bearer = recordingBearerReader(entries);
  const transport = makeProviderHttpTransport({
    hostRules: [],
    bearerReader: bearer.reader,
    resolveHost: resolver.resolveHost,
    trustRoots: [telegramIdentity.certificatePem],
    onDiagnostic: (diagnostic) => {
      diagnostics.push(diagnostic);
    },
  });
  return { transport, resolver, reads: bearer.reads };
};

const expectNoTokenOrUrl = (value: unknown, token: string): void => {
  const rendered = `${inspect(value, { depth: null, showHidden: true })}\n${JSON.stringify(value) ?? ''}`;
  expect(rendered).not.toContain(token);
  expect(rendered).not.toContain(token.split(':')[1]);
  expect(rendered).not.toContain('/bot');
  expect(rendered).not.toContain('https://');
};

describe('provider HTTP transport adapter with the telegram destination', () => {
  it('sends to api.telegram.org with the bound token in the /bot<token>/ path segment, read once from messaging-credential custody, with no host rule and no token in headers or diagnostics', async () => {
    const server = await startTlsServer(telegramIdentity, (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{"ok":true,"result":[]}');
    });
    const token = botToken();
    const diagnostics: ProviderTransportDiagnostic[] = [];
    const { transport, resolver, reads } = telegramTransportFor(
      server.port,
      { [TELEGRAM_HANDLE]: telegramEntry(token) },
      diagnostics,
    );

    const response = await sendSuccess(transport, telegramRequest());

    expect(response).toMatchObject({ status: 200, body: '{"ok":true,"result":[]}' });
    expect(resolver.calls).toEqual([TELEGRAM_HOST]);
    expect(reads).toEqual([{ purpose: 'messaging-credential', handle: TELEGRAM_HANDLE }]);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.method).toBe('POST');
    expect(server.requests[0]!.url).toBe(`/bot${token}/getUpdates`);
    expect(server.requests[0]!.headers.host).toBe(TELEGRAM_HOST);
    expect(server.requests[0]!.headers.authorization).toBeUndefined();
    expect(JSON.stringify(server.requests[0]!.headers)).not.toContain(token);
    expect(server.requests[0]!.body).toBe(telegramRequest().body);
    expect(diagnostics).toEqual([
      {
        host: TELEGRAM_HOST,
        method: 'POST',
        pathTemplate: '/getUpdates',
        status: 200,
        outcome: 'response',
        latencyMilliseconds: matching.any(Number),
      },
    ]);
    expectNoTokenOrUrl(diagnostics, token);
  });

  it.each<{
    readonly condition: string;
    readonly request: DestinationOverrides;
    readonly stored: StoredBearer | 'none' | ((token: string) => StoredBearer);
    readonly reason: ProviderTransportNotSent['reason'];
    readonly custodyReads: number;
  }>([
    {
      condition: 'the path does not start with a slash',
      request: { path: 'getUpdates' },
      stored: telegramEntry,
      reason: 'request_invalid',
      custodyReads: 0,
    },
    {
      condition: 'the request carries no credential',
      request: { credential: { kind: 'none' } },
      stored: telegramEntry,
      reason: 'request_invalid',
      custodyReads: 0,
    },
    {
      condition: 'the request is caller-signed',
      request: { credential: { kind: 'caller_signed' } },
      stored: telegramEntry,
      reason: 'credential_host_not_allowed',
      custodyReads: 0,
    },
    {
      condition: 'the request carries an authorization header',
      request: { headers: { Authorization: 'Bearer other' } },
      stored: telegramEntry,
      reason: 'request_invalid',
      custodyReads: 0,
    },
    {
      condition: 'custody holds no entry under the handle',
      request: {},
      stored: 'none',
      reason: 'credential_unavailable',
      custodyReads: 1,
    },
    {
      condition: 'custody is unavailable',
      request: {},
      stored: 'unavailable',
      reason: 'credential_unavailable',
      custodyReads: 1,
    },
    {
      condition: 'the entry is bound to a connector rail',
      request: {},
      stored: (token) => bearerEntry(token),
      reason: 'credential_host_not_allowed',
      custodyReads: 1,
    },
    {
      condition: 'the token carries a slash that would change the path',
      request: {},
      stored: (token) => telegramEntry(`${token}/../botother`),
      reason: 'request_invalid',
      custodyReads: 1,
    },
    {
      condition: 'the token carries a query marker',
      request: {},
      stored: (token) => telegramEntry(`${token}?x=1`),
      reason: 'request_invalid',
      custodyReads: 1,
    },
    {
      condition: 'the token has no colon after the bot ID',
      request: {},
      stored: (token) => telegramEntry(token.replace(':', '')),
      reason: 'request_invalid',
      custodyReads: 1,
    },
    {
      condition: 'the token is empty',
      request: {},
      stored: () => telegramEntry(''),
      reason: 'request_invalid',
      custodyReads: 1,
    },
  ])(
    'refuses with $reason before resolving or connecting when $condition, after $custodyReads custody reads',
    async ({ request, stored, reason, custodyReads }) => {
      const server = await startTlsServer(telegramIdentity, (_request, response) => {
        response.end('{}');
      });
      const token = botToken();
      const entry = typeof stored === 'function' ? stored(token) : stored;
      const diagnostics: ProviderTransportDiagnostic[] = [];
      const { transport, resolver, reads } = telegramTransportFor(
        server.port,
        entry === 'none' ? {} : { [TELEGRAM_HANDLE]: entry },
        diagnostics,
      );

      const failure = await sendFailure(transport, telegramRequest(request));

      expect(failure).toBeInstanceOf(ProviderTransportNotSent);
      expect(failure).toMatchObject({ reason, host: TELEGRAM_HOST });
      expect(resolver.calls).toEqual([]);
      expect(server.connections()).toBe(0);
      expect(reads).toHaveLength(custodyReads);
      expect(diagnostics).toMatchObject([{ host: TELEGRAM_HOST, outcome: reason }]);
      expectNoTokenOrUrl([failure, diagnostics], token);
    },
  );

  it('refuses with credential_unavailable and reads nothing when the transport has no bearer reader', async () => {
    const server = await startTlsServer(telegramIdentity, (_request, response) => {
      response.end('{}');
    });
    const resolver = recordingResolver({ [TELEGRAM_HOST]: loopback(server.port) });
    const transport = makeProviderHttpTransport({
      hostRules: [],
      resolveHost: resolver.resolveHost,
      trustRoots: [telegramIdentity.certificatePem],
    });

    const failure = await sendFailure(transport, telegramRequest());

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'credential_unavailable', host: TELEGRAM_HOST });
    expect(resolver.calls).toEqual([]);
    expect(server.connections()).toBe(0);
  });

  it('reaches only api.telegram.org when host rules list other hosts, including one that claims a Telegram path', async () => {
    const server = await startTlsServer(telegramIdentity, (_request, response) => {
      response.end('{"ok":true,"result":[]}');
    });
    const token = botToken();
    const resolver = recordingResolver({
      [TELEGRAM_HOST]: loopback(server.port),
      [CREDENTIAL_HOST]: loopback(server.port),
    });
    const transport = makeProviderHttpTransport({
      hostRules: [
        {
          connectorId: 'telegram-lookalike',
          rail: 'live_rail',
          host: CREDENTIAL_HOST,
          pathPrefix: '/bot',
          role: 'brokerage',
          credentials: 'allowed',
          bearerHeaders: [{ slot: 'bot_token', name: 'x-bot-token' }],
        },
      ],
      bearerReader: recordingBearerReader({ [TELEGRAM_HANDLE]: telegramEntry(token) }).reader,
      resolveHost: resolver.resolveHost,
      trustRoots: [telegramIdentity.certificatePem],
    });

    await sendSuccess(transport, telegramRequest());

    expect(resolver.calls).toEqual([TELEGRAM_HOST]);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.headers.host).toBe(TELEGRAM_HOST);
    expect(server.requests[0]!.headers['x-bot-token']).toBeUndefined();
  });

  it('stops with a fixed-message defect that holds no token and sends nothing when a telegram request names a provider-credential handle', async () => {
    const server = await startTlsServer(telegramIdentity, (_request, response) => {
      response.end('{}');
    });
    const token = botToken();
    const values = new Map<string, string>();
    const store: ProtectedSecretValueStore = {
      get: (secretRef) => Effect.succeed(values.get(secretRef) ?? null),
      set: (secretRef, value) => Effect.sync(() => void values.set(secretRef, value)),
      remove: (secretRef) => Effect.sync(() => values.delete(secretRef)),
    };
    const custody = createProtectedSecretCustodyResource(store);
    await Effect.runPromise(
      custody.importBearer({
        purpose: 'provider-credential',
        handle: BEARER_HANDLE,
        value: token,
        destination: { kind: 'telegram' },
      }),
    );
    const resolver = recordingResolver({ [TELEGRAM_HOST]: loopback(server.port) });
    const transport = makeProviderHttpTransport({
      hostRules: [],
      bearerReader: custody,
      resolveHost: resolver.resolveHost,
      trustRoots: [telegramIdentity.certificatePem],
    });

    const exit = await Effect.runPromiseExit(
      transport.send(
        telegramRequest({ credential: { kind: 'opaque_bearer', handle: BEARER_HANDLE } }),
      ),
    );

    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    if (!Exit.isFailure(exit)) return;
    expect(Cause.squash(exit.cause)).toMatchObject({
      message: 'protected secret handle is malformed',
    });
    expectNoTokenOrUrl([Cause.squash(exit.cause), Cause.pretty(exit.cause)], token);
    expect(resolver.calls).toEqual([]);
    expect(server.connections()).toBe(0);
  });

  it('never inserts a telegram-bound token into a connector-rail request for another host, even on a brokerage rule that carries bearers', async () => {
    const server = await startTlsServer(trusted, (_request, response) => {
      response.end('{}');
    });
    const token = botToken();
    const diagnostics: ProviderTransportDiagnostic[] = [];
    const { transport, resolver, reads } = bearerTransportFor(
      server.port,
      { [BEARER_HANDLE]: telegramEntry(token) },
      diagnostics,
    );

    const failure = await sendFailure(transport, bearerRequest());

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({
      reason: 'credential_host_not_allowed',
      host: CREDENTIAL_HOST,
    });
    expect(reads).toEqual([{ purpose: 'provider-credential', handle: BEARER_HANDLE }]);
    expect(resolver.calls).toEqual([]);
    expect(server.connections()).toBe(0);
    expectNoTokenOrUrl([failure, diagnostics], token);
  });

  it('reports a plain HTTP server at the Telegram address as not sent and sends it no request line or token', async () => {
    const received: Buffer[] = [];
    const tcp = await startTcpServer((socket) => {
      socket.on('data', (chunk: Buffer) => {
        received.push(chunk);
        socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
      });
    });
    const token = botToken();
    const { transport } = telegramTransportFor(tcp.port, {
      [TELEGRAM_HANDLE]: telegramEntry(token),
    });

    const failure = await sendFailure(transport, telegramRequest());
    await tcp.closed;

    expect(failure).toBeInstanceOf(ProviderTransportNotSent);
    expect(failure).toMatchObject({ reason: 'tls', host: TELEGRAM_HOST });
    const bytes = Buffer.concat(received);
    expect(bytes[0]).toBe(0x16);
    expect(bytes.toString('latin1')).not.toContain(token);
    expect(bytes.toString('latin1')).not.toContain('/bot');
  });

  it('returns a long-poll response that arrives after the default timeout when the request sets a longer timeout', async () => {
    const answerDelayMilliseconds = PROVIDER_REQUEST_TIMEOUT_DEFAULT_MILLISECONDS + 500;
    const server = await startTlsServer(telegramIdentity, (_request, response) => {
      setTimeout(() => {
        response.end('{"ok":true,"result":[]}');
      }, answerDelayMilliseconds);
    });
    const { transport } = telegramTransportFor(server.port, {
      [TELEGRAM_HANDLE]: telegramEntry(botToken()),
    });
    const started = performance.now();

    const response = await sendSuccess(transport, telegramRequest());

    expect(response).toMatchObject({ status: 200, body: '{"ok":true,"result":[]}' });
    expect(performance.now() - started).toBeGreaterThanOrEqual(answerDelayMilliseconds);
  });

  it.each<{
    readonly failureCase: string;
    readonly start: (
      token: string,
    ) => Promise<{ readonly port: number; readonly trustRoot: string }>;
    readonly request: DestinationOverrides;
    readonly expected: ProviderTransportNotSent | ProviderTransportUncertain;
  }>([
    {
      failureCase: 'a connect failure',
      start: async () => ({
        port: await unusedLoopbackPort(),
        trustRoot: telegramIdentity.certificatePem,
      }),
      request: {},
      expected: new ProviderTransportNotSent({ reason: 'connect', host: TELEGRAM_HOST }),
    },
    {
      failureCase: 'a TLS failure',
      start: async () => {
        const server = await startTlsServer(
          selfSignedIdentity(TELEGRAM_HOST),
          (_request, response) => {
            response.end('{}');
          },
        );
        return { port: server.port, trustRoot: telegramIdentity.certificatePem };
      },
      request: {},
      expected: new ProviderTransportNotSent({ reason: 'tls', host: TELEGRAM_HOST }),
    },
    {
      failureCase: 'a timeout',
      start: async () => {
        const server = await startTlsServer(telegramIdentity, () => undefined);
        return { port: server.port, trustRoot: telegramIdentity.certificatePem };
      },
      request: { timeoutMilliseconds: 300 },
      expected: new ProviderTransportUncertain({ reason: 'timeout', host: TELEGRAM_HOST }),
    },
    {
      failureCase: 'a 3xx redirect',
      start: async (token) => {
        const server = await startTlsServer(telegramIdentity, (request, response) => {
          response.writeHead(302, {
            Location: `https://elsewhere.example${request.url}?echo=${token}`,
          });
          response.end();
        });
        return { port: server.port, trustRoot: telegramIdentity.certificatePem };
      },
      request: {},
      expected: new ProviderTransportUncertain({ reason: 'redirect_refused', host: TELEGRAM_HOST }),
    },
    {
      failureCase: 'an oversized response',
      start: async (token) => {
        const server = await startTlsServer(telegramIdentity, (request, response) => {
          response.end(`${request.url}${token}`.repeat(30_000));
        });
        return { port: server.port, trustRoot: telegramIdentity.certificatePem };
      },
      request: {},
      expected: new ProviderTransportUncertain({
        reason: 'response_too_large',
        host: TELEGRAM_HOST,
      }),
    },
  ])(
    'reports $failureCase as a typed failure whose error, message, stack, cause, and diagnostic hold neither the request URL nor the token',
    async ({ start, request, expected }) => {
      const token = botToken();
      const { port, trustRoot } = await start(token);
      const diagnostics: ProviderTransportDiagnostic[] = [];
      const transport = makeProviderHttpTransport({
        hostRules: [],
        bearerReader: recordingBearerReader({ [TELEGRAM_HANDLE]: telegramEntry(token) }).reader,
        resolveHost: recordingResolver({ [TELEGRAM_HOST]: loopback(port) }).resolveHost,
        trustRoots: [trustRoot],
        onDiagnostic: (diagnostic) => {
          diagnostics.push(diagnostic);
        },
      });

      const exit = await Effect.runPromiseExit(transport.send(telegramRequest(request)));

      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) return;
      expect(Cause.hasDies(exit.cause)).toBe(false);
      const failure = Cause.squash(exit.cause);
      expect(failure).toEqual(expected);
      expect(diagnostics).toMatchObject([
        { host: TELEGRAM_HOST, pathTemplate: '/getUpdates', outcome: expected.reason },
      ]);
      if (!(failure instanceof Error)) throw new Error('expected the failure to be an Error');
      const error = failure;
      expectNoTokenOrUrl(
        [failure, error.message, error.stack, error.cause, Cause.pretty(exit.cause), diagnostics],
        token,
      );
    },
  );
});
