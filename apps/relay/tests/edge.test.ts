import { EventEmitter } from 'node:events';
import { IncomingMessage, maxHeaderSize } from 'node:http';
import { Socket } from 'node:net';

import { RELAY_PATH } from '@stendar/relay-protocol';
import { describe, expect, it, onTestFinished } from 'vitest';

import { connectionLimits } from '../src/connection-limits.js';
import { parseRelayConfig, systemClock } from '../src/index.js';
import {
  pairing,
  rawExchange,
  requestPage,
  startTestRelay,
  testEdgeHeader,
  testEdgeSecret,
  upgradeRequest,
} from './relay-harness.js';

const httpRequest = ({
  method,
  target,
  headers = [],
}: {
  readonly method: string;
  readonly target: string;
  readonly headers?: readonly string[];
}): string =>
  [
    `${method} ${target} HTTP/1.1`,
    'Host: relay.test',
    'Connection: close',
    ...headers,
    '',
    '',
  ].join('\r\n');

const pageRequest = (...headers: string[]): string =>
  httpRequest({ method: 'GET', target: '/', headers });

const status = (response: string): number => Number(response.split(' ', 2)[1]);
const body = (response: string): string => response.slice(response.indexOf('\r\n\r\n') + 4);
const headerValue = (response: string, name: string): string | undefined =>
  response
    .slice(0, response.indexOf('\r\n\r\n'))
    .split('\r\n')
    .find((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))
    ?.slice(name.length + 1)
    .trim();
const wrongEdgeHeader = 'x-relay-edge-secret: wrong-fixture-value';
const manyHeaders = Array.from({ length: 1_050 }, () => 'x: y');

describe('the relay edge', () => {
  it.each([
    { name: 'missing', value: undefined },
    { name: 'blank', value: ' ' },
  ])('refuses to listen with $name edge configuration', async ({ value }) => {
    await expect(startTestRelay({ env: { RELAY_EDGE_SECRET: value } })).rejects.toThrow(
      'RELAY_EDGE_SECRET',
    );
  });

  it('routes requests and opens a WebSocket mailbox with the configured edge header', async () => {
    const fixture = await startTestRelay();
    expect(await requestPage(fixture.relay.port, '/')).toMatchObject({ status: 404 });
    const { runtime } = await pairing();
    const peer = await fixture.connectFor(runtime);
    expect(await peer.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });
  });

  it('validates a configured edge header at the end of a byte-bounded request', async () => {
    const { relay } = await startTestRelay();
    expect(status(await rawExchange(relay.port, pageRequest(...manyHeaders, testEdgeHeader)))).toBe(
      404,
    );
  });

  it('rejects duplicate edge headers throughout a byte-bounded request or upgrade', async () => {
    const { relay } = await startTestRelay();
    const headers = [testEdgeHeader, ...manyHeaders, testEdgeHeader];
    expect(status(await rawExchange(relay.port, pageRequest(...headers)))).toBe(403);
    expect(status(await rawExchange(relay.port, upgradeRequest(RELAY_PATH, {}, headers)))).toBe(
      403,
    );
  });

  it('retains the HTTP parser byte limit', async () => {
    const { relay } = await startTestRelay();
    const oversized = `x: ${'y'.repeat(maxHeaderSize)}`;
    expect(status(await rawExchange(relay.port, pageRequest(testEdgeHeader, oversized)))).toBe(431);
  });

  it.each([
    { name: 'missing', headers: [] },
    { name: 'incorrect', headers: [wrongEdgeHeader] },
    { name: 'repeated', headers: [testEdgeHeader, testEdgeHeader] },
  ])('returns 403 for a $name edge header on HTTP and WebSocket requests', async ({ headers }) => {
    const { relay } = await startTestRelay();
    const upgrade = upgradeRequest(RELAY_PATH, {}, headers);
    expect(status(await rawExchange(relay.port, pageRequest(...headers)))).toBe(403);
    expect(status(await rawExchange(relay.port, upgrade))).toBe(403);
  });

  it.each(['Expect: 100-continue', 'Expect: fixture'])(
    'checks the edge before answering an HTTP request with %s',
    async (expectation) => {
      const { relay } = await startTestRelay();
      expect(status(await rawExchange(relay.port, pageRequest(expectation)))).toBe(403);
    },
  );

  it('returns 403 for a CONNECT request without the edge header', async () => {
    const { relay } = await startTestRelay();
    expect(
      status(
        await rawExchange(relay.port, 'CONNECT relay.test:80 HTTP/1.1\r\nHost: relay.test\r\n\r\n'),
      ),
    ).toBe(403);
  });

  it('validates the edge before a trusted proxy can charge the forwarded client limit', async () => {
    const { relay, connect } = await startTestRelay({
      env: {
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '1',
      },
    });
    const headers = { 'X-Forwarded-For': '192.0.2.8' };
    const forwarded = 'X-Forwarded-For: 192.0.2.8';

    expect(status(await rawExchange(relay.port, pageRequest(forwarded)))).toBe(403);
    expect(status(await rawExchange(relay.port, upgradeRequest(RELAY_PATH, headers, [])))).toBe(
      403,
    );
    await connect(headers);
    expect((await requestPage(relay.port, '/', { headers })).status).toBe(429);
    expect(
      (await requestPage(relay.port, '/', { headers: { 'X-Forwarded-For': '192.0.2.9' } })).status,
    ).toBe(404);
  });

  it.each([
    { name: 'an IPv6 zone', hop: 'fe80::1%fixture' },
    { name: 'non-HTTP whitespace', hop: '\u00a0192.0.2.9' },
  ])('uses the proxy address when the nearest forwarded hop contains $name', async ({ hop }) => {
    const { relay } = await startTestRelay({
      env: {
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '1',
      },
    });
    expect(
      (
        await requestPage(relay.port, '/', {
          headers: { 'X-Forwarded-For': `192.0.2.8, ${hop}` },
        })
      ).status,
    ).toBe(404);
    expect((await requestPage(relay.port, '/')).status).toBe(429);
  });
});

describe('the relay health check', () => {
  it('answers a plain GET on /health with 200 and a fixed body without the edge header', async () => {
    const { relay } = await startTestRelay();
    const response = await rawExchange(
      relay.port,
      httpRequest({ method: 'GET', target: '/health' }),
    );
    expect(status(response)).toBe(200);
    expect(headerValue(response, 'Content-Type')).toBe('text/plain; charset=utf-8');
    expect(body(response)).toBe('ok\n');
  });

  it('answers a plain HEAD on /health with the GET status, type and length and no body', async () => {
    const { relay } = await startTestRelay();
    const response = await rawExchange(
      relay.port,
      httpRequest({ method: 'HEAD', target: '/health' }),
    );
    expect(status(response)).toBe(200);
    expect(headerValue(response, 'Content-Type')).toBe('text/plain; charset=utf-8');
    expect(headerValue(response, 'Content-Length')).toBe('3');
    expect(body(response)).toBe('');
  });

  it('closes the connection after a health check that asked to keep it open', async () => {
    const { relay } = await startTestRelay();
    const response = await rawExchange(
      relay.port,
      'GET /health HTTP/1.1\r\nHost: relay.test\r\nConnection: keep-alive\r\n\r\n',
    );
    expect(status(response)).toBe(200);
    expect(headerValue(response, 'Connection')).toBe('close');
  });

  it.each([
    { name: 'a trailing slash', method: 'GET', target: '/health/', headers: [], sentBody: '' },
    { name: 'a query', method: 'GET', target: '/health?probe=1', headers: [], sentBody: '' },
    {
      name: 'an absolute target',
      method: 'GET',
      target: 'http://relay.test/health',
      headers: [],
      sentBody: '',
    },
    {
      name: 'another method',
      method: 'POST',
      target: '/health',
      headers: ['Content-Length: 0'],
      sentBody: '',
    },
    {
      name: 'a request body',
      method: 'GET',
      target: '/health',
      headers: ['Content-Length: 2'],
      sentBody: 'hi',
    },
    {
      name: 'a chunked request body',
      method: 'GET',
      target: '/health',
      headers: ['Transfer-Encoding: chunked'],
      sentBody: '2\r\nhi\r\n0\r\n\r\n',
    },
    {
      name: 'an expectation',
      method: 'GET',
      target: '/health',
      headers: ['Expect: 100-continue'],
      sentBody: '',
    },
    {
      name: 'an Upgrade header',
      method: 'GET',
      target: '/health',
      headers: ['Upgrade: websocket'],
      sentBody: '',
    },
  ])(
    'keeps the edge check on a /health request with $name',
    async ({ method, target, headers, sentBody }) => {
      const { relay } = await startTestRelay();
      for (const edge of [[], [wrongEdgeHeader]]) {
        const request = httpRequest({ method, target, headers: [...headers, ...edge] });
        expect(status(await rawExchange(relay.port, `${request}${sentBody}`))).toBe(403);
      }
    },
  );

  it('keeps the edge check on a WebSocket upgrade to /health', async () => {
    const { relay } = await startTestRelay();
    expect(status(await rawExchange(relay.port, upgradeRequest('/health', {}, [])))).toBe(403);
    expect(
      status(await rawExchange(relay.port, upgradeRequest('/health', {}, [wrongEdgeHeader]))),
    ).toBe(403);
  });

  it('answers health checks from a trusted proxy without charging the forwarded client address', async () => {
    const { relay } = await startTestRelay({
      env: {
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '1',
      },
    });
    const check = httpRequest({
      method: 'GET',
      target: '/health',
      headers: ['X-Forwarded-For: 192.0.2.8'],
    });
    expect(status(await rawExchange(relay.port, check))).toBe(200);
    expect(status(await rawExchange(relay.port, check))).toBe(200);
    const page = await requestPage(relay.port, '/', {
      headers: { 'X-Forwarded-For': '192.0.2.8' },
    });
    expect(page.status).toBe(404);
  });
});

describe('forwarded address selection', () => {
  const proxyLimits = {
    STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1, 192.0.2.50',
    STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '1',
  };

  it('leaves earlier header fields unread after finding the first unlisted address', () => {
    const socket = new Socket();
    Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
    const request = new IncomingMessage(socket);
    const fields = ['198.51.100.7', '192.0.2.8'];
    let earlierReads = 0;
    Object.defineProperty(fields, '0', {
      get: () => {
        earlierReads += 1;
        return '198.51.100.7';
      },
    });
    request.headersDistinct['x-forwarded-for'] = fields;
    Object.defineProperty(request.headers, 'x-forwarded-for', { get: () => fields.join(',') });
    const { limits, trustedProxies } = parseRelayConfig({
      ...proxyLimits,
      RELAY_EDGE_SECRET: testEdgeSecret,
    });
    const limiter = connectionLimits({ limits, trustedProxies, clock: systemClock });
    const response = new EventEmitter();
    onTestFinished(() => {
      response.emit('close');
      limiter.stop();
      socket.destroy();
    });

    expect(limiter.admitRequest(request, response)).toBe(true);
    expect(earlierReads).toBe(0);
  });

  it('walks repeated header fields from nearest to farthest and accepts space and tab around a hop', async () => {
    const { relay } = await startTestRelay({ env: proxyLimits });
    const request = pageRequest(
      testEdgeHeader,
      'X-Forwarded-For: 198.51.100.7, \t192.0.2.8\t',
      'X-Forwarded-For: 192.0.2.50',
    );
    expect(status(await rawExchange(relay.port, request))).toBe(404);
    const repeat = await requestPage(relay.port, '/', {
      headers: { 'X-Forwarded-For': '192.0.2.8' },
    });
    expect(repeat.status).toBe(429);
  });

  it('keeps the last trusted address when an empty hop interrupts the chain', async () => {
    const { relay } = await startTestRelay({ env: proxyLimits });
    const request = pageRequest(testEdgeHeader, 'X-Forwarded-For: 192.0.2.8, , 192.0.2.50');
    expect(status(await rawExchange(relay.port, request))).toBe(404);
    const proxy = await requestPage(relay.port, '/', {
      headers: { 'X-Forwarded-For': '192.0.2.50' },
    });
    expect(proxy.status).toBe(429);
    const client = await requestPage(relay.port, '/', {
      headers: { 'X-Forwarded-For': '192.0.2.8' },
    });
    expect(client.status).toBe(404);
  });
});
