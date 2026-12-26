import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

import { processRunning } from '../../control/src/resources/process-signal.ts';
import { requireLane } from '../../tests/applicability.js';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';

const shortLimit = `data:text/javascript,${encodeURIComponent(`
  import childProcess from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  const { spawn } = childProcess;
  childProcess.spawn = (command, args, options) =>
    spawn(command, args, { ...options, timeout: options.timeout === 180_000 ? 1_000 : 60_000 });
  syncBuiltinESMExports();
`)}`;

const release = 'stendar-0.1.0-beta.1';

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
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const programs = join(directory, release, 'bin');
    const started = join(directory, 'started');
    mkdirSync(programs, { recursive: true });
    writeFileSync(
      join(programs, 'stendar'),
      `#!${process.execPath}
process.on('SIGTERM', () => undefined);
require('node:fs').appendFileSync(${JSON.stringify(started)}, process.pid + '\\n');
setInterval(() => undefined, 1_000);
`,
      { mode: 0o755 },
    );
    const tarball = join(directory, `${release}-linux-x64.tar.gz`);
    execFileSync('tar', ['-czf', tarball, '-C', directory, release]);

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
        timeout: 45_000,
      },
    );

    expect(boot.stderr).toContain('stendar --version did not finish in time');
    expect(boot.status).toBe(1);
    const programPids = readFileSync(started, 'utf8').trim().split('\n').map(Number);
    expect(programPids).not.toHaveLength(0);
    expect(programPids.filter((pid) => processRunning(pid))).toEqual([]);
  },
);
