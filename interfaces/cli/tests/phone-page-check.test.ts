import { once } from 'node:events';
import { createServer as createHttpServer, type RequestListener, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { afterEach, describe, expect, it } from 'vitest';
import { webRequest } from '@stendar/control/resources/web-request';
import { PHONE_PAGE_FILE_BYTE_LIMIT, fetchPageFile } from '../src/integration/phone-page-check.js';
import { tlsIdentity, type TlsIdentity } from '../../../tests/tls-identity.js';

const servers: Server[] = [];

const serve = async (
  handle: RequestListener,
  identity?: TlsIdentity,
): Promise<{ readonly origin: string; readonly requests: string[] }> => {
  const requests: string[] = [];
  const listener: RequestListener = (request, response) => {
    requests.push(request.url ?? '');
    handle(request, response);
  };
  const server =
    identity === undefined ? createHttpServer(listener) : createHttpsServer(identity, listener);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no loopback port');
  const scheme = identity === undefined ? 'http' : 'https';
  return { origin: `${scheme}://127.0.0.1:${address.port}`, requests };
};

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe('reading one phone page file from the relay', () => {
  it('returns the exact bytes of a page file the relay serves', async () => {
    const { origin } = await serve((_request, response) => {
      response.end('export {};');
    });

    const read = await fetchPageFile(new URL('/page.js', origin));

    expect(read.kind === 'read' ? new TextDecoder().decode(read.bytes) : read).toBe('export {};');
  });

  it('does not follow a redirect, so the page cannot be read from another place', async () => {
    const { origin, requests } = await serve((request, response) => {
      if (request.url === '/page.js') {
        response.writeHead(302, { Location: '/elsewhere.js' }).end();
        return;
      }
      response.end('elsewhere');
    });

    const read = await fetchPageFile(new URL('/page.js', origin));

    expect({ kind: read.kind, requests }).toEqual({ kind: 'failed', requests: ['/page.js'] });
  });

  it('asks a relay whose certificate is not trusted for nothing', async () => {
    const identity = tlsIdentity('IP:127.0.0.1');
    const { origin, requests } = await serve((_request, response) => {
      response.end('export {};');
    }, identity);
    const url = new URL('/page.js', origin);

    expect(await fetchPageFile(url)).toEqual({ kind: 'failed', reason: 'TypeError' });
    expect(requests).toEqual([]);

    const trusting = await webRequest(url, {
      maximumBytes: PHONE_PAGE_FILE_BYTE_LIMIT,
      signal: AbortSignal.timeout(10_000),
      trustRoots: [identity.cert],
    });
    expect(await trusting.text()).toBe('export {};');
  });

  it('reports the status of a file the relay does not serve', async () => {
    const { origin } = await serve((_request, response) => {
      response.writeHead(404).end();
    });

    expect(await fetchPageFile(new URL('/licenses.txt', origin))).toEqual({
      kind: 'failed',
      reason: 'status_404',
    });
  });

  it('stops reading a file larger than the page file limit', async () => {
    const { origin } = await serve((_request, response) => {
      response.end(Buffer.alloc(PHONE_PAGE_FILE_BYTE_LIMIT + 1, 97));
    });

    expect(await fetchPageFile(new URL('/page.js', origin))).toEqual({
      kind: 'failed',
      reason: 'too_large',
    });
  });
});
