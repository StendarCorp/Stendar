import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, expect, it, onTestFinished } from 'vitest';

import { requireLane } from '../applicability.js';
import { browserPath, noBrowser, openChromePage } from '../chrome.js';

const serveOnePage = async (): Promise<string> => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>chrome page</title><p>one document</p>');
  });
  onTestFinished(() => {
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server has no port');
  return `http://127.0.0.1:${String(address.port)}`;
};

describe('the shared headless Chrome page', () => {
  it('returns from a navigation that changes only the fragment of the document it already loaded', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const origin = await serveOnePage();
    const page = await openChromePage({ profilePrefix: 'stendar-chrome-page-' });
    await page.navigate(`${origin}/#first`);

    await page.navigate(`${origin}/#second`);

    expect(await page.evaluate('location.hash')).toBe('#second');
    expect(await page.text()).toBe('one document');
  });

  it('names each DevTools call the page still waits on, so a stalled test can report where it stopped', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const origin = await serveOnePage();
    const page = await openChromePage({ profilePrefix: 'stendar-chrome-page-' });
    await page.navigate(origin);
    expect(page.waitingFor()).toEqual([]);

    const stalled = Promise.allSettled([page.evaluate('new Promise(() => {})')]);

    expect(page.waitingFor()).toEqual(['the answer to Runtime.evaluate']);
    await page.navigate('about:blank');
    const [outcome] = await stalled;
    expect(outcome?.status).toBe('rejected');
    expect(page.waitingFor()).toEqual([]);
  });
});
