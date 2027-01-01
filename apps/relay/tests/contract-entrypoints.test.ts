import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { RELAY_PATH, relayConnectionUrl } from '@stendar/relay-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { openPeer, pairing, testEdgeSecret } from './relay-harness.js';

const bin = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'main.js');
const fillingStderr = fileURLToPath(
  new URL('../../../tests/fixtures/stderr-that-fills.ts', import.meta.url),
);
const failingPages = fileURLToPath(new URL('./fixtures/pages-that-fail.ts', import.meta.url));

const LogLineSchema = z.object({
  msg: z.string(),
  context: z.record(z.string(), z.unknown()),
});

interface RelayProcess {
  readonly child: ChildProcessByStdio<null, null, Readable>;
  readonly lines: () => z.infer<typeof LogLineSchema>[];
  readonly started: Promise<number>;
  readonly exited: Promise<number | null>;
}

const children: ChildProcessByStdio<null, null, Readable>[] = [];

afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  children.length = 0;
});

const launch = (
  environment: Record<string, string>,
  nodeArguments: readonly string[] = [],
): RelayProcess => {
  const child = spawn(process.execPath, [...nodeArguments, bin], {
    env: { ...isolatedChildEnvironment(), RELAY_EDGE_SECRET: testEdgeSecret, ...environment },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  let stderr = '';
  const lines = () =>
    stderr
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => LogLineSchema.parse(JSON.parse(line)));
  const started = new Promise<number>((resolveStarted, rejectStarted) => {
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      const startLine = stderr.split('\n').find((line) => line.includes('"msg":"relay started"'));
      if (startLine !== undefined) {
        resolveStarted(z.number().parse(LogLineSchema.parse(JSON.parse(startLine)).context.port));
      }
    });
    child.once('exit', () => {
      rejectStarted(new Error(`the relay exited before it started: ${stderr}`));
    });
  });
  started.catch(() => undefined);
  const exited = new Promise<number | null>((resolveExited) => {
    child.once('close', (code) => {
      resolveExited(code);
    });
  });
  return { child, lines, started, exited };
};

const unusedPort = async (): Promise<number> => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = z.object({ port: z.number() }).parse(server.address());
  server.close();
  await once(server, 'close');
  return port;
};

describe('stendar-relay executable', () => {
  it('answers while stderr takes no line', async () => {
    const port = await unusedPort();
    const relay = launch({ STENDAR_RELAY_PORT: String(port), STDERR_TAKES_LINES: '0' }, [
      '--import',
      fillingStderr,
    ]);

    const outcome = await Promise.race([
      relay.exited.then(() => 'ended before it answered'),
      vi.waitFor(
        async () => {
          const response = await fetch(`http://127.0.0.1:${String(port)}/`, {
            headers: { 'x-relay-edge-secret': testEdgeSecret },
          });
          return response.status;
        },
        { timeout: 20_000 },
      ),
    ]);

    expect(outcome).toBe(404);
  }, 30_000);

  it('says once how many log lines it dropped when stderr takes lines again, and still writes its stop line', async () => {
    const requests = 16_000;
    const relay = launch({ STENDAR_RELAY_PORT: '0', STENDAR_RELAY_PAGE_DIRECTORY: '/' }, [
      '--import',
      failingPages,
    ]);
    const port = await relay.started;
    relay.child.stderr.pause();
    const client = connect(port, '127.0.0.1').setEncoding('latin1');
    client.end(
      `GET / HTTP/1.1\r\nHost: relay\r\nx-relay-edge-secret: ${testEdgeSecret}\r\n\r\n`.repeat(
        requests,
      ),
    );
    let answers = '';
    for await (const chunk of client) answers += String(chunk);
    expect(answers.match(/^HTTP\/1\.1 500 /gmu)).toHaveLength(requests);

    relay.child.stderr.resume();
    const messages = () => relay.lines().map(({ msg }) => msg);
    const notice = 'relay dropped log lines that did not fit in its log queue';
    await vi.waitFor(
      () => {
        expect(messages()).toContain(notice);
      },
      { timeout: 10_000 },
    );
    relay.child.kill('SIGTERM');
    expect(await relay.exited).toBe(0);

    const written = messages().filter((message) => message === 'relay page read failed').length;
    expect(relay.lines().filter(({ msg }) => msg === notice)).toEqual([
      { msg: notice, context: { service: 'stendar-relay', lines: requests - written } },
    ]);
    expect(messages().at(-1)).toBe('relay stopped');
  }, 30_000);

  it('starts from the built bin, opens a mailbox, and on SIGTERM closes its connections and exits 0 after a stop line', async () => {
    const relay = launch({ STENDAR_RELAY_PORT: '0' });
    const port = await relay.started;
    const { runtime } = await pairing();
    const peer = await openPeer(
      relayConnectionUrl(`ws://127.0.0.1:${String(port)}${RELAY_PATH}`, runtime),
    );
    expect(await peer.register(runtime)).toEqual({ type: 'registered', peer: 'offline' });

    relay.child.kill('SIGTERM');
    expect(await peer.closed).toEqual({ code: 1_001, reason: 'SHUTTING_DOWN' });
    expect(await relay.exited).toBe(0);
    expect(relay.lines().map((line) => line.msg)).toEqual(['relay started', 'relay stopped']);
  }, 30_000);

  it('refuses to start in token mode, because this build ships no admission check, and exits 1', async () => {
    const relay = launch({ STENDAR_RELAY_PORT: '0', STENDAR_RELAY_ADMISSION: 'token' });
    expect(await relay.exited).toBe(1);
    const [line, ...rest] = relay.lines();
    expect(rest).toEqual([]);
    expect(line?.msg).toBe('relay could not start');
    expect(String(line?.context.reason)).toContain('STENDAR_RELAY_ADMISSION');
  }, 30_000);

  it('reports a configuration refusal without the value it refused', async () => {
    const secret = 'a-short-operator-secret';
    const relay = launch({
      STENDAR_RELAY_ADMISSION: 'shared-secret',
      STENDAR_RELAY_SHARED_SECRET: secret,
    });
    expect(await relay.exited).toBe(1);
    expect(relay.lines().map((line) => line.msg)).toEqual(['relay could not start']);
    expect(JSON.stringify(relay.lines())).not.toContain(secret);
  }, 30_000);

  it.each([
    { reason: 'a line break', secret: `${testEdgeSecret}\nfixture` },
    { reason: 'an oversized value', secret: testEdgeSecret.padEnd(1_025, 'x') },
  ])(
    'refuses to start when the edge setting has $reason without logging the value',
    async ({ secret }) => {
      const relay = launch({ RELAY_EDGE_SECRET: secret });
      expect(await relay.exited).toBe(1);
      const lines = relay.lines();
      expect(lines.map((line) => line.msg)).toEqual(['relay could not start']);
      expect(lines[0]?.context.reason).toContain('RELAY_EDGE_SECRET');
      expect(JSON.stringify(lines)).not.toContain(testEdgeSecret);
    },
    30_000,
  );

  it('reports a port it cannot listen on by its error code, without the address', async () => {
    const holder = launch({ STENDAR_RELAY_PORT: '0' });
    const port = await holder.started;
    const relay = launch({ STENDAR_RELAY_PORT: String(port) });
    expect(await relay.exited).toBe(1);
    expect(relay.lines()).toEqual([
      {
        msg: 'relay could not start',
        context: { service: 'stendar-relay', reason: 'EADDRINUSE' },
      },
    ]);
    expect(JSON.stringify(relay.lines())).not.toContain('127.0.0.1');
  }, 30_000);
});
