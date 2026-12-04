import { once } from 'node:events';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createVitest } from 'vitest/node';

import { requireLane } from '../applicability.js';
import { browserPath, chromeStartupPhases, field, noBrowser, openChromePage } from '../chrome.js';
import { matching } from '../matchers.js';
import { trackTestPhases } from '../test-phases.js';

const rejectedUpgradePhases = {
  serverListening: 'rejection server listening',
  spawnRequested: chromeStartupPhases.spawnRequested,
  devtoolsListening: chromeStartupPhases.devtoolsListening,
  firstConnection: 'first connection attempted',
  rejectionCallback: 'rejection callback',
  responseEnded: 'rejection response ended',
  retry: 'retry attempted',
  devtoolsConnected: chromeStartupPhases.devtoolsConnected,
  pageReady: chromeStartupPhases.pageReady,
  evaluationChecked: 'page evaluation checked',
} as const;

const serveOnLoopback = async (handler: RequestListener): Promise<string> => {
  const server = createServer(handler);
  onTestFinished(() => {
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server has no port');
  return `http://127.0.0.1:${String(address.port)}`;
};

const serveOnePage = (): Promise<string> =>
  serveOnLoopback((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>chrome page</title><p>one document</p>');
  });

const stubWebSocket = (implementation: typeof WebSocket): void => {
  vi.stubGlobal('WebSocket', implementation);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
};

describe('the shared headless Chrome page', () => {
  it('opens a usable page after the first DevTools upgrade is rejected', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const mark = trackTestPhases(context, Object.values(rejectedUpgradePhases));
    const phaseOrder: string[] = [];
    let rejectedUpgrade = false;
    const rejectingOrigin = await serveOnLoopback((request, response) => {
      mark(rejectedUpgradePhases.rejectionCallback);
      rejectedUpgrade = request.headers.upgrade === 'websocket';
      response.writeHead(503, { connection: 'close' }).end();
      mark(rejectedUpgradePhases.responseEnded);
    });
    mark(rejectedUpgradePhases.serverListening);
    const rejectingUrl = rejectingOrigin.replace(/^http:/u, 'ws:');
    let rejectedSocketState: (() => number) | undefined;
    stubWebSocket(
      class extends WebSocket {
        public constructor(url: string | URL) {
          const first = rejectedSocketState === undefined;
          mark(first ? rejectedUpgradePhases.firstConnection : rejectedUpgradePhases.retry);
          super(first ? rejectingUrl : url);
          if (first) rejectedSocketState = () => this.readyState;
        }

        public override send(data: Parameters<WebSocket['send']>[0]): void {
          const command: unknown = typeof data === 'string' ? JSON.parse(data) : undefined;
          if (field(command, 'method') === 'Page.addScriptToEvaluateOnNewDocument') {
            const id = field(command, 'id');
            const recordInitialization = ({ data: message }: MessageEvent<unknown>): void => {
              const reply: unknown = JSON.parse(String(message));
              if (field(reply, 'id') !== id || field(reply, 'result') === undefined) return;
              this.removeEventListener('message', recordInitialization);
              phaseOrder.push('page initialization acknowledged');
            };
            this.addEventListener('message', recordInitialization);
          }
          super.send(data);
        }
      },
    );
    const page = await openChromePage({
      profilePrefix: 'stendar-chrome-page-',
      onStartupPhase: (phase) => {
        phaseOrder.push(phase);
        mark(phase);
      },
    });
    expect(phaseOrder).toEqual([
      'browser spawn requested',
      'DevTools listening',
      'DevTools connected',
      'page initialization acknowledged',
      'page ready',
    ]);
    expect(rejectedUpgrade).toBe(true);
    expect([WebSocket.CLOSING, WebSocket.CLOSED]).toContain(rejectedSocketState?.());
    expect(await page.evaluate('21 * 2')).toBe(42);
    mark(rejectedUpgradePhases.evaluationChecked);
  });

  it('closes a pending DevTools upgrade when the test finishes', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const upgrade = Promise.withResolvers<IncomingMessage>();
    let received: IncomingMessage | undefined;
    const origin = await serveOnLoopback((request) => {
      received = request;
      upgrade.resolve(request);
    });
    const pendingUrl = origin.replace(/^http:/u, 'ws:');
    stubWebSocket(
      class extends WebSocket {
        public constructor() {
          super(pendingUrl);
        }
      },
    );
    onTestFinished(async () => {
      const socket = received?.socket;
      if (socket === undefined) return;
      try {
        await expect
          .poll(() => socket.destroyed, { message: 'the pending DevTools upgrade socket' })
          .toBe(true);
        await expect(page).rejects.toThrow();
      } finally {
        socket.destroy();
      }
    });

    const page = openChromePage({ profilePrefix: 'stendar-chrome-page-' });
    const { headers, socket } = await Promise.race([
      upgrade.promise,
      page.then(() => {
        throw new Error('the page opened before the pending upgrade completed');
      }),
    ]);
    expect(headers.upgrade).toBe('websocket');
    expect(socket.destroyed).toBe(false);
  });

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
    expect(await page.evaluate('1 + 1')).toBe(2);
    expect(page.waitingFor()).toEqual(['the answer to Runtime.evaluate']);
    await page.navigate('about:blank');
    const [outcome] = await stalled;
    expect(outcome?.status).toBe('rejected');
    expect(page.waitingFor()).toEqual([]);
  });

  it('adds the browser steps a failed test still waited on to its errors, and adds nothing to a failure with none outstanding', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const fixture = fileURLToPath(new URL('fixtures/browser-failure-report.ts', import.meta.url));
    const exitCode = process.exitCode;
    const vitest = await createVitest('test', {
      config: false,
      include: [fixture],
      testTimeout: 3_000,
      reporters: [{}],
      watch: false,
    });
    try {
      await vitest.start([fixture]);
    } finally {
      await vitest.close();
      process.exitCode = exitCode;
    }
    const errors = Object.fromEntries(
      vitest.state
        .getFiles()
        .flatMap((file) => file.tasks)
        .map((task) => [task.name, (task.result?.errors ?? []).map((error) => error.message)]),
    );

    expect(errors['stalls in a page evaluation']).toEqual([
      matching.stringContaining('Test timed out in 3000ms'),
      matching.stringMatching(
        /^the test failed while it waited for the answer to Runtime\.evaluate\. The browser printed:\n.*DevTools listening on/su,
      ),
    ]);
    expect(errors['fails an assertion with no browser step outstanding']).toEqual([
      matching.stringContaining('expected 2 to be 3'),
    ]);
  });
});
