import { ChildProcess, spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { childRunning, processRunning } from '../../control/src/resources/process-signal.js';
import { openChromePage, warmUpBrowser, type SpawnBrowser } from '../chrome.js';

let directory = '';

const standIn = (name: string, body: string): string => {
  const file = join(directory, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};

const recordingSpawn = (): {
  readonly spawnProcess: SpawnBrowser;
  readonly children: ChildProcess[];
} => {
  const children: ChildProcess[] = [];
  return {
    children,
    spawnProcess: (file, args, options) => {
      const child = spawn(file, args, options);
      children.push(child);
      return child;
    },
  };
};

const allStopped = (children: readonly ChildProcess[]): boolean =>
  children.every(
    (child) => !childRunning(child) && (child.pid === undefined || !processRunning(child.pid)),
  );

const refusedSpawn: SpawnBrowser = () => {
  const child = new ChildProcess();
  process.nextTick(() => {
    child.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' }));
  });
  return child;
};

const leftProfiles = (): readonly string[] =>
  readdirSync(directory).filter((entry) => entry.startsWith('stendar-browser-'));

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'stendar-warm-up-stand-in-'));
  vi.stubEnv('TMPDIR', directory);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe('the browser warm-up starts the browser once and always lets the tests go on', () => {
  it('stops a browser that listened, and hands it no variable beyond the ones a browser needs', async () => {
    vi.stubEnv('STENDAR_WARM_UP_SENTINEL', 'inert');
    const browser = standIn(
      'listens',
      `env > "${join(directory, 'environment')}"\necho 'DevTools listening on ws://127.0.0.1:9/devtools/browser/stand-in' >&2\nexec sleep 30`,
    );
    const { spawnProcess, children } = recordingSpawn();

    await expect(
      warmUpBrowser({ executable: browser, deadlineMs: 20_000, spawnProcess }),
    ).resolves.toBeUndefined();

    const environment = readFileSync(join(directory, 'environment'), 'utf8');
    expect(environment).toMatch(/^PATH=/mu);
    expect(environment).not.toContain('STENDAR_WARM_UP_SENTINEL');
    expect(children).toHaveLength(1);
    expect(allStopped(children)).toBe(true);
    expect(leftProfiles()).toEqual([]);
  });

  it('gives up on a browser that never listens at its deadline, stops it, and reports the wait', async () => {
    const browser = standIn('silent', 'exec sleep 30');
    const { spawnProcess, children } = recordingSpawn();

    const failure = await warmUpBrowser({ executable: browser, deadlineMs: 300, spawnProcess });

    expect(failure).toMatch(/^the browser did not listen for DevTools within 300 ms/u);
    expect(children).toHaveLength(1);
    expect(allStopped(children)).toBe(true);
    expect(leftProfiles()).toEqual([]);
  });

  it('reports a browser that cannot start rather than waiting for its deadline', async () => {
    const missing = join(directory, 'no-such-browser');

    const failure = await warmUpBrowser({ executable: missing, deadlineMs: 600_000 });

    expect(failure).toMatch(/^the browser could not start: spawn .*no-such-browser ENOENT/u);
    expect(leftProfiles()).toEqual([]);
  });

  it('reports a browser that exits before it listens', async () => {
    const browser = standIn('exits', "echo 'stand-in browser refused to start' >&2\nexit 3");

    const failure = await warmUpBrowser({ executable: browser, deadlineMs: 20_000 });

    expect(failure).toMatch(/^the browser exited before it listened for DevTools/u);
    expect(leftProfiles()).toEqual([]);
  });

  it('reports a start the system refused before the browser had any output stream', async () => {
    const failure = await warmUpBrowser({
      executable: join(directory, 'browser'),
      deadlineMs: 600_000,
      spawnProcess: refusedSpawn,
    });

    expect(failure).toMatch(/^the browser could not start: spawn EMFILE/u);
    expect(leftProfiles()).toEqual([]);
  });

  it('reports a profile it could not create instead of stopping the tests', async () => {
    vi.stubEnv('TMPDIR', join(directory, 'missing'));
    const { spawnProcess, children } = recordingSpawn();

    const failure = await warmUpBrowser({
      executable: join(directory, 'browser'),
      deadlineMs: 600_000,
      spawnProcess,
    });

    expect(failure).toMatch(/ENOENT.*mkdtemp/u);
    expect(children).toEqual([]);
  });
});

describe('a browser test whose browser cannot start', () => {
  it('fails with the start error when the system refused the start before any output stream', async () => {
    await expect(
      openChromePage({ profilePrefix: 'stendar-browser-refused-', spawnProcess: refusedSpawn }),
    ).rejects.toThrow(/^the browser could not start: spawn EMFILE/u);
  });
});
