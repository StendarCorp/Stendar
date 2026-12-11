import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { RELAY_PATH } from '@stendar/relay-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { openPeer, pairing, testEdgeSecret } from './relay-harness.js';

const bin = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'main.js');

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

const launch = (environment: Record<string, string>): RelayProcess => {
  const child = spawn(process.execPath, [bin], {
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
    child.once('exit', (code) => {
      resolveExited(code);
    });
  });
  return { child, lines, started, exited };
};

describe('stendar-relay executable', () => {
  it('starts from the built bin, opens a mailbox, and on SIGTERM closes its connections and exits 0 after a stop line', async () => {
    const relay = launch({ STENDAR_RELAY_PORT: '0' });
    const port = await relay.started;
    const { runtime } = await pairing();
    const peer = await openPeer(`ws://127.0.0.1:${String(port)}${RELAY_PATH}`);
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
