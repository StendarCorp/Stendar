import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { requireLane } from '../../../tests/applicability.js';

import {
  openPageResponse,
  openRawSocket,
  rawExchange,
  refusedUpgradeStatus,
  requestPage,
  startTestRelay,
  testEdgeHeader,
  upgradeRequest,
} from './relay-harness.js';

const root = mkdtempSync(join(tmpdir(), 'stendar-relay-page-'));
const page = join(root, 'page');
mkdirSync(join(page, 'assets'), { recursive: true });
writeFileSync(join(page, 'index.html'), '<!doctype html><title>Stendar</title>');
writeFileSync(join(page, 'assets', 'app.js'), 'export const ready = true;');
writeFileSync(join(page, '.hidden'), 'not part of the page');
writeFileSync(join(page, 'empty.txt'), '');
writeFileSync(join(root, 'outside.txt'), 'outside the page directory');
symlinkSync(join(root, 'outside.txt'), join(page, 'leak.txt'));
const largePage = join(root, 'large');
const largeFileBytes = 2 ** 31;
mkdirSync(largePage);
writeFileSync(join(largePage, 'large.bin'), '');
truncateSync(join(largePage, 'large.bin'), largeFileBytes);

const growingPage = join(root, 'growing');
const growingFileBytes = 2 ** 27;
mkdirSync(growingPage);
writeFileSync(join(growingPage, 'growing.bin'), '');
truncateSync(join(growingPage, 'growing.bin'), growingFileBytes);

const shrinkingPage = join(root, 'shrinking');
const shrinkingFileBytes = 2 ** 27;
mkdirSync(shrinkingPage);
writeFileSync(join(shrinkingPage, 'shrinking.bin'), '');
truncateSync(join(shrinkingPage, 'shrinking.bin'), shrinkingFileBytes);

const queuedPage = join(root, 'queued');
mkdirSync(queuedPage);
for (const [name, bytes] of [
  ['held.bin', 2 ** 27],
  ['queued.bin', 2 ** 20],
] as const) {
  writeFileSync(join(queuedPage, name), '');
  truncateSync(join(queuedPage, name), bytes);
}

const openDescriptors = (path: string): number =>
  readdirSync('/proc/self/fd').filter((descriptor) => {
    try {
      return readlinkSync(join('/proc/self/fd', descriptor)) === path;
    } catch (cause) {
      if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return false;
      throw cause;
    }
  }).length;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const pagePolicy =
  "default-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const servedBytes = (
  port: number,
  path: string,
  onHeaders: () => void,
  connection: 'close' | 'keep-alive' = 'close',
): Promise<{ readonly announced: string | undefined; readonly sent: number }> =>
  new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let head = Buffer.alloc(0);
    let announced: string | undefined;
    let sent = -1;
    socket.on('data', (chunk: Buffer) => {
      if (sent >= 0) {
        sent += chunk.length;
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) return;
      announced = /^content-length: (\d+)\r$/imu.exec(
        head.subarray(0, end).toString('latin1'),
      )?.[1];
      sent = head.length - end - 4;
      onHeaders();
    });
    socket.on('close', () => {
      resolve({ announced, sent });
    });
    socket.on('error', reject);
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: relay.test\r\n${testEdgeHeader}\r\nConnection: ${connection}\r\n\r\n`,
    );
  });

describe('relay page files', () => {
  it('serves the page directory under the strict policy that allows only its own files and its own WebSocket origin', async () => {
    const { relay } = await startTestRelay({ env: { STENDAR_RELAY_PAGE_DIRECTORY: page } });

    const index = await requestPage(relay.port, '/');
    expect(index).toMatchObject({
      status: 200,
      body: '<!doctype html><title>Stendar</title>',
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': pagePolicy,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      },
    });
    const script = await requestPage(relay.port, '/assets/app.js?version=1');
    expect(script).toMatchObject({
      status: 200,
      body: 'export const ready = true;',
      headers: {
        'content-type': 'text/javascript; charset=utf-8',
        'content-security-policy': pagePolicy,
      },
    });
    const head = await requestPage(relay.port, '/index.html', { method: 'HEAD' });
    expect(head).toMatchObject({
      status: 200,
      body: '',
      headers: { 'content-length': '37', 'content-security-policy': pagePolicy },
    });
  });

  it('answers 404 for a missing file, a dot file, a directory, and every path that leads outside the page directory', async () => {
    const { relay } = await startTestRelay({ env: { STENDAR_RELAY_PAGE_DIRECTORY: page } });

    for (const path of [
      '/missing.html',
      '/.hidden',
      '/assets',
      '/../outside.txt',
      '/%2e%2e/outside.txt',
      '/assets%2F..%2F..%2Foutside.txt',
      '/leak.txt',
    ]) {
      const response = await requestPage(relay.port, path);
      expect({
        path,
        status: response.status,
        policy: response.headers['content-security-policy'],
      }).toEqual({ path, status: 404, policy: pagePolicy });
    }
  });

  it('answers 400 for a target that is not valid percent-encoding', async () => {
    const { relay } = await startTestRelay({ env: { STENDAR_RELAY_PAGE_DIRECTORY: page } });

    expect((await requestPage(relay.port, '/%E0%A4%A')).status).toBe(400);
  });

  it('answers 400 for a target that is not a valid URL', async () => {
    const { relay } = await startTestRelay({ env: { STENDAR_RELAY_PAGE_DIRECTORY: page } });

    expect((await requestPage(relay.port, '//:80')).status).toBe(400);
  });

  it('answers 405 with the allowed methods for a method other than GET or HEAD', async () => {
    const { relay } = await startTestRelay({ env: { STENDAR_RELAY_PAGE_DIRECTORY: page } });

    const post = await requestPage(relay.port, '/index.html', { method: 'POST' });
    expect(post).toMatchObject({ status: 405, headers: { allow: 'GET, HEAD' } });
  });

  it('answers 404 for every path when the page directory is not configured or does not exist', async () => {
    const unconfigured = await startTestRelay();
    expect((await requestPage(unconfigured.relay.port, '/')).status).toBe(404);
    const absent = await startTestRelay({
      env: { STENDAR_RELAY_PAGE_DIRECTORY: join(root, 'not-built-yet') },
    });
    expect((await requestPage(absent.relay.port, '/')).status).toBe(404);
    expect((await requestPage(absent.relay.port, '/index.html')).status).toBe(404);
  });

  it('streams a page file larger than a single read can hold', async () => {
    const { relay } = await startTestRelay({ env: { STENDAR_RELAY_PAGE_DIRECTORY: largePage } });

    const response = await openPageResponse(relay.port, '/large.bin');
    const [first] = (await response.take(1).toArray()) as Buffer[];
    response.destroy();
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-length']).toBe(String(largeFileBytes));
    expect(first?.length).toBeGreaterThan(0);
    expect(first?.every((byte) => byte === 0)).toBe(true);
  });

  it('serves an empty page file as an empty response', async () => {
    const { relay } = await startTestRelay({ env: { STENDAR_RELAY_PAGE_DIRECTORY: page } });

    expect(await requestPage(relay.port, '/empty.txt')).toMatchObject({
      status: 200,
      body: '',
      headers: { 'content-length': '0' },
    });
  });

  it('sends exactly the length it announced when the file grows while the relay serves it', async () => {
    const { relay } = await startTestRelay({ env: { STENDAR_RELAY_PAGE_DIRECTORY: growingPage } });

    const served = await servedBytes(relay.port, '/growing.bin', () => {
      appendFileSync(join(growingPage, 'growing.bin'), 'written after the relay sent its headers');
    });
    expect(served).toEqual({ announced: String(growingFileBytes), sent: growingFileBytes });
  });

  it('closes a kept-alive connection at once when the file shrinks below the length it announced while the relay serves it', async () => {
    const { relay } = await startTestRelay({
      env: { STENDAR_RELAY_PAGE_DIRECTORY: shrinkingPage },
    });

    const served = servedBytes(
      relay.port,
      '/shrinking.bin',
      () => {
        truncateSync(join(shrinkingPage, 'shrinking.bin'), 0);
      },
      'keep-alive',
    );
    const { announced, sent } = await vi.waitFor(() => served, { timeout: 2_000 });
    expect(announced).toBe(String(shrinkingFileBytes));
    expect(sent).toBeLessThan(shrinkingFileBytes);
  });

  it('closes a page connection whose client stops reading for the HTTP timeout, without logging a read failure', async () => {
    const logLines: string[] = [];
    const relay = await startTestRelay({
      logLines,
      env: {
        STENDAR_RELAY_PAGE_DIRECTORY: largePage,
        STENDAR_RELAY_REGISTRATION_TIMEOUT_MS: '200',
        STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1',
      },
    });

    const stalled = await openPageResponse(relay.relay.port, '/large.bin');
    stalled.pause();
    expect(await refusedUpgradeStatus(relay.url)).toBe(429);
    await vi.waitFor(() => relay.connect(), { timeout: 4_000, interval: 100 });
    stalled.destroy();
    expect(
      logLines.map((line) => z.object({ msg: z.string() }).parse(JSON.parse(line)).msg),
    ).toEqual(['relay started']);
  });
});

describe('relay transport security', () => {
  const strictTransport = 'max-age=63072000';

  it('tells the browser to use only https for the relay host on every HTTP answer it sends, whatever the status', async () => {
    const { relay } = await startTestRelay({
      env: {
        STENDAR_RELAY_PAGE_DIRECTORY: page,
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '1',
      },
    });
    const from = (address: string) => ({ headers: { 'X-Forwarded-For': address } });
    const answers = [
      await requestPage(relay.port, '/', from('192.0.2.1')),
      await requestPage(relay.port, '/missing.html', from('192.0.2.2')),
      await requestPage(relay.port, '/%E0%A4%A', from('192.0.2.3')),
      await requestPage(relay.port, '/index.html', { method: 'POST', ...from('192.0.2.4') }),
      await requestPage(relay.port, '/', from('192.0.2.9')),
      await requestPage(relay.port, '/', from('192.0.2.9')),
    ];

    expect(
      answers.map((answer) => ({
        status: answer.status,
        hsts: answer.headers['strict-transport-security'],
      })),
    ).toEqual([200, 404, 400, 405, 200, 429].map((status) => ({ status, hsts: strictTransport })));
    const refusedUpgrade = await rawExchange(
      relay.port,
      upgradeRequest('/elsewhere', { 'X-Forwarded-For': '192.0.2.5' }),
    );
    expect(refusedUpgrade).toMatch(/^HTTP\/1\.1 404 /u);
    expect(refusedUpgrade).toMatch(
      new RegExp(`\\r\\nStrict-Transport-Security: ${strictTransport}\\r\\n`, 'iu'),
    );
  });
});

describe('relay page requests through a listed proxy', () => {
  const proxied = (address: string) => ({ headers: { 'X-Forwarded-For': address } });

  it('answers a page request with 429 once its forwarded address has used its new connections for the minute, and goes on serving other forwarded addresses', async () => {
    const { relay } = await startTestRelay({
      env: {
        STENDAR_RELAY_PAGE_DIRECTORY: page,
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '2',
      },
    });

    const statuses: number[] = [];
    for (const address of ['192.0.2.1', '192.0.2.1', '192.0.2.1', '192.0.2.2']) {
      statuses.push((await requestPage(relay.port, '/', proxied(address))).status);
    }
    expect(statuses).toEqual([200, 200, 429, 200]);
  });

  it('counts an open page request against the per-address limit of its forwarded address', async () => {
    const relay = await startTestRelay({
      env: {
        STENDAR_RELAY_PAGE_DIRECTORY: largePage,
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1',
      },
    });
    const stalled = await openPageResponse(relay.relay.port, '/large.bin', {
      'X-Forwarded-For': '192.0.2.1',
    });
    stalled.pause();

    expect(await refusedUpgradeStatus(relay.url, { 'X-Forwarded-For': '192.0.2.1' })).toBe(429);
  });

  it('frees the forwarded address of a page request once its response ends', async () => {
    const relay = await startTestRelay({
      env: {
        STENDAR_RELAY_PAGE_DIRECTORY: page,
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1',
      },
    });

    expect((await requestPage(relay.relay.port, '/', proxied('192.0.2.1'))).status).toBe(200);
    await vi.waitFor(() => relay.connect({ 'X-Forwarded-For': '192.0.2.1' }));
  });

  it('frees the forwarded address of a page request queued behind another on a proxy connection that closes before either answers', async () => {
    const relay = await startTestRelay({
      env: {
        STENDAR_RELAY_PAGE_DIRECTORY: largePage,
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
        STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS: '1',
      },
    });
    const proxy = await openRawSocket(relay.relay.port);
    proxy.socket.pause();
    proxy.socket.write(
      [
        `GET /large.bin HTTP/1.1\r\nHost: relay.test\r\n${testEdgeHeader}\r\nX-Forwarded-For: 192.0.2.9\r\n\r\n`,
        `GET /missing.bin HTTP/1.1\r\nHost: relay.test\r\n${testEdgeHeader}\r\nX-Forwarded-For: 192.0.2.1\r\n\r\n`,
      ].join(''),
    );
    await vi.waitFor(async () => {
      expect(await refusedUpgradeStatus(relay.url, { 'X-Forwarded-For': '192.0.2.1' })).toBe(429);
    });

    proxy.socket.destroy();
    await proxy.closed;
    await vi.waitFor(() => relay.connect({ 'X-Forwarded-For': '192.0.2.1' }));
  });

  it('closes the file of a page response queued behind another on a proxy connection that closes before either answers', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: existsSync('/proc/self/fd'),
      reason: 'the test counts open file descriptors through /proc/self/fd',
    });
    const { relay } = await startTestRelay({
      env: {
        STENDAR_RELAY_PAGE_DIRECTORY: queuedPage,
        STENDAR_RELAY_TRUSTED_PROXIES: '127.0.0.1',
      },
    });
    const queued = join(queuedPage, 'queued.bin');
    const proxy = await openRawSocket(relay.port);
    proxy.socket.pause();
    proxy.socket.write(
      ['/held.bin', '/queued.bin']
        .map(
          (path) =>
            `GET ${path} HTTP/1.1\r\nHost: relay.test\r\n${testEdgeHeader}\r\nX-Forwarded-For: 192.0.2.1\r\n\r\n`,
        )
        .join(''),
    );
    await vi.waitFor(() => {
      expect(openDescriptors(queued)).toBe(1);
    });

    proxy.socket.destroy();
    await proxy.closed;
    await vi.waitFor(() => {
      expect(openDescriptors(queued)).toBe(0);
    });
  });
});
