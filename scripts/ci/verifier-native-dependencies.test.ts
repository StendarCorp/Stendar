import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requireLane } from '../../tests/applicability.js';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { fieldOf } from './unknown-fields.ts';

const workflow = new URL('../../.github/workflows/ci.yml', import.meta.url);
const root = fileURLToPath(new URL('../../', import.meta.url));
const runnerSourcePath = '/etc/apt/sources.list.d/ubuntu.sources';
const packages = ['ccache', 'libsecret-1-0', 'libsecret-1-dev', 'pkg-config'];
const index = '/dists/fixture/main/binary-amd64/Packages';
const firstPackage = `/pool/main/${packages[0] ?? ''}_`;
const devPackage = '/pool/main/libsecret-1-dev_';
const pacedGapMs = 3000;
const trickleGapMs = 2000;
const failure =
  'Could not acquire verifier native dependencies from the runner mirror or the Ubuntu archive.';

const available = (command: string) =>
  spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).status === 0;
const toolsPresent =
  process.platform === 'linux' && ['apt-get', 'gpg', 'gpgconf', 'timeout'].every(available);

const fakeSudo = `#!/usr/bin/env node
const { appendFileSync, readFileSync, readdirSync, rmSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { dirname, join } = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
if (args[0] === '-n') args.shift();
const apt = args.indexOf('apt-get');
const command = apt === -1 ? args : args.slice(apt + 1).filter((arg, i, all) => arg !== '-o' && all[i - 1] !== '-o');
const seen = readFileSync(process.env.REQUEST_LOG, 'utf8').split('\\n').filter(Boolean).length;
const archivesOption = args.find((arg) => arg.startsWith('Dir::Cache::Archives='));
const archivesAt = (directory) => readdirSync(directory).filter((name) => name.endsWith('.deb')).sort()
  .map((name) => [name, createHash('sha256').update(readFileSync(join(directory, name))).digest('hex')]);
if (args[0] === 'rm' && args[1] === '-rf' && args[2] === '--' && dirname(args[3]) === process.env.TMPDIR) {
  rmSync(args[3], { recursive: true, force: true });
} else {
  const offline = args.includes('--no-download');
  const archives = offline && archivesOption ? archivesAt(archivesOption.slice('Dir::Cache::Archives='.length)) : null;
  appendFileSync(process.env.SUDO_CALLS, JSON.stringify({ deadline: apt === -1 ? null : args.slice(0, apt), command, seen, archives }) + '\\n');
  if (apt === -1) process.exitCode = 1;
  else if (!offline) process.exitCode = spawnSync(args[0], args.slice(1), { stdio: 'inherit' }).status ?? 1;
}
`;

type Outcome = 'ok' | 'mismatch' | 'unavailable' | 'paced' | 'trickle';
type Behaviour = (path: string, attempt: number) => Outcome;
interface Mirror {
  readonly uri: string;
  readonly counts: Map<string, number>;
  behaviour: Behaviour;
}
interface Request {
  readonly mirror: string;
  readonly path: string;
  readonly outcome: Outcome;
}

interface Call {
  readonly deadline: string[] | null;
  readonly command: string[];
  readonly seen: number;
  readonly archives: [string, string][] | null;
}

const fixture = {
  directory: '',
  keyring: '',
  aptConfig: '',
  requestLog: '',
  archives: [] as [string, string][],
};
const requests: Request[] = [];
const mirrors: Mirror[] = [];
const servers: ReturnType<typeof createServer>[] = [];

function sh(command: string, args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: { ...isolatedChildEnvironment(), PATH: process.env.PATH ?? '', ...env },
  });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
}

function buildSignedRepository(directory: string) {
  const repository = join(directory, 'repository');
  const pool = join(repository, 'pool/main');
  const indexes = join(repository, 'dists/fixture/main/binary-amd64');
  mkdirSync(pool, { recursive: true });
  mkdirSync(indexes, { recursive: true });
  const stanzas = packages.map((name) => {
    const filename = `pool/main/${name}_1.0_amd64.deb`;
    const body = Buffer.from(`fixture archive for ${name}\n`);
    writeFileSync(join(repository, filename), body);
    fixture.archives.push([
      `${name}_1.0_amd64.deb`,
      createHash('sha256').update(body).digest('hex'),
    ]);
    return [
      `Package: ${name}`,
      'Version: 1.0',
      'Architecture: amd64',
      'Maintainer: Fixture <fixture@example.invalid>',
      'Description: fixture package',
      `Filename: ${filename}`,
      `Size: ${String(body.length)}`,
      `SHA256: ${createHash('sha256').update(body).digest('hex')}`,
    ].join('\n');
  });
  const packagesIndex = Buffer.from(`${stanzas.join('\n\n')}\n`);
  writeFileSync(join(indexes, 'Packages'), packagesIndex);
  const release = [
    'Origin: Fixture',
    'Suite: fixture',
    'Codename: fixture',
    'Architectures: amd64',
    'Components: main',
    'Date: Thu, 01 Jan 2026 00:00:00 UTC',
    'SHA256:',
    ` ${createHash('sha256').update(packagesIndex).digest('hex')} ${String(packagesIndex.length)} main/binary-amd64/Packages`,
    '',
  ].join('\n');
  writeFileSync(join(repository, 'dists/fixture/Release'), release);
  const gnupg = join(directory, 'gnupg');
  mkdirSync(gnupg, { mode: 0o700 });
  const env = { GNUPGHOME: gnupg };
  sh(
    'gpg',
    ['--batch', '--passphrase', '', '--quick-gen-key', 'Fixture', 'ed25519', 'sign', 'never'],
    env,
  );
  sh('gpg', ['--batch', '--output', fixture.keyring, '--export'], env);
  sh(
    'gpg',
    [
      '--batch',
      '--clearsign',
      '--output',
      join(repository, 'dists/fixture/InRelease'),
      join(repository, 'dists/fixture/Release'),
    ],
    env,
  );
  sh('gpgconf', ['--kill', 'all'], env);
  return repository;
}

function serveMirror(repository: string): Promise<Mirror> {
  const counts = new Map<string, number>();
  const mirror = { uri: '', counts, behaviour: (() => 'ok') as Behaviour };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const path = new URL(request.url ?? '/', 'http://fixture').pathname;
    const attempt = (counts.get(path) ?? 0) + 1;
    counts.set(path, attempt);
    let body: Buffer;
    try {
      body = readFileSync(join(repository, path));
    } catch {
      response.writeHead(404).end();
      return;
    }
    const outcome = mirror.behaviour(path, attempt);
    requests.push({ mirror: mirror.uri, path, outcome });
    appendFileSync(fixture.requestLog, `${path}\n`);
    if (outcome === 'unavailable') {
      response.writeHead(503).end();
      return;
    }
    if (outcome === 'paced' || outcome === 'trickle') {
      servePaced(response, body, outcome);
      return;
    }
    const served = outcome === 'mismatch' ? Buffer.concat([body, Buffer.from('\n')]) : body;
    response.writeHead(200, { 'Content-Length': String(served.length) }).end(served);
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      mirror.uri = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
      resolve(mirror);
    });
  });
}

function servePaced(response: ServerResponse, body: Buffer, outcome: 'paced' | 'trickle') {
  const third = Math.ceil(body.length / 3);
  const pieces =
    outcome === 'paced'
      ? [body.subarray(0, third), body.subarray(third, 2 * third), body.subarray(2 * third)]
      : [...body.subarray(0, body.length - 1)].map((byte) => Buffer.from([byte]));
  response.writeHead(200, { 'Content-Length': String(body.length) });
  let next = 0;
  const send = () => {
    const piece = pieces[next];
    next += 1;
    if (piece === undefined) {
      clearInterval(timer);
      return;
    }
    if (outcome === 'paced' && next === pieces.length) {
      clearInterval(timer);
      response.end(piece);
      return;
    }
    response.write(piece);
  };
  const timer = setInterval(send, outcome === 'paced' ? pacedGapMs : trickleGapMs);
  response.on('close', () => {
    clearInterval(timer);
  });
  send();
}

function nativeSetup(job: string): string {
  const { jobs } = load(readFileSync(workflow, 'utf8')) as { readonly jobs: unknown };
  const steps = fieldOf(fieldOf(jobs, job), 'steps');
  if (!Array.isArray(steps)) throw new Error('Expected source verifier steps');
  const step: unknown = steps.find(
    (value: unknown) => fieldOf(value, 'name') === 'Install Linux native dependency headers',
  );
  const run = fieldOf(step, 'run');
  if (typeof run !== 'string') throw new Error('Expected the source verifier native setup command');
  return run.replace(runnerSourcePath, '"$TEST_UBUNTU_SOURCES"');
}

const sourcesFor = (uri: string) => `Types: deb
URIs: ${uri}
Suites: fixture
Components: main
Architectures: amd64
Signed-By: ${fixture.keyring}
`;

async function runNativeSetup(
  behaviours: readonly [Behaviour, Behaviour],
  { job = 'verify-stendar', uri }: { job?: string; uri?: string | undefined } = {},
) {
  const [preferred, other] = mirrors as [Mirror, Mirror];
  preferred.behaviour = behaviours[0];
  other.behaviour = behaviours[1];
  preferred.counts.clear();
  other.counts.clear();
  requests.length = 0;
  const run = mkdtempSync(join(fixture.directory, 'run-'));
  chmodSync(run, 0o755);
  fixture.requestLog = join(run, 'requests.log');
  writeFileSync(fixture.requestLog, '');
  const scratch = join(run, 'scratch');
  const bin = join(run, 'bin');
  mkdirSync(scratch);
  mkdirSync(bin);
  writeFileSync(join(bin, 'sudo'), fakeSudo, { mode: 0o700 });
  const mirrorList = join(run, 'apt-mirrors.txt');
  writeFileSync(mirrorList, `${other.uri}\tpriority:2\n${preferred.uri}\tpriority:1\n`);
  const sources = sourcesFor(uri ?? `mirror+file:${mirrorList}`);
  const sourcesPath = join(run, 'ubuntu.sources');
  writeFileSync(sourcesPath, sources);
  const calls = join(run, 'sudo-calls.jsonl');
  writeFileSync(calls, '');
  const child = spawn(
    'bash',
    ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', nativeSetup(job)],
    {
      cwd: root,
      env: {
        ...isolatedChildEnvironment(),
        PATH: [bin, dirname(process.execPath), process.env.PATH ?? ''].join(delimiter),
        TMPDIR: scratch,
        TEST_UBUNTU_SOURCES: sourcesPath,
        SUDO_CALLS: calls,
        REQUEST_LOG: fixture.requestLog,
        APT_CONFIG: fixture.aptConfig,
      },
    },
  );
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const status = await new Promise<number | null>((resolve) => {
    child.on('close', resolve);
  });
  const recorded = readFileSync(calls, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Call);
  const observed = [...requests];
  return {
    status,
    stderr,
    preferred: preferred.uri,
    other: other.uri,
    calls: recorded.map(({ deadline, command }) => ({ deadline, command })),
    during: (call: number) =>
      observed.slice(recorded[call]?.seen ?? 0, recorded[call + 1]?.seen ?? observed.length),
    archivesAtInstall: recorded.find((call) => call.archives !== null)?.archives ?? null,
    requests: observed,
    sourcesUnchanged: readFileSync(sourcesPath, 'utf8') === sources,
    scratch: readdirSync(scratch),
  };
}

const update = {
  deadline: ['timeout', '--kill-after=5s', '60s'],
  command: ['--error-on=any', 'update'],
};
const download = {
  deadline: ['timeout', '--kill-after=5s', '30s'],
  command: ['--download-only', 'install', '-y', ...packages],
};
const install = { deadline: [], command: ['--no-download', 'install', '-y', ...packages] };
const always =
  (outcome: Outcome, path?: string): Behaviour =>
  (requested) =>
    path === undefined || requested.startsWith(path) ? outcome : 'ok';
const firstTime =
  (outcome: Outcome, path: string): Behaviour =>
  (requested, attempt) =>
    requested.startsWith(path) && attempt === 1 ? outcome : 'ok';
const served = (run: { requests: readonly Request[] }, path: string) =>
  run.requests.filter((request) => request.path.startsWith(path));
const pool = (requests: readonly Request[]) =>
  requests.filter((request) => request.path.startsWith('/pool/'));

describe('source verifier native dependencies', () => {
  beforeAll(async () => {
    if (!toolsPresent) return;
    fixture.directory = mkdtempSync(join(tmpdir(), 'verifier-native-dependencies-'));
    chmodSync(fixture.directory, 0o755);
    fixture.keyring = join(fixture.directory, 'fixture-keyring.gpg');
    const repository = buildSignedRepository(fixture.directory);
    const empty = join(fixture.directory, 'empty');
    mkdirSync(empty);
    writeFileSync(join(fixture.directory, 'status'), '');
    fixture.aptConfig = join(fixture.directory, 'apt.conf');
    writeFileSync(
      fixture.aptConfig,
      [
        `Dir::Etc::Parts "${empty}";`,
        `Dir::Etc::PreferencesParts "${empty}";`,
        `Dir::State::status "${join(fixture.directory, 'status')}";`,
        'APT::Architecture "amd64";',
        'APT::Architectures { "amd64"; };',
        'APT::Sandbox::User "root";',
        'Debug::NoLocking "true";',
        '',
      ].join('\n'),
    );
    mirrors.push(await serveMirror(repository), await serveMirror(repository));
  });

  afterAll(async () => {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => {
              resolve();
            });
          }),
      ),
    );
    if (fixture.directory) rmSync(fixture.directory, { recursive: true, force: true });
  });

  it('takes an index from the next runner mirror when the preferred mirror is mid-sync', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: toolsPresent,
      reason: 'the prerequisite step runs APT on the Linux runner',
    });
    const run = await runNativeSetup([firstTime('mismatch', index), always('ok')]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).not.toContain('Retrying');
    expect(served(run, index)).toEqual([
      { mirror: run.preferred, path: index, outcome: 'mismatch' },
      { mirror: run.other, path: index, outcome: 'ok' },
    ]);
    expect(run.calls).toEqual([update, download, install]);
    expect(run.sourcesUnchanged).toBe(true);
    expect(run.scratch).toEqual([]);
  });

  it('retries with the next mirror first when every mirror served a mid-sync index', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: toolsPresent,
      reason: 'the prerequisite step runs APT on the Linux runner',
    });
    const run = await runNativeSetup([always('mismatch', index), firstTime('mismatch', index)]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain(`Retrying with ${run.other} first.`);
    expect(served(run, index).map((request) => [request.mirror, request.outcome])).toEqual([
      [run.preferred, 'mismatch'],
      [run.other, 'mismatch'],
      [run.other, 'ok'],
    ]);
    expect(run.calls).toEqual([update, update, download, install]);
    expect(served({ requests: run.during(1) }, index)[0]?.mirror).toBe(run.other);
  });

  it('downloads again with the next mirror first without refetching indexes', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: toolsPresent,
      reason: 'the prerequisite step runs APT on the Linux runner',
    });
    const run = await runNativeSetup([
      always('unavailable', '/pool/'),
      firstTime('unavailable', '/pool/'),
    ]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain(`Retrying with ${run.other} first.`);
    expect(served(run, '/dists/fixture/InRelease')).toHaveLength(1);
    expect(run.calls).toEqual([update, download, download, install]);
    const retried = pool(run.during(2));
    expect(retried[0]?.mirror).toBe(run.other);
    expect(retried.map((request) => [request.mirror, request.outcome])).toEqual(
      packages.map(() => [run.other, 'ok']),
    );
    expect(run.archivesAtInstall).toEqual(fixture.archives);
  });

  it('waits for a slow mirror that keeps delivering within its deadline', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: toolsPresent,
      reason: 'the prerequisite step runs APT on the Linux runner',
    });
    const run = await runNativeSetup([always('paced', firstPackage), always('ok')]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).not.toContain('Retrying');
    expect(run.calls).toEqual([update, download, install]);
    expect(pool(run.requests).map((request) => [request.mirror, request.outcome])).toEqual([
      [run.preferred, 'paced'],
      ...packages.slice(1).map(() => [run.preferred, 'ok']),
    ]);
    expect(run.archivesAtInstall).toEqual(fixture.archives);
  });

  it('moves to the next mirror when a download outruns its deadline', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: toolsPresent,
      reason: 'the prerequisite step runs APT on the Linux runner',
    });
    const run = await runNativeSetup([always('trickle', firstPackage), always('ok')]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain(`Retrying with ${run.other} first.`);
    expect(run.calls).toEqual([update, download, download, install]);
    const first = pool(run.during(1))[0];
    expect([first?.mirror, first?.outcome]).toEqual([run.preferred, 'trickle']);
    expect(first?.path.startsWith(firstPackage)).toBe(true);
    const retried = pool(run.during(2));
    expect(retried[0]?.mirror).toBe(run.other);
    expect(retried.every((request) => request.mirror === run.other)).toBe(true);
    expect(run.archivesAtInstall).toEqual(fixture.archives);
    expect(run.scratch).toEqual([]);
  }, 60000);

  it('only requires ccache on jobs that use the compiler cache', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: toolsPresent,
      reason: 'the prerequisite step runs APT on the Linux runner',
    });
    const ccache = '/pool/main/ccache_';
    const unavailable = always('unavailable', ccache);
    const release = await runNativeSetup([unavailable, unavailable], { job: 'release-installed' });
    expect(release.status, release.stderr).toBe(0);
    expect(served(release, ccache)).toEqual([]);
    expect(release.archivesAtInstall).toEqual(
      fixture.archives.filter(([name]) => !name.startsWith('ccache_')),
    );

    const cached = await runNativeSetup([unavailable, unavailable]);
    expect(cached.status).toBe(1);
    expect(cached.stderr).toContain(failure);
    expect(cached.calls).toEqual([update, download, download]);
    expect(new Set(served(cached, ccache).map(({ mirror }) => mirror))).toEqual(
      new Set([cached.preferred, cached.other]),
    );
    expect(cached.archivesAtInstall).toBeNull();
  });

  it('fails without installing when one package stays unavailable on every mirror', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: toolsPresent,
      reason: 'the prerequisite step runs APT on the Linux runner',
    });
    const run = await runNativeSetup([
      always('unavailable', devPackage),
      always('unavailable', devPackage),
    ]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(failure);
    expect(run.calls).toEqual([update, download, download]);
    expect(pool(run.requests).filter((request) => request.outcome === 'ok')).not.toEqual([]);
    expect(served(run, devPackage).every((request) => request.outcome === 'unavailable')).toBe(
      true,
    );
    expect(run.archivesAtInstall).toBeNull();
    expect(run.sourcesUnchanged).toBe(true);
    expect(run.scratch).toEqual([]);
  });

  it('fails without installing when every mirror stays unavailable', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: toolsPresent,
      reason: 'the prerequisite step runs APT on the Linux runner',
    });
    const run = await runNativeSetup([always('unavailable'), always('unavailable')]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(failure);
    expect(run.calls).toEqual([update, update]);
    expect(run.sourcesUnchanged).toBe(true);
    expect(run.scratch).toEqual([]);
  });

  it('reports sources without a runner mirror list instead of retrying the same source', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: toolsPresent,
      reason: 'the prerequisite step runs APT on the Linux runner',
    });
    const run = await runNativeSetup([always('unavailable'), always('ok')], {
      uri: mirrors[0]?.uri,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('Could not use a fallback mirror order');
    expect(run.calls).toEqual([update]);
    expect(run.scratch).toEqual([]);
  });
});
