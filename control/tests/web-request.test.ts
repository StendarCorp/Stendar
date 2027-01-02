import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  createServer as createHttpServer,
  type IncomingHttpHeaders,
  type RequestListener,
  type Server,
} from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { matching } from '../../tests/matchers.js';
import { webRequest, WebResponseTooLarge } from '../src/resources/web-request.js';

interface Identity {
  readonly cert: string;
  readonly key: string;
}

interface Received {
  readonly path: string | undefined;
  readonly headers: IncomingHttpHeaders;
}

const address = '127.0.0.1';
const directory = mkdtempSync(join(tmpdir(), 'web-request-'));
const servers: Server[] = [];
let known: Identity;
let unknown: Identity;
let elsewhere: Identity;

const identity = (name: string, host: string): Identity => {
  const certificate = join(directory, `${name}.crt`);
  const key = join(directory, `${name}.key`);
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
      ...['-days', '2', '-subj', `/CN=${name}`, '-addext', `subjectAltName=${host}`],
      ...['-keyout', key, '-out', certificate],
    ],
    { stdio: 'ignore' },
  );
  return { cert: readFileSync(certificate, 'utf8'), key: readFileSync(key, 'utf8') };
};

beforeAll(() => {
  known = identity('known', `IP:${address}`);
  unknown = identity('unknown', `IP:${address}`);
  elsewhere = identity('elsewhere', 'DNS:elsewhere.test');
});

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        }),
    ),
  );
});

afterAll(() => rmSync(directory, { recursive: true, force: true }));

const serve = async (answer: RequestListener, served: Identity | 'http' = known) => {
  const received: Received[] = [];
  const listener: RequestListener = (request, response) => {
    received.push({ path: request.url, headers: request.headers });
    answer(request, response);
  };
  const server = served === 'http' ? createHttpServer(listener) : createServer(served, listener);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, address, resolve);
  });
  const { port } = server.address() as AddressInfo;
  return { received, origin: `${served === 'http' ? 'http' : 'https'}://${address}:${port}` };
};

const ask = (url: string, options: Partial<Parameters<typeof webRequest>[1]> = {}) =>
  webRequest(url, {
    maximumBytes: 1_000,
    signal: AbortSignal.timeout(10_000),
    trustRoots: [known.cert],
    ...options,
  });

const failure = (code: string) => ({ name: 'TypeError', cause: { code } });
const redirectRefused = {
  name: 'TypeError',
  cause: { message: matching.stringContaining('redirect') },
};

describe('web request', () => {
  it('returns the status, headers and body of the answer and sends the given headers', async () => {
    const { origin, received } = await serve((_request, response) => {
      response.writeHead(203, { 'content-type': 'application/json' }).end('{"keys":[1]}');
    });

    const response = await ask(`${origin}/keys?team=a`, {
      headers: { accept: 'application/json' },
    });

    expect(response.status).toBe(203);
    expect(response.headers.get('content-type')).toBe('application/json');
    await expect(response.json()).resolves.toEqual({ keys: [1] });
    expect(received).toMatchObject([
      { path: '/keys?team=a', headers: { accept: 'application/json', 'user-agent': 'node' } },
    ]);
  });

  it.each([
    [204, ''],
    [304, ''],
    [404, 'x'.repeat(1_001)],
  ])('returns an answer with status %i without a body', async (status, body) => {
    const { origin } = await serve((_request, response) => {
      response.writeHead(status).end(body);
    });

    const response = await ask(origin);

    expect(response.status).toBe(status);
    await expect(response.text()).resolves.toBe('');
  });

  it('sends nothing to a server whose certificate is not trusted', async () => {
    const { origin, received } = await serve((_request, response) => {
      response.end('{}');
    }, unknown);

    await expect(ask(origin)).rejects.toMatchObject(failure('DEPTH_ZERO_SELF_SIGNED_CERT'));
    expect(received).toEqual([]);
  });

  it('sends nothing to a server whose certificate names another host', async () => {
    const { origin, received } = await serve((_request, response) => {
      response.end('{}');
    }, elsewhere);

    await expect(ask(origin, { trustRoots: [elsewhere.cert] })).rejects.toMatchObject(
      failure('ERR_TLS_CERT_ALTNAME_INVALID'),
    );
    expect(received).toEqual([]);
  });

  it('sends nothing over http: unless the caller allows it', async () => {
    const { origin, received } = await serve((_request, response) => {
      response.end('contents');
    }, 'http');

    await expect(ask(origin)).rejects.toMatchObject(failure('ERR_INVALID_PROTOCOL'));
    expect(received).toEqual([]);
    const response = await ask(origin, { allowHttp: true });
    await expect(response.text()).resolves.toBe('contents');
  });

  it('refuses a redirect unless the caller allows it', async () => {
    const { origin, received } = await serve((_request, response) => {
      response.writeHead(302, { location: '/next' }).end();
    });

    await expect(ask(`${origin}/first`)).rejects.toMatchObject(redirectRefused);
    expect(received.map(({ path }) => path)).toEqual(['/first']);
  });

  it('follows as many redirects as the caller allows and sends no given headers to another origin', async () => {
    const last = await serve((request, response) => {
      if (request.url === '/file') response.end('contents');
      else response.writeHead(307, { location: '/file' }).end();
    });
    const first = await serve((_request, response) => {
      response.writeHead(302, { location: `${last.origin}/moved` }).end();
    });
    const headers = { authorization: 'fixture' };

    const response = await ask(first.origin, { redirects: 2, headers });
    await expect(response.text()).resolves.toBe('contents');
    expect(first.received[0]?.headers.authorization).toBe('fixture');
    expect(last.received.map(({ path }) => path)).toEqual(['/moved', '/file']);
    expect(last.received.map((entry) => entry.headers.authorization)).toEqual([
      undefined,
      undefined,
    ]);

    await expect(ask(first.origin, { redirects: 1 })).rejects.toMatchObject(redirectRefused);
  });

  it('follows a redirect only to https:, also when the first request may use http:', async () => {
    const { origin } = await serve((_request, response) => {
      response.writeHead(302, { location: 'http://localhost/' }).end();
    });

    await expect(ask(origin, { redirects: 1, allowHttp: true })).rejects.toMatchObject(
      failure('ERR_INVALID_PROTOCOL'),
    );
  });

  it('accepts a body at the size limit and refuses a larger one, announced or not', async () => {
    const { origin } = await serve((request, response) => {
      const [, sent, announced] = (request.url ?? '').split('/');
      if (announced !== undefined) response.setHeader('content-length', announced);
      else response.flushHeaders();
      response.write('x'.repeat(Number(sent)));
      if (announced === undefined || announced === sent) response.end();
    });

    await expect(ask(`${origin}/1000`).then((response) => response.text())).resolves.toHaveLength(
      1_000,
    );
    await expect(ask(`${origin}/1001`)).rejects.toBeInstanceOf(WebResponseTooLarge);
    await expect(ask(`${origin}/1/1001`)).rejects.toBeInstanceOf(WebResponseTooLarge);
  });

  it('refuses a body that ends before its announced length', async () => {
    const { origin } = await serve((_request, response) => {
      response.writeHead(200, { 'content-length': '10' });
      response.write('short', () => {
        response.destroy();
      });
    });

    await expect(ask(origin)).rejects.toMatchObject(failure('ECONNRESET'));
  });

  it('stops with the reason of the signal, before the answer and during the body', async () => {
    const stopping = new Map<string | undefined, AbortController>();
    const { origin } = await serve((request, response) => {
      if (request.url === '/body') response.write('part');
      setImmediate(() => stopping.get(request.url)?.abort(new Error(`stopped ${request.url}`)));
    });

    for (const path of ['/answer', '/body']) {
      const controller = new AbortController();
      stopping.set(path, controller);
      await expect(ask(`${origin}${path}`, { signal: controller.signal })).rejects.toThrow(
        `stopped ${path}`,
      );
    }
    await expect(ask(origin, { signal: AbortSignal.abort(new Error('early')) })).rejects.toThrow(
      'early',
    );
  });
});
