import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { PHONE_PAGE_FILE_BYTE_LIMIT, fetchPageFile } from '../src/integration/phone-page-check.js';

const servers: Server[] = [];

const serve = async (
  handle: RequestListener,
): Promise<{ readonly origin: string; readonly requests: string[] }> => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    handle(request, response);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no loopback port');
  return { origin: `http://127.0.0.1:${address.port}`, requests };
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
