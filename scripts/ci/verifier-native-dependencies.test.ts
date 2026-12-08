import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { requireLane } from '../../tests/applicability.js';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { fieldOf } from './unknown-fields.ts';

const workflow = new URL('../../.github/workflows/ci.yml', import.meta.url);
const root = fileURLToPath(new URL('../../', import.meta.url));
const runnerSourcePath = '/etc/apt/sources.list.d/ubuntu.sources';

const mirror = 'mirror+file:/etc/apt/apt-mirrors.txt';
const archive = 'https://archive.ubuntu.com/ubuntu/';
const runnerSources = `Types: deb
URIs: ${mirror}
Suites: noble noble-updates noble-backports
Components: main restricted universe multiverse
Architectures: amd64
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: ${mirror}
Suites: noble-security
Components: main restricted universe multiverse
Architectures: amd64
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb-src
URIs: https://security.ubuntu.com/ubuntu/
Suites: noble-security
Components: main restricted
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
`;

const fakeSudo = `#!/usr/bin/env node
const { appendFileSync, readFileSync, rmSync } = require('node:fs');
const { dirname } = require('node:path');

function run(args) {
  if (args[0] === '-n') args.shift();
  if (args[0] === 'rm' && args[1] === '-rf' && args[2] === '--' && dirname(args[3]) === process.env.TMPDIR) {
    rmSync(args[3], { recursive: true, force: true });
    return 0;
  }
  const apt = args.indexOf('apt-get');
  if (apt === -1) {
    appendFileSync(process.env.APT_CALLS, JSON.stringify({ privilegedCommand: args }) + '\\n');
    return 0;
  }
  const options = args.flatMap((arg, index) => arg === '-o' ? [args[index + 1]] : []);
  const source = options.find(option => option.startsWith('Dir::Etc::SourceList='));
  const sources = source ? readFileSync(source.split('=')[1], 'utf8') : '';
  const command = args.slice(apt + 1).filter((arg, index, values) => arg !== '-o' && values[index - 1] !== '-o');
  const route = sources.includes('https://archive.ubuntu.com/ubuntu/') ? 'archive' : 'runner';
  const localOptions = ['Dir::Etc::SourceList', 'Dir::Etc::SourceParts', 'Dir::State::Lists', 'Dir::Cache::Archives'];
  const settings = options.map(option => {
    const [key, value] = option.split('=');
    return localOptions.includes(key) && value.startsWith(process.env.TMPDIR + '/') ? key + '=temporary' : option;
  }).sort();
  appendFileSync(process.env.APT_CALLS, JSON.stringify({
    route, sources, command, deadline: args.slice(0, apt), settings,
  }) + '\\n');
  if (route === 'runner' && command.includes('--download-only') && process.env.APT_OUTCOME === 'archive') return 124;
  if (command.includes('update') && process.env.APT_OUTCOME === 'neither') return 100;
  return 0;
}

process.exitCode = run(process.argv.slice(2));
`;

function nativeSetup(): string {
  const jobs = fieldOf(load(readFileSync(workflow, 'utf8')), 'jobs');
  const steps = fieldOf(fieldOf(jobs, 'verify-stendar'), 'steps');
  if (!Array.isArray(steps)) throw new Error('Expected source verifier steps');
  const step: unknown = steps.find(
    (value: unknown) => fieldOf(value, 'name') === 'Install Linux native dependency headers',
  );
  const run = fieldOf(step, 'run');
  if (typeof run !== 'string') throw new Error('Expected the source verifier native setup command');
  return run.replace(runnerSourcePath, '"$TEST_UBUNTU_SOURCES"');
}

function runNativeSetup(outcome: 'runner' | 'archive' | 'neither', sources = runnerSources) {
  const fixture = mkdtempSync(join(tmpdir(), 'verifier-native-dependencies-'));
  try {
    const scratch = join(fixture, 'scratch');
    const source = join(fixture, 'ubuntu.sources');
    const log = join(fixture, 'apt-calls.jsonl');
    mkdirSync(scratch);
    writeFileSync(source, sources);
    writeFileSync(log, '');
    writeFileSync(join(fixture, 'sudo'), fakeSudo, { mode: 0o700 });
    const result = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', nativeSetup()],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 5000,
        env: {
          ...isolatedChildEnvironment(),
          PATH: [fixture, dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
          TMPDIR: scratch,
          TEST_UBUNTU_SOURCES: source,
          APT_CALLS: log,
          APT_OUTCOME: outcome,
        },
      },
    );
    const calls = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line): unknown => JSON.parse(line));
    return {
      result,
      calls,
      originalSources: readFileSync(source, 'utf8'),
      scratch: readdirSync(scratch),
    };
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

const packages = ['libsecret-1-0', 'libsecret-1-dev', 'pkg-config'];
const update = ['--error-on=any', 'update'];
const download = ['--download-only', 'install', '-y', ...packages];
const install = ['--no-download', 'install', '-y', ...packages];

const aptCall = (route: string, command: readonly string[], deadline: readonly string[]) => ({
  route,
  command,
  deadline,
  sources: route === 'runner' ? runnerSources : runnerSources.replaceAll(mirror, archive),
  settings: [
    'Dir::Etc::SourceList=temporary',
    'Dir::Etc::SourceParts=temporary',
    'Dir::State::Lists=temporary',
    'Dir::Cache::Archives=temporary',
    'Dir::Cache::pkgcache=',
    'Dir::Cache::srcpkgcache=',
    'Acquire::Retries=0',
    'Acquire::http::Timeout=10',
    'Acquire::https::Timeout=10',
  ].sort(),
});

const updateDeadline = ['timeout', '--kill-after=5s', '60s'];
const downloadDeadline = ['timeout', '--kill-after=5s', '30s'];

describe('source verifier native dependencies', () => {
  it('uses the runner source and installs offline after the bounded download succeeds', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the prerequisite step targets the Linux runner',
    });
    const run = runNativeSetup('runner');
    expect(run.result.status, run.result.stderr).toBe(0);
    expect(run.calls).toEqual([
      aptCall('runner', update, updateDeadline),
      aptCall('runner', download, downloadDeadline),
      aptCall('runner', install, []),
    ]);
    expect(run.originalSources).toBe(runnerSources);
    expect(run.scratch).toEqual([]);
  });

  it('switches the Ubuntu mirror URIs after a download timeout and keeps APT trust settings', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the prerequisite step targets the Linux runner',
    });
    const run = runNativeSetup('archive');
    expect(run.result.status, run.result.stderr).toBe(0);
    expect(run.calls).toEqual([
      aptCall('runner', update, updateDeadline),
      aptCall('runner', download, downloadDeadline),
      aptCall('archive', update, updateDeadline),
      aptCall('archive', download, downloadDeadline),
      aptCall('archive', install, []),
    ]);
    expect(run.originalSources).toBe(runnerSources);
    expect(run.scratch).toEqual([]);
  });

  it('fails after both acquisition routes fail and leaves dpkg untouched', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the prerequisite step targets the Linux runner',
    });
    const run = runNativeSetup('neither');
    expect(run.result.status).toBe(1);
    expect(run.result.stderr).toContain('Could not acquire verifier native dependencies');
    expect(run.calls).toEqual([
      aptCall('runner', update, updateDeadline),
      aptCall('archive', update, updateDeadline),
    ]);
    expect(run.scratch).toEqual([]);
  });

  it('reports an unsupported mirror layout without retrying the original source', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the prerequisite step targets the Linux runner',
    });
    const sources = runnerSources.replaceAll(mirror, 'mirror+file:/etc/apt/other-mirrors.txt');
    const run = runNativeSetup('neither', sources);
    expect(run.result.status).toBe(1);
    expect(run.result.stderr).toContain('Could not use the Ubuntu archive fallback');
    expect(run.calls).toEqual([{ ...aptCall('runner', update, updateDeadline), sources }]);
    expect(run.originalSources).toBe(sources);
    expect(run.scratch).toEqual([]);
  });
});
