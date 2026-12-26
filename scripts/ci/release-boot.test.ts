import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

import {
  readProcessEntry,
  recordProcess,
  signalProcess,
} from '../../control/src/resources/process-signal.ts';
import { requireLane } from '../../tests/applicability.js';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';

const shortLimit = `data:text/javascript,${encodeURIComponent(`
  import childProcess from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  const { spawn } = childProcess;
  const { setTimeout } = globalThis;
  const shortened = (limit) => (limit === 180_000 ? 1_000 : limit);
  childProcess.spawn = (command, args, options) =>
    spawn(command, args, { ...options, timeout: shortened(options.timeout) });
  globalThis.setTimeout = (run, limit, ...input) => setTimeout(run, shortened(limit), ...input);
  syncBuiltinESMExports();
`)}`;

const release = 'stendar-0.1.0-beta.1';
const programLifetimeMilliseconds = 30_000;

it(
  'stops a release program that never ends and names the command',
  { timeout: 60_000 },
  (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition:
        process.platform === 'linux' && !existsSync('/usr/bin/node') && !existsSync('/bin/node'),
      reason: 'the boot check runs on Linux with no node in /usr/bin or /bin',
    });
    const directory = mkdtempSync(join(tmpdir(), 'stendar-release-boot-'));
    const programs = join(directory, release, 'bin');
    const started = join(directory, 'started');
    const startedPrograms = () =>
      existsSync(started)
        ? readFileSync(started, 'utf8')
            .trim()
            .split('\n')
            .map((pid) => recordProcess(Number(pid)))
            .filter((program) => program !== undefined)
            .filter(({ pid }) => readProcessEntry(pid, 'cmdline')?.includes(directory) === true)
        : [];
    onTestFinished(() => {
      for (const program of startedPrograms()) signalProcess(program, 'SIGKILL');
      rmSync(directory, { recursive: true, force: true });
    });
    mkdirSync(programs, { recursive: true });
    writeFileSync(
      join(programs, 'stendar'),
      `#!${process.execPath}
process.on('SIGTERM', () => undefined);
require('node:fs').appendFileSync(${JSON.stringify(started)}, process.pid + '\\n');
setTimeout(() => undefined, ${programLifetimeMilliseconds});
`,
      { mode: 0o755 },
    );
    const tarball = join(directory, `${release}-linux-x64.tar.gz`);
    execFileSync('tar', ['-czf', tarball, '-C', directory, release], { timeout: 20_000 });

    const boot = spawnSync(
      process.execPath,
      [
        '--import',
        shortLimit,
        join(import.meta.dirname, 'release-boot.ts'),
        '--tarball',
        tarball,
        '--commit',
        'a'.repeat(40),
      ],
      {
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), TMPDIR: directory },
        timeout: 20_000,
        killSignal: 'SIGKILL',
      },
    );

    expect(boot.error).toBeUndefined();
    expect(boot.stderr).toContain('stendar --version did not finish in time');
    expect(boot.status).toBe(1);
    expect(readFileSync(started, 'utf8')).toMatch(/^\d+\n/u);
    expect(startedPrograms()).toEqual([]);
  },
);
