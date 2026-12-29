import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import { addAbortListener } from 'node:events';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import { generateKeyPairSync } from 'node:crypto';

import {
  daemonRunRecordPath,
  readDaemonRunRecord,
  writeDaemonRunRecord,
  readHostBootIdentity,
} from '@stendar/client-protocol/installation';
import * as processes from '@stendar/control/resources/process-signal';
import { openVenueStore } from '@stendar/verification-venue';
import {
  openCoinbaseFixture,
  CoinbaseFixtureConfigurationSchema,
  type CoinbaseFixtureConfigurationInput,
} from '@stendar/verification-venue/coinbase';
import { Effect, Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { requireLane } from '../../../tests/applicability.js';
import { openFakeCoinbaseWorld } from '../src/fake-coinbase/world.js';
import { openMcpStdioSession } from '../src/mcp-stdio-client.js';
import * as composed from '../src/composed-client.js';
import { healthSchema } from '../src/daemon-http.js';
import { inheritedProcessEnvironment } from '../src/process-environment.js';
import { coinbaseFixtureReader } from '../src/coinbase-fixture-support.js';
import { runVerifier, scenarioDeclarationFailures, selectScenarios } from '../src/runner.js';
import { productionScenarios } from '../src/scenarios/registry.js';
import { defaultScriptCommand, utilLinuxScriptAvailable } from '../src/terminal-driver.js';
import {
  scenarioApplies,
  type InvariantResult,
  type RunVerifierInput,
  type ScenarioModule,
} from '../src/types.js';
import { matching } from '../../../tests/matchers.js';
import {
  processRunning,
  recordProcess,
  signalProcess,
  type RecordedProcess,
} from '@stendar/control/resources/process-signal';

const packageRoot = join(import.meta.dirname, '..');
const fakeDaemon = join(packageRoot, 'tests', 'fake-daemon.ts');
const fakeCli = join(packageRoot, 'tests', 'fake-cli.ts');
const dirs: string[] = [];
const pids: RecordedProcess[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'verify-stendar-test-'));
  dirs.push(directory);
  return directory;
}

function remember(pid: number | undefined): void {
  const owned = pid === undefined ? undefined : recordProcess(pid);
  if (owned !== undefined) pids.push(owned);
}

function scenario(
  name: string,
  invariantIds: readonly string[],
  mutation: NonNullable<ScenarioModule['phases']['mutation']>,
  prerequisites: readonly string[] = [],
): ScenarioModule {
  return {
    name,
    invariantIds,
    prerequisites,
    applicability: {
      local: true,
      ci: ['ubuntu'],
      build: 'any',
      platforms: ['linux'],
      terminal: 'none',
    },
    artifacts: [],
    ownedProcess: 'runner-daemon',
    daemon: { kind: 'production-entry' },
    phases: { mutation },
  };
}

type VenueConfiguration = Extract<
  ScenarioModule['daemon'],
  { kind: 'verification-entry' }
>['venueConfiguration'];

const venueConfiguration: VenueConfiguration = {
  revision: 'verification-venue-config.v1',
  accounts: [
    {
      accountId: 'venue-account-1',
      cash: [{ asset: 'USD', amount: '1000' }],
      holdings: [{ asset: 'VTK', quantity: '5' }],
    },
  ],
  instruments: [{ baseAsset: 'VTK', quoteAsset: 'USD', bid: '0.99', ask: '1.01' }],
  feePerFill: '0.05',
  maximumFillsPerOrder: 4,
};

function verificationScenario(
  name: string,
  invariantIds: readonly string[],
  mutation: NonNullable<ScenarioModule['phases']['mutation']>,
  configuration: VenueConfiguration = venueConfiguration,
): ScenarioModule {
  return {
    ...scenario(name, invariantIds, mutation),
    applicability: {
      local: true,
      ci: ['ubuntu'],
      build: 'workspace',
      platforms: ['linux'],
      terminal: 'none',
    },
    daemon: { kind: 'verification-entry', venueConfiguration: configuration },
  };
}

function readEnvironmentLog(
  path: string,
): { readonly pid: number; readonly config: string; readonly coinbaseConfig: string }[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [pid = '', config = '', coinbaseConfig = ''] = line.split(' ');
      return { pid: Number(pid), config, coinbaseConfig };
    });
}

function passed(id: string): InvariantResult {
  return { id, status: 'passed' };
}

async function reservePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('port unavailable'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function withFailedLivenessRead<T>(
  target: () => number | undefined,
  run: (denied: Promise<number>) => Promise<T>,
  failure: 'denied' | 'missing' | 'malformed' = 'denied',
  entry: 'stat' | 'cmdline' = 'stat',
) {
  const read = fs.readFileSync;
  let rejected: number | undefined;
  const denied = Promise.withResolvers<number>();
  const spy = vi
    .spyOn(fs, 'readFileSync')
    .mockImplementation((...args: Parameters<typeof read>) => {
      const path = args[0];
      if (
        rejected === undefined &&
        typeof path === 'string' &&
        path.startsWith('/proc/') &&
        path.endsWith('/' + entry)
      ) {
        const pid = target();
        if (pid !== undefined && path === `/proc/${pid}/${entry}`) {
          rejected = pid;
          denied.resolve(pid);
          if (failure === 'malformed') return Buffer.from('invalid process statistics');
          if (failure === 'missing')
            throw Object.assign(new Error('missing stat'), { code: 'ENOENT' });
          throw Object.assign(new Error('cannot observe launched process'), { code: 'EACCES' });
        }
      }
      return read(...args);
    });
  syncBuiltinESMExports();
  try {
    const result = await run(denied.promise);
    return { result, rejected };
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
}

function positivePidIn(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const pid = Number(readFileSync(path, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function readPid(path: string): number {
  const pid = positivePidIn(path);
  if (pid === undefined) throw new Error(`${path} holds no positive pid`);
  return pid;
}

const pidFileBudgetMs = 10_000;

async function waitForPid(path: string, child?: ChildProcess): Promise<number> {
  const started = Date.now();
  let pid = positivePidIn(path);
  while (pid === undefined) {
    if (child !== undefined && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(
        `process ${String(child.pid)} exited (${String(child.exitCode ?? child.signalCode)}) before ${path} held a positive pid`,
      );
    }
    if (Date.now() - started > pidFileBudgetMs) {
      throw new Error(
        `${path} held no positive pid within ${pidFileBudgetMs} ms; an empty or non-numeric pid file is rejected, because an empty file reads as 0 and signalling PID 0 would signal the process group`,
      );
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    pid = positivePidIn(path);
  }
  return pid;
}

afterEach(() => {
  for (const owned of pids.splice(0)) {
    signalProcess(owned, 'SIGKILL');
  }
  for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function baseInput(root: string, evidence: string, scratch: string) {
  return {
    root,
    evidenceRoot: evidence,
    scratchRoot: scratch,
    releaseScratch: false,
    daemonEntry: fakeDaemon,
    cliEntry: fakeCli,
    startupIntervalMs: 20,
    suppressMarker: true,
    os: 'linux' as const,
    context: 'local' as const,
  };
}

function fakeInstalledRelease(): {
  readonly bin: string;
  readonly root: string;
  readonly program: string;
} {
  const home = temporaryDirectory();
  const root = join(home, '.local', 'share', 'stendar', 'releases', '0.1.0-beta.7');
  mkdirSync(join(root, 'bin'), { recursive: true });
  const launcher = `case "$1" in setup|daemon) exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeCli)} "$@" ;; esac\n`;
  for (const [name, marker, launches] of [
    ['stendar', 'installed-cli', launcher],
    ['stendar-mcp-stdio', 'installed-mcp', ''],
  ] as const) {
    writeFileSync(join(root, 'bin', name), `#!/bin/sh\n${launches}echo ${marker} "$@"\n`);
    chmodSync(join(root, 'bin', name), 0o755);
  }
  symlinkSync('releases/0.1.0-beta.7', join(home, '.local', 'share', 'stendar', 'current'));
  const bin = join(home, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  for (const name of ['stendar', 'stendar-mcp-stdio']) {
    symlinkSync(join(home, '.local', 'share', 'stendar', 'current', 'bin', name), join(bin, name));
  }
  return {
    bin,
    root: realpathSync(root),
    program: join(realpathSync(root), 'bin', 'stendar'),
  };
}

const harnessSteadyStateBudgetMs = 20_000;
const neverMatchedStartupTimeoutMs = 1_000;
const lateListenMs = 1_500;
const delayedListenMs = 6_000;
const slowDaemonStopMs = 7_000;

function spawnLifetimeHarness(input: {
  readonly evidence: string;
  readonly scratch: string;
  readonly ready: string;
  readonly restart?: boolean;
  readonly driver?: 'terminal' | 'mcp';
  readonly front?: string;
  readonly helpers?: string | undefined;
  readonly daemonEnvironment: Record<string, string>;
}): {
  readonly child: ReturnType<typeof spawn>;
  readonly output: () => string;
  readonly exitLabel: () => string | undefined;
} {
  let output = '';
  let exitLabel: string | undefined;
  const child = spawn(process.execPath, [join(packageRoot, 'tests', 'lifetime-harness.ts')], {
    cwd: packageRoot,
    env: {
      ...inheritedProcessEnvironment(),
      STENDAR_VERIFY_HARNESS_READY: input.ready,
      STENDAR_VERIFY_HARNESS_DRIVER: input.driver,
      STENDAR_VERIFY_HARNESS_FRONT: input.front,
      STENDAR_VERIFY_HARNESS_HELPERS: input.helpers,
      STENDAR_VERIFY_HARNESS_RESTART: input.restart ? '1' : '0',
      STENDAR_VERIFY_HARNESS_INPUT: JSON.stringify({
        ...baseInput(packageRoot, input.evidence, input.scratch),
        startupTimeoutMs: harnessSteadyStateBudgetMs,
        daemonEnvironment: input.daemonEnvironment,
      }),
    },
  });
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    output += chunk;
  });
  child.once('exit', (code, signal) => {
    exitLabel = String(code ?? signal);
  });
  if (child.exitCode !== null || child.signalCode !== null) {
    exitLabel = String(child.exitCode ?? child.signalCode);
  }
  return { child, output: () => output, exitLabel: () => exitLabel };
}

async function waitForHarnessSteadyState(
  harness: ReturnType<typeof spawnLifetimeHarness>,
  readyPath: string,
): Promise<void> {
  const started = Date.now();
  while (!existsSync(readyPath)) {
    const exitLabel = harness.exitLabel();
    if (exitLabel !== undefined) {
      throw new Error(`runner exited before steady state (${exitLabel}): ${harness.output()}`);
    }
    if (Date.now() - started > harnessSteadyStateBudgetMs) {
      throw new Error(`runner did not reach steady state: ${harness.output()}`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}

describe('verify-stendar scenario runner', () => {
  it('lists every selected invariant as passed', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')]),
        scenario('beta', ['beta-ready'], async () => [passed('beta-ready')]),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(0);
    expect(result.summary.scenarios.map((entry) => entry.name)).toEqual(['alpha', 'beta']);
    expect(
      result.summary.scenarios.flatMap((entry) =>
        entry.invariants.map((invariant) => invariant.id),
      ),
    ).toEqual(['alpha-ready', 'beta-ready']);
    expect(
      result.summary.scenarios.every((entry) =>
        entry.invariants.every((invariant) => invariant.status === 'passed'),
      ),
    ).toBe(true);
  });

  it('restarts the owned daemon on the same scratch state and releases the replacement', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    let firstPid = 0;
    let secondPid = 0;
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('restart', ['replacement-ready'], async (context) => {
          firstPid = readPid(pidFile);
          remember(firstPid);
          await context.restartDaemon();
          secondPid = readPid(pidFile);
          remember(secondPid);
          return [passed('replacement-ready')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    expect(result.exitCode).toBe(0);
    expect(secondPid).not.toBe(firstPid);
    expect(processRunning(firstPid)).toBe(false);
    expect(processRunning(secondPid)).toBe(false);
  });

  it('reports a launch-to-ready time for the replacement daemon that is positive and no longer than the whole restart', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const timings: number[] = [];
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('restart', ['replacement-timed'], async (context) => {
          remember(readPid(pidFile));
          const started = performance.now();
          const restart = await context.restartDaemon();
          timings.push(restart.launchToReadyMilliseconds, performance.now() - started);
          remember(readPid(pidFile));
          return [passed('replacement-timed')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    const [launchToReady = 0, wholeRestart = 0] = timings;
    expect(result.exitCode).toBe(0);
    expect(launchToReady).toBeGreaterThan(0);
    expect(launchToReady).toBeLessThanOrEqual(wholeRestart);
  });

  it.each([
    { build: 'workspace', installed: () => ({}) },
    {
      build: 'installed',
      installed: () => ({ build: 'installed' as const, installedBin: fakeInstalledRelease().bin }),
    },
  ])(
    'creates the $build production installation through setup and restarts it through daemon start',
    async ({ installed }) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const pidFile = join(evidence, 'daemon.pid');
      const launchLog = join(evidence, 'launches.log');
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        ...installed(),
        scenarios: [
          scenario('restart', ['restarted'], async (context) => {
            remember(context.daemonPid);
            await context.restartDaemon();
            remember(readPid(pidFile));
            return [passed('restarted')];
          }),
        ],
        daemonEnvironment: {
          STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
          STENDAR_VERIFY_FAKE_CLI_LOG: launchLog,
        },
      });
      expect(result.exitCode).toBe(0);
      expect(
        readFileSync(launchLog, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line): unknown => JSON.parse(line)),
      ).toEqual([
        {
          launcher: [
            'setup',
            '--route',
            'global',
            '--recovery-codes',
            'decline',
            '--automation',
            '--unlock-secret-fd',
            '3',
          ],
          unlock: true,
          enrollment: true,
        },
        {
          launcher: ['daemon', 'start', '--unlock-secret-fd', '3', '--automation'],
          unlock: true,
          enrollment: false,
        },
      ]);
    },
  );

  it('adopts the daemon that the setup run record names', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    let recordedPid: number | undefined;
    let adoptedPid: number | undefined;
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('adopt', ['adopted'], async (context) => {
          remember(context.daemonPid);
          adoptedPid = context.daemonPid;
          const recorded = readDaemonRunRecord(join(context.scratchRoot, 'state'));
          recordedPid =
            recorded.kind === 'present' && 'pid' in recorded.record
              ? recorded.record.pid
              : undefined;
          return [passed('adopted')];
        }),
      ],
    });
    expect(result.exitCode).toBe(0);
    expect(adoptedPid).toBeDefined();
    expect(recordedPid).toBe(adoptedPid);
  });

  it('fails the run and signals nothing when setup exits nonzero after it started a daemon', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    let ran = false;
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => {
          ran = true;
          return [passed('alpha-ready')];
        }),
      ],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
        STENDAR_VERIFY_FAKE_CLI_EXIT: '4',
      },
    });
    const daemonPid = await waitForPid(pidFile);
    remember(daemonPid);
    expect(result.exitCode).not.toBe(0);
    expect(ran).toBe(false);
    expect(result.summary.cleanup).toBe('refused-signal');
    expect(result.refusedSignals).toContain(daemonPid);
    expect(existsSync(signalLog)).toBe(false);
  });

  it('offers descriptor enrollment only to a verification scenario', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const offered: Record<string, boolean> = {};
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      verificationDaemonEntry: fakeDaemon,
      scenarios: [
        scenario('production', ['production-ready'], async (context) => {
          remember(context.daemonPid);
          offered.production = context.enrollThroughDescriptor !== undefined;
          return [passed('production-ready')];
        }),
        verificationScenario('verification', ['verification-ready'], async (context) => {
          remember(context.daemonPid);
          offered.verification = context.enrollThroughDescriptor !== undefined;
          return [passed('verification-ready')];
        }),
      ],
    });
    expect(result.exitCode).toBe(0);
    expect(offered).toEqual({ production: false, verification: true });
  });

  it('signals only the captured daemon', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    const decoyLog = join(evidence, 'decoy.log');
    const decoyPidFile = join(evidence, 'decoy.pid');
    const decoyPort = await reservePort();
    const decoy = spawn(process.execPath, [fakeDaemon], {
      env: {
        ...inheritedProcessEnvironment(),
        STENDAR_LOCAL_RUNTIME_PORT: String(decoyPort),
        STENDAR_LOCAL_RUNTIME_STARTUP_NONCE: 'decoy-nonce',
        STENDAR_VERIFY_DAEMON_PID_FILE: decoyPidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: decoyLog,
      },
    });
    remember(decoy.pid);
    const decoyPid = await waitForPid(decoyPidFile, decoy);
    const alpha = scenario('alpha', ['alpha-ready'], async (context) => {
      const response = await fetch(`${context.baseUrl}/local/health`);
      const health = healthSchema.parse(await response.json());
      if (health.startupNonce !== context.startupNonce) {
        return [
          { id: 'alpha-ready', status: 'failed', detail: 'nonce mismatch during steady state' },
        ];
      }
      return [passed('alpha-ready')];
    });
    const beta = scenario('beta', ['beta-ready'], async () => [passed('beta-ready')]);
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [alpha, beta],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
      },
    });
    expect(result.exitCode).toBe(0);
    const daemonPid = readPid(pidFile);
    remember(daemonPid);
    expect(result.summary.runtime.daemonPid).toBe(daemonPid);
    expect(readFileSync(signalLog, 'utf8')).toContain(`SIGTERM ${daemonPid}`);
    expect(processRunning(daemonPid)).toBe(false);
    expect(existsSync(decoyLog) ? readFileSync(decoyLog, 'utf8') : '').not.toContain('SIGTERM');
    expect(processRunning(decoyPid)).toBe(true);
    expect(readFileSync(join(evidence, 'summary.json'), 'utf8')).toContain('"result": "passed"');
  });

  it('reports only the named scenario', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarioNames: ['beta'],
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')]),
        scenario('beta', ['beta-ready'], async () => [passed('beta-ready')]),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(0);
    expect(result.summary.scenarios).toEqual([
      { name: 'beta', invariants: [{ id: 'beta-ready', status: 'passed' }] },
    ]);
  });

  it('names a failed invariant in the summary and still releases the daemon', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => [
          { id: 'alpha-ready', status: 'failed', detail: 'deliberate assertion failure' },
        ]),
      ],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
      },
    });
    const daemonPid = readPid(pidFile);
    remember(daemonPid);
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.scenarios[0]?.invariants).toEqual([
      { id: 'alpha-ready', status: 'failed', detail: 'deliberate assertion failure' },
    ]);
    expect(readFileSync(signalLog, 'utf8')).toContain(`SIGTERM ${daemonPid}`);
    expect(processRunning(daemonPid)).toBe(false);
  });

  it('runs its scenario within the default startup timeout when the daemon listens well after it starts', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const listenFile = join(evidence, 'listen');
    writeFileSync(listenFile, '1');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_LISTEN_FILE: listenFile,
        STENDAR_VERIFY_LISTEN_DELAY_MS: String(lateListenMs),
      },
    });
    remember(readPid(pidFile));
    expect(result.exitCode, JSON.stringify(result.summary)).toBe(0);
  });

  it('retains setup exit on cancellation during initial daemon readiness', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const probe = join(scratch, 'first-probe');
    const signalLog = join(evidence, 'signals');
    const controller = new AbortController();
    const pending = runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      startupTimeoutMs: 25000,
      signal: controller.signal,
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
        STENDAR_VERIFY_ENABLE_HEALTH_FILE: join(scratch, 'disabled'),
        STENDAR_VERIFY_UNAVAILABLE_HEALTH_PROBE_FILE: probe,
      },
    });
    const pid = await waitForPid(probe);
    remember(pid);
    controller.abort();
    const result = await pending;
    expect(result.exitCode).toBe(1);
    expect(result.summary.runtime.daemonPid).toBe(pid);
    expect(result.summary.refusedSignals).toEqual([pid]);
    expect(processRunning(pid)).toBe(true);
    expect(existsSync(signalLog)).toBe(false);
    const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
    expect(detail).toContain('stendar setup exited 0');
    expect(detail).toContain('daemon readiness was interrupted');
    expectLaunchReports(evidence, 'alpha', 'alpha-ready', detail, [scratch, evidence]);
  });

  it('refuses to signal a daemon whose health nonce never matched', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      startupTimeoutMs: neverMatchedStartupTimeoutMs,
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
        STENDAR_VERIFY_HEALTH_NONCE: 'wrong-nonce',
      },
    });
    const daemonPid = readPid(pidFile);
    remember(daemonPid);
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.refusedSignals).toContain(daemonPid);
    expect(existsSync(signalLog)).toBe(false);
    expect(processRunning(daemonPid)).toBe(true);
    expect(result.summary.scenarios[0]?.invariants[0]?.id).toBe('alpha-ready');
    expect(result.summary.scenarios[0]?.invariants[0]?.status).toBe('failed');
  });

  it('refuses to signal when the startup nonce changes before release', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    const control = join(evidence, 'control.txt');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => {
          writeFileSync(control, 'mismatch\n');
          return [passed('alpha-ready')];
        }),
      ],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
        STENDAR_VERIFY_DAEMON_CONTROL: control,
      },
    });
    const daemonPid = readPid(pidFile);
    remember(daemonPid);
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.cleanup).toBe('refused-signal');
    expect(result.refusedSignals).toContain(daemonPid);
    expect(existsSync(signalLog)).toBe(false);
    expect(processRunning(daemonPid)).toBe(true);
  });

  it('leaves a daemon running when SIGTERM does not stop it and does not escalate', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      shutdownTimeoutMs: 200,
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
        STENDAR_VERIFY_IGNORE_SIGTERM: '1',
      },
    });
    const daemonPid = readPid(pidFile);
    remember(daemonPid);
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.cleanup).toBe('left-running');
    expect(readFileSync(signalLog, 'utf8')).toBe(`SIGTERM ${daemonPid}\n`);
    expect(processRunning(daemonPid)).toBe(true);
  });

  it('fails the run and removes a generated secret from evidence', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async (context) => {
          context.writeEvidence('leak.txt', context.daemonToken);
          return [passed('alpha-ready')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios[0]?.invariants[0]).toMatchObject({
      status: 'failed',
      detail: 'generated secret remained in evidence',
    });
    expect(readFileSync(join(evidence, 'leak.txt'), 'utf8')).not.toContain(
      result.summary.runtime.startupNonce ?? 'missing',
    );
    expect(readFileSync(join(evidence, 'leak.txt'), 'utf8')).toContain('[redacted]');
    expect(readFileSync(join(evidence, 'leak.txt'), 'utf8')).not.toMatch(/[A-Za-z0-9_-]{32,}/);
  });

  it('fails the run when the runtime log contains a generated secret', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async (context) => {
          writeFileSync(join(context.scratchRoot, 'state', 'runtime.log'), context.daemonToken);
          return [passed('alpha-ready')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios[0]?.invariants[0]).toMatchObject({
      status: 'failed',
      detail: 'generated secret remained in evidence',
    });
  });

  it('scans the runtime log before removing runner-owned scratch state', async () => {
    const evidence = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    let scratchRoot = '';
    const result = await runVerifier({
      root: packageRoot,
      evidenceRoot: evidence,
      daemonEntry: fakeDaemon,
      cliEntry: fakeCli,
      startupIntervalMs: 20,
      suppressMarker: true,
      os: 'linux',
      context: 'local',
      scenarios: [
        scenario('alpha', ['alpha-ready'], async (context) => {
          scratchRoot = context.scratchRoot;
          writeFileSync(join(context.scratchRoot, 'state', 'runtime.log'), context.daemonToken);
          return [passed('alpha-ready')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(existsSync(scratchRoot)).toBe(false);
  });

  it('rejects an evidence name that escapes the evidence directory', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const parent = join(evidence, '..');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async (context) => {
          context.writeEvidence('../outside.json', 'nope');
          return [passed('alpha-ready')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.scenarios[0]?.invariants[0]?.status).toBe('failed');
    expect(existsSync(join(parent, 'outside.json'))).toBe(false);
  });

  it('does not start a daemon for an unknown scenario name', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarioNames: ['../daemon'],
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.runtime.daemonPid).toBeNull();
    expect(result.summary.scenarios).toEqual([]);
  });

  it('names a failed prerequisite invariant in the summary', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarioNames: ['beta'],
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => [
          { id: 'alpha-ready', status: 'failed', detail: 'prerequisite assertion failed' },
        ]),
        scenario('beta', ['beta-ready'], async () => [passed('beta-ready')], ['alpha']),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.scenarios).toEqual([
      {
        name: 'alpha',
        invariants: [
          { id: 'alpha-ready', status: 'failed', detail: 'prerequisite assertion failed' },
        ],
      },
      {
        name: 'beta',
        invariants: [{ id: 'beta-ready', status: 'failed', detail: 'prerequisite failed' }],
      },
    ]);
  });

  it.each(
    ['missing', 'denied'].flatMap((fault) => [false, true].map((stale) => ({ fault, stale }))),
  )(
    'does not spawn a daemon when host process start time is $fault and a stale pass exists $stale',
    async ({ fault, stale }) => {
      const evidence = temporaryDirectory();
      if (stale)
        writeFileSync(
          join(evidence, 'alpha.result.json'),
          JSON.stringify({ name: 'alpha', invariants: [passed('alpha-ready')] }),
        );
      const scratch = temporaryDirectory();
      const pidFile = join(evidence, 'daemon.pid');
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
        daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
        readProcessStartTime: () => {
          if (fault === 'denied') throw new Error('private host identity failure ' + scratch);
          return undefined;
        },
      });
      expect(result.exitCode).not.toBe(0);
      expect(result.summary.detail).toBe('this host cannot prove daemon process start time');
      expectLaunchReports(
        evidence,
        'alpha',
        'alpha-ready',
        'this host cannot prove daemon process start time',
        [scratch, 'private host identity failure'],
      );
      expect(JSON.stringify(readJsonRecord(join(evidence, 'manifest.json')))).not.toContain(
        scratch,
      );
      expect(result.summary.cleanup).toBe('not-acquired');
      expect(result.summary.runtime.daemonPid).toBeNull();
      expect(existsSync(pidFile)).toBe(false);
    },
  );

  it('records a refused signal when the captured daemon start time cannot be proved', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
      },
      readProcessStartTime: (pid) => (pid === process.pid ? 'host' : undefined),
    });
    const daemonPid = await waitForPid(pidFile);
    remember(daemonPid);
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.cleanup).toBe('refused-signal');
    expect(result.refusedSignals).toContain(daemonPid);
    expect(existsSync(signalLog)).toBe(false);
    expect(processRunning(daemonPid)).toBe(true);
  });

  it('refuses to signal when the daemon start time changes before release', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    const seen = new Set<number>();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
      },
      readProcessStartTime: (pid) => {
        const startTime = recordProcess(pid)?.startTime;
        if (!startTime || pid === process.pid) return startTime;
        if (!seen.has(pid)) {
          seen.add(pid);
          return startTime;
        }
        return `${startTime}:moved`;
      },
    });
    const daemonPid = readPid(pidFile);
    remember(daemonPid);
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.cleanup).toBe('refused-signal');
    expect(existsSync(signalLog)).toBe(false);
    expect(processRunning(daemonPid)).toBe(true);
  });

  it('refuses to signal when the daemon command line no longer contains the spawned entry', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    const shellPath = join(evidence, 'daemon.sh');
    writeFileSync(
      shellPath,
      `#!/bin/bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeDaemon)}\n`,
    );
    chmodSync(shellPath, 0o700);
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      daemonEntry: shellPath,
      scenarios: [
        scenario('alpha', ['alpha-ready'], async (context) => {
          const deadline = Date.now() + 2_000;
          while (Date.now() < deadline) {
            const command = readFileSync(`/proc/${context.daemonPid}/cmdline`, 'utf8');
            if (!command.includes(shellPath)) return [passed('alpha-ready')];
            await new Promise((resolve) => {
              setTimeout(resolve, 20);
            });
          }
          return [
            {
              id: 'alpha-ready',
              status: 'failed',
              detail: 'daemon entry stayed on the command line',
            },
          ];
        }),
      ],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
        STENDAR_VERIFY_FAKE_DAEMON_ENTRY: shellPath,
      },
    });
    const daemonPid = await waitForPid(pidFile);
    remember(daemonPid);
    expect(result.exitCode).not.toBe(0);
    expect(result.summary.cleanup).toBe('refused-signal');
    expect(existsSync(signalLog)).toBe(false);
    expect(processRunning(daemonPid)).toBe(true);
  });

  it('signals the captured daemon when startup is aborted before health is reachable', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    const unavailableHealthProbeFile = join(evidence, 'unavailable-health-probe.pid');
    const enableHealthFile = join(evidence, 'enable-health');
    const controller = new AbortController();
    let ran = false;
    const running = runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      signal: controller.signal,
      startupTimeoutMs: 20_000,
      startupIntervalMs: 5_000,
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => {
          ran = true;
          return [passed('alpha-ready')];
        }),
      ],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
        STENDAR_VERIFY_UNAVAILABLE_HEALTH_PROBE_FILE: unavailableHealthProbeFile,
        STENDAR_VERIFY_ENABLE_HEALTH_FILE: enableHealthFile,
      },
    });
    const observeStartup = async () => {
      try {
        const daemonPid = await waitForPid(pidFile);
        const probePid = await waitForPid(unavailableHealthProbeFile);
        return { daemonPid, probePid };
      } finally {
        controller.abort();
        writeFileSync(enableHealthFile, '1');
      }
    };
    const [observed, verified] = await Promise.allSettled([observeStartup(), running]);
    const recorded = readDaemonRunRecord(join(scratch, 'state'));
    if (
      recorded.kind === 'present' &&
      'pid' in recorded.record &&
      recorded.record.end.kind === 'started'
    ) {
      const owned = recordProcess(recorded.record.pid);
      if (owned?.startTime === recorded.record.startTimeTicks) pids.push(owned);
    }
    if (verified.status === 'rejected') {
      throw new Error('verifier failed during startup abort', { cause: verified.reason });
    }
    if (observed.status === 'rejected') {
      throw new Error('daemon startup observation failed', { cause: observed.reason });
    }
    const { daemonPid, probePid } = observed.value;
    const result = verified.value;
    expect(probePid).toBe(daemonPid);
    expect(ran).toBe(false);
    expect(existsSync(signalLog) ? readFileSync(signalLog, 'utf8') : '').toContain(
      `SIGTERM ${daemonPid}`,
    );
    expect(processRunning(daemonPid)).toBe(false);
    expect(result.summary.refusedSignals).not.toContain(daemonPid);
  }, 60_000);

  it('creates a missing evidence parent before allocating a run directory', async () => {
    const scratch = temporaryDirectory();
    const pidFile = join(scratch, 'daemon.pid');
    const parent = join(temporaryDirectory(), 'missing-evidence');
    const previous = process.env.STENDAR_VERIFY_EVIDENCE_DIR;
    process.env.STENDAR_VERIFY_EVIDENCE_DIR = parent;
    try {
      const result = await runVerifier({
        root: packageRoot,
        scratchRoot: scratch,
        releaseScratch: false,
        daemonEntry: fakeDaemon,
        cliEntry: fakeCli,
        startupIntervalMs: 20,
        suppressMarker: true,
        os: 'linux',
        context: 'local',
        scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
        daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
      });
      remember(readPid(pidFile));
      dirs.push(result.evidenceRoot);
      expect(result.exitCode).toBe(0);
      expect(result.evidenceRoot.startsWith(parent)).toBe(true);
      expect(existsSync(result.evidenceRoot)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.STENDAR_VERIFY_EVIDENCE_DIR;
      else process.env.STENDAR_VERIFY_EVIDENCE_DIR = previous;
    }
  });

  it('records the unmet platform of a scenario on a local run on another platform', () => {
    const alpha = scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')]);
    const beta = scenario('beta', ['beta-ready'], async () => [passed('beta-ready')]);
    const selected = selectScenarios({
      root: packageRoot,
      context: 'local',
      os: 'darwin',
      scenarios: [
        alpha,
        { ...beta, applicability: { ...beta.applicability, platforms: ['linux', 'darwin'] } },
      ],
    });
    expect(selected.selected.map((entry) => entry.name)).toEqual(['beta']);
    expect(selected.skipped).toEqual([
      { name: 'alpha', reason: 'unmet platform: requires linux, this run is darwin' },
    ]);
  });

  it('keeps the unknown scenario detail beside the platform detail in a run selected by name', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      os: 'darwin',
      scenarioNames: ['alpha', 'ghost'],
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary.detail).toBe(
      'unknown scenario; no scenarios ran: no applicable scenario supports platform darwin',
    );
  });

  it('names the platform when a scenario selected by name requires another platform', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      os: 'darwin',
      scenarioNames: ['alpha'],
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary.runtime.daemonPid).toBeNull();
    expect(result.summary.detail).toBe(
      'no scenarios ran: no applicable scenario supports platform darwin',
    );
  });

  it('fails a run in which no scenario ran because the scenarios require another platform', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      os: 'darwin',
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary.result).toBe('failed');
    expect(result.summary.scenarios).toEqual([]);
    expect(result.summary.detail).toBe(
      'no scenarios ran: no applicable scenario supports platform darwin',
    );
    expect(readJsonRecord(join(evidence, 'manifest.json')).result).toBe('failed');
  });
});

function readJsonRecord(path: string): Readonly<Record<string, unknown>> {
  return Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
    JSON.parse(readFileSync(path, 'utf8')),
  );
}

function expectLaunchReports(
  evidence: string,
  name: string,
  id: string,
  detail: string,
  hidden: string[],
) {
  const summary = readJsonRecord(join(evidence, 'summary.json'));
  const manifest = readJsonRecord(join(evidence, 'manifest.json'));
  const scenario = readJsonRecord(join(evidence, name + '.result.json'));
  const failed = { id, status: 'failed', detail };
  expect(scenario.invariants).toContainEqual(failed);
  expect(summary.scenarios).toContainEqual({ name, invariants: scenario.invariants });
  expect(manifest.invariants).toContainEqual(failed);
  for (const report of [summary, manifest, scenario]) {
    for (const text of hidden) expect(JSON.stringify(report)).not.toContain(text);
  }
}

function ciOnlyScenario(name: string): ScenarioModule {
  return {
    ...scenario(name, [`${name}-ready`], async () => [passed(`${name}-ready`)]),
    applicability: {
      local: false,
      ci: ['ubuntu'],
      build: 'any',
      platforms: ['linux'],
      terminal: 'none',
    },
  };
}

const holdMcpPipe = (path: string) =>
  [
    "const holder = require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},11000)'],{stdio:['ignore','ignore','inherit']})",
    "require('node:fs').writeFileSync(" + JSON.stringify(path) + ', String(holder.pid))',
    'holder.unref()',
    "process.stderr.write('private-mcp-error');process.exitCode=6",
  ].join(';');

describe('verify-stendar gate mode', () => {
  it(
    'bounds stdio shutdown when an exited launcher leaves an inherited pipe',
    { timeout: 20000 },
    async () => {
      const scratch = temporaryDirectory();
      const evidence = temporaryDirectory();
      const holder = join(scratch, 'holder');
      const leader = join(scratch, 'leader');
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        requiredEndStates: [],
        scenarios: [
          scenario('peer', ['peer'], async () => [passed('peer')]),
          scenario('source', ['source'], async (context) => {
            const session = await openMcpStdioSession({
              command: process.execPath,
              args: [
                '-e',
                "require('node:fs').writeFileSync(" +
                  JSON.stringify(leader) +
                  ', String(process.pid));' +
                  holdMcpPipe(holder),
              ],
              cwd: packageRoot,
              env: {},
              protocol: '2025-06-18',
              stderrPath: join(scratch, 'stderr'),
              signal: context.signal,
            });
            await session.close();
            return [passed('source')];
          }),
          verificationScenario('next', ['next'], async () => [passed('next')]),
        ],
      });
      remember(readPid(holder));
      expect(processRunning(readPid(leader))).toBe(false);
      expect(processRunning(readPid(holder))).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.summary.cleanup).toBe('unresolved-launch');
      expect(result.summary.leftRunning).toEqual([]);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain('installation blocked');
      const detail = result.summary.scenarios[1]?.invariants[0]?.detail ?? '';
      expect(detail).toContain('stendar-mcp-stdio exited 6');
      expect(detail).toContain('could not confirm MCP stream closure');
      expectLaunchReports(evidence, 'source', 'source', detail, ['private-mcp-error', scratch]);
    },
  );

  it(
    'retains the still-running stdio PID when both shutdown signals fail',
    { timeout: 20000 },
    async () => {
      const scratch = temporaryDirectory();
      const evidence = temporaryDirectory();
      const leader = join(scratch, 'leader');
      const controller = new AbortController();
      const signals: (NodeJS.Signals | number | undefined)[] = [];
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        requiredEndStates: [],
        scenarios: [
          scenario('peer', ['peer'], async () => [passed('peer')]),
          scenario('source', ['source'], async (context) => {
            const opening = openMcpStdioSession({
              command: process.execPath,
              args: [
                '-e',
                "require('node:fs').writeFileSync(process.argv[1], String(process.pid));setTimeout(()=>{},16000)",
                leader,
              ],
              cwd: packageRoot,
              env: {},
              protocol: '2025-06-18',
              stderrPath: join(scratch, 'stderr'),
              signal: AbortSignal.any([controller.signal, context.signal]),
            });
            const pid = await waitForPid(leader);
            remember(pid);
            const original = ChildProcess.prototype.kill;
            const refused = vi
              .spyOn(ChildProcess.prototype, 'kill')
              .mockImplementation(function (this: ChildProcess, signal) {
                if (this.pid !== pid) return original.call(this, signal);
                signals.push(signal);
                return false;
              });
            try {
              controller.abort();
              const session = await opening;
              await session.close();
            } finally {
              refused.mockRestore();
            }
            return [passed('source')];
          }),
          verificationScenario('next', ['next'], async () => [passed('next')]),
        ],
      });
      const pid = readPid(leader);
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(processRunning(pid)).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain('installation blocked');
      const detail = result.summary.scenarios[1]?.invariants[0]?.detail ?? '';
      expect(detail).toContain('stendar-mcp-stdio could not confirm process exit');
      expectLaunchReports(evidence, 'source', 'source', detail, [scratch]);
      for (const file of ['summary.json', 'manifest.json']) {
        const report = readJsonRecord(join(evidence, file));
        expect(report.cleanup).toBe('unresolved-launch');
        expect(report.leftRunning).toEqual([pid]);
      }
    },
  );

  it('keeps running independent installations after a closed MCP child cannot publish stderr', async () => {
    const scratch = temporaryDirectory();
    const evidence = temporaryDirectory();
    const pidPath = join(scratch, 'mcp.pid');
    const stderrPath = join(scratch, 'mcp-stderr');
    mkdirSync(stderrPath);
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      requiredEndStates: [],
      scenarios: [
        scenario('source', ['source'], async (context) => {
          const session = await openMcpStdioSession({
            command: process.execPath,
            args: [
              '-e',
              "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); process.stderr.write('private-child-diagnostic')",
              pidPath,
            ],
            cwd: packageRoot,
            env: {},
            protocol: '2025-06-18',
            stderrPath,
            signal: context.signal,
          });
          await session.close();
          return [passed('source')];
        }),
        verificationScenario('peer', ['peer'], async () => [passed('peer')]),
      ],
    });
    expect(processRunning(readPid(pidPath))).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.summary.cleanup).toBe('released');
    expect(result.summary.scenarios[1]?.invariants).toEqual([passed('peer')]);
    expectLaunchReports(evidence, 'source', 'source', 'The verifier could not write evidence', [
      'private-child-diagnostic',
      scratch,
    ]);
  });

  it('fails a gate run that lists an unregistered scenario for any build and platform and names it', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [ciOnlyScenario('alpha')],
      requiredEndStates: [{ name: 'ghost', builds: ['installed'], platforms: ['win32'] }],
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary.result).toBe('failed');
    expect(result.summary.gateFailures).toEqual([{ name: 'ghost', reason: 'not-registered' }]);
    expect(readJsonRecord(join(evidence, 'summary.json')).gateFailures).toEqual([
      { name: 'ghost', reason: 'not-registered' },
    ]);
    expect(readJsonRecord(join(evidence, 'manifest.json')).result).toBe('failed');
  });

  it('runs and records the selected scenarios before a gate failure fails the run', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [scenario('beta', ['beta-ready'], async () => [passed('beta-ready')])],
      requiredEndStates: [{ name: 'ghost', builds: ['workspace'], platforms: ['linux'] }],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios).toEqual([
      { name: 'beta', invariants: [{ id: 'beta-ready', status: 'passed' }] },
    ]);
    expect(result.summary.cleanup).toBe('released');
    expect(result.summary.gateFailures).toEqual([{ name: 'ghost', reason: 'not-registered' }]);
  });

  it('fails a gate run that skips a scenario the list requires for its build and platform', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [ciOnlyScenario('alpha')],
      requiredEndStates: [{ name: 'alpha', builds: ['workspace'], platforms: ['linux'] }],
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary.skipped).toEqual([{ name: 'alpha', reason: 'not-applicable' }]);
    expect(result.summary.gateFailures).toEqual([{ name: 'alpha', reason: 'skipped' }]);
  });

  it('passes a gate run that skips a scenario listed only for another platform', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [ciOnlyScenario('alpha')],
      requiredEndStates: [{ name: 'alpha', builds: ['workspace'], platforms: ['win32'] }],
    });
    expect(result.exitCode).toBe(0);
    expect(result.summary.skipped).toEqual([{ name: 'alpha', reason: 'not-applicable' }]);
    expect(result.summary.gateFailures).toEqual([]);
  });

  it('passes an installed gate run that skips a scenario listed only for the workspace build', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      build: 'installed',
      installedBin: fakeInstalledRelease().bin,
      scenarios: [
        {
          ...scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')]),
          applicability: {
            local: true,
            ci: ['ubuntu'],
            build: 'workspace',
            platforms: ['linux'],
            terminal: 'none',
          },
        },
      ],
      requiredEndStates: [{ name: 'alpha', builds: ['workspace'], platforms: ['linux'] }],
    });
    expect(result.exitCode).toBe(0);
    expect(result.summary.skipped).toEqual([{ name: 'alpha', reason: 'not-applicable' }]);
    expect(result.summary.gateFailures).toEqual([]);
  });

  it('ignores the list in a run that selects scenarios by name', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarioNames: ['beta'],
      scenarios: [
        ciOnlyScenario('alpha'),
        scenario('beta', ['beta-ready'], async () => [passed('beta-ready')]),
      ],
      requiredEndStates: [
        { name: 'ghost', builds: ['workspace'], platforms: ['linux'] },
        { name: 'alpha', builds: ['workspace'], platforms: ['linux'] },
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(0);
    expect(result.summary.scenarios).toEqual([
      { name: 'beta', invariants: [{ id: 'beta-ready', status: 'passed' }] },
    ]);
    expect(result.summary.gateFailures).toBeUndefined();
  });
});

function groupInput(root: string, evidence: string, scratch: string) {
  return { ...baseInput(root, evidence, scratch), verificationDaemonEntry: fakeDaemon };
}

describe('verify-stendar installed build', () => {
  it(
    'reserves time for reports when replacement preparation stalls during cancellation',
    { timeout: 30_000 },
    async () => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const launches = join(evidence, 'launches');
      const controller = new AbortController();
      const resume = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const running = runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        signal: controller.signal,
        daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: launches },
        scenarios: [
          {
            ...scenario('prepare', ['prepared'], async (context) => {
              await context.restartDaemon({
                seedState: async () => {
                  entered.resolve();
                  await resume.promise;
                },
              });
              return [passed('prepared')];
            }),
            daemon: { kind: 'production-entry-own-installation' },
          },
        ],
      });
      await Promise.race([entered.promise, running]);
      const started = performance.now();
      controller.abort();
      const timer = setTimeout(resume.resolve, 21_000);
      try {
        const result = await running;
        expect(performance.now() - started).toBeLessThan(19_000);
        expect(result.exitCode).toBe(1);
        expect(result.summary.cleanup).toBe('unresolved-launch');
        expect(result.summary.cleanupDetail).toContain('replacement preparation');
        const summary = readFileSync(join(evidence, 'summary.json'), 'utf8');
        resume.resolve();
        await wait(100);
        expect(readEnvironmentLog(launches)).toHaveLength(1);
        expect(readFileSync(join(evidence, 'summary.json'), 'utf8')).toBe(summary);
      } finally {
        clearTimeout(timer);
        resume.resolve();
        for (const row of readEnvironmentLog(launches)) remember(row.pid);
      }
    },
  );

  it.each(['throw', 'reject'])(
    'keeps a replacement preparation failure private on %s',
    async (fault) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const launches = join(evidence, 'launches');
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: launches },
        scenarios: [
          scenario('peer', ['peer'], async () => [passed('peer')]),
          {
            ...scenario('prepare', ['prepared'], async (context) => {
              await context.restartDaemon({
                seedState: ({ stateDirectory }) => {
                  const failure = new Error('private preparation output ' + stateDirectory);
                  if (fault === 'throw') throw failure;
                  return Promise.reject(failure);
                },
              });
              return [passed('prepared')];
            }),
            daemon: { kind: 'production-entry-own-installation' },
          },
        ],
      });
      expect(result.exitCode).toBe(1);
      expect(readEnvironmentLog(launches)).toHaveLength(2);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      expectLaunchReports(
        evidence,
        'prepare',
        'prepared',
        'The verifier could not prepare the replacement daemon',
        [scratch, 'private preparation output'],
      );
    },
  );

  it.each(['nested stop', 'ordinary command'])(
    'bounds an inherited pipe after an exited %s without external cancellation',
    { timeout: 25000 },
    async (mode) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const leader = join(scratch, 'leader');
      const holder = join(scratch, 'holder');
      const nested = mode === 'nested stop';
      const program = [
        "const fs=require('node:fs')",
        "const holder=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},14000)'],{detached:true,stdio:['ignore','inherit','ignore']})",
        'fs.writeFileSync(' + JSON.stringify(leader) + ',String(process.pid))',
        'fs.writeFileSync(' + JSON.stringify(holder) + ',String(holder.pid))',
        'holder.unref()',
        "process.stdout.write('private-held-output');process.exitCode=7",
      ].join(';');
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        installedBin: release.bin,
        build: 'installed',
        scenarios: [
          scenario('peer', ['peer'], async () => [passed('peer')]),
          scenario('outer', ['nested'], async (context) => {
            if (nested) {
              writeFileSync(
                release.program,
                '#!/bin/sh\nexec ' +
                  JSON.stringify(process.execPath) +
                  ' -e ' +
                  JSON.stringify(program) +
                  '\n',
              );
              await context.runCliInInstallation({
                installation: 'custody-installation',
                args: ['daemon', 'stop'],
              });
            } else await context.runProduct(process.execPath, ['-e', program], {}, 600);
            return [passed('nested')];
          }),
          {
            ...scenario('next', ['next'], async () => [passed('next')]),
            daemon: { kind: 'production-entry-own-installation' },
          },
        ],
      });
      remember(readPid(holder));
      expect(processRunning(readPid(leader))).toBe(false);
      expect(processRunning(readPid(holder))).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain('installation blocked');
      const detail = result.summary.scenarios[1]?.invariants[0]?.detail ?? '';
      expect(detail).toContain(
        (nested ? 'Nested installation stop' : 'Scenario command') + ' exited 7',
      );
      expect(detail).toContain('The command cleanup could not be confirmed');
      expectLaunchReports(evidence, 'outer', 'nested', detail, [
        scratch,
        release.root,
        'private-held-output',
      ]);
      for (const file of ['summary.json', 'manifest.json']) {
        const report = readJsonRecord(join(evidence, file));
        expect(report.cleanup).toBe('unresolved-launch');
        expect(report.leftRunning).toEqual([]);
      }
    },
  );

  it('keeps cleanup uncertain without listing an exited command as a survivor', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const leader = join(scratch, 'leader');
    const holder = join(scratch, 'holder');
    const entered: string[] = [];
    const { result, rejected } = await withFailedLivenessRead(
      () => positivePidIn(leader),
      () =>
        runVerifier({
          ...groupInput(packageRoot, evidence, scratch),
          requiredEndStates: [],
          scenarios: [
            scenario('pending', ['pending'], async (context) => {
              await context.runProduct(
                '/bin/sh',
                ['-c', 'echo $$ > "$1"; sleep 12 & echo $! > "$2"; exit 7', 'sh', leader, holder],
                {},
                1500,
              );
              return [passed('pending')];
            }),
            verificationScenario('peer', ['peer'], async () => {
              entered.push('peer');
              return [passed('peer')];
            }),
          ],
        }),
    );
    const pid = readPid(leader);
    const descendant = readPid(holder);
    remember(descendant);
    expect(rejected).toBe(pid);
    expect(processRunning(pid)).toBe(false);
    expect(processRunning(descendant)).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(entered).toEqual([]);
    expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain('installation blocked');
    const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
    expect(detail).toContain('Scenario command exited 7');
    expect(detail).toContain('command cleanup could not be confirmed');
    expectLaunchReports(evidence, 'pending', 'pending', detail, [
      scratch,
      'cannot observe launched process',
    ]);
    for (const file of ['summary.json', 'manifest.json']) {
      const report = readJsonRecord(join(evidence, file));
      expect(report.cleanup).toBe('unresolved-launch');
      expect(report.leftRunning).not.toContain(pid);
    }
  });

  it.each(['timeout', 'overflow', 'cancel'])(
    'accounts for an ordinary command that cannot stop after %s',
    async (mode) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const command = join(evidence, 'command');
      const controller = new AbortController();
      const entered: string[] = [];
      const { result, rejected } = await withFailedLivenessRead(
        () => positivePidIn(command),
        async () => {
          const running = runVerifier({
            ...baseInput(packageRoot, evidence, scratch),
            installedBin: release.bin,
            build: 'installed',
            signal: controller.signal,
            scenarios: [
              scenario('peer', ['peer'], async () => [passed('peer')]),
              scenario('pending', ['pending'], async (context) => {
                const program =
                  "require('node:fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},12000);";
                if (mode === 'overflow') {
                  const original = readFileSync(release.program, 'utf8');
                  writeFileSync(
                    release.program,
                    '#!/bin/sh\nexec ' +
                      JSON.stringify(process.execPath) +
                      ' -e ' +
                      JSON.stringify(program + "process.stderr.write('x'.repeat(1048577))") +
                      ' ' +
                      JSON.stringify(command) +
                      '\n',
                  );
                  try {
                    await context.runCliResult(['status']);
                  } finally {
                    writeFileSync(release.program, original);
                  }
                } else {
                  await context.runProduct(
                    process.execPath,
                    ['-e', program, command],
                    {},
                    mode === 'timeout' ? 1500 : undefined,
                  );
                }
                return [passed('pending')];
              }),
              {
                ...scenario('next', ['next'], async () => {
                  entered.push('next');
                  return [passed('next')];
                }),
                daemon: { kind: 'production-entry-own-installation' },
              },
            ],
          });
          await waitForPid(command);
          if (mode === 'cancel') controller.abort();
          return running;
        },
      );
      const pid = readPid(command);
      remember(pid);
      expect(rejected).toBe(pid);
      expect(processRunning(pid)).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(entered).toEqual([]);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      const detail = result.summary.scenarios[1]?.invariants[0]?.detail ?? '';
      expect(detail).toContain('command cleanup could not be confirmed');
      if (mode === 'overflow')
        expect(detail).toContain('product command output exceeded the byte limit');
      expectLaunchReports(evidence, 'pending', 'pending', detail, [
        'cannot observe launched process',
        'xxxx',
        release.root,
        scratch,
      ]);
      for (const file of ['summary.json', 'manifest.json']) {
        const report = readJsonRecord(join(evidence, file));
        expect(report.cleanup).toBe('unresolved-launch');
        expect(report.cleanupDetail).toContain('command cleanup could not be confirmed');
        expect(report.leftRunning).toEqual([pid]);
      }
    },
  );

  const identityFailures = [
    { mode: 'missing identity', reason: 'Daemon start time was not proved' },
    { mode: 'changed identity', reason: 'The daemon start time did not match its record' },
    { mode: 'unreadable identity', reason: 'The verifier could not read the daemon start time' },
  ];
  function identityObservation(mode: string) {
    if (mode === 'unreadable identity') throw new Error('private identity observation');
    return mode === 'changed identity' ? '0' : undefined;
  }

  it.for(
    ['release-install', 'quick-start'].flatMap((name) =>
      [
        ...(name === 'release-install' ? ['unreadable identity'] : []),
        'released',
        'survives',
        'unpublished',
        'lost record',
        'followup',
        'followup and stop',
        'failed setup',
        'false stop',
        'unreadable stop',
        'slow stop',
        'setup write',
        'setup write and stop',
        ...(name === 'quick-start'
          ? [
              'terminal setup',
              'terminal restart',
              'clock retry',
              'prompt echo',
              'path exit',
              'path signal',
              'restart write',
              'restart write and stop',
              'restart followup',
              'restart followup and stop',
            ]
          : ['overflow', 'overflow leak', 'older exit', 'older malformed']),
      ].map((mode) => ({ name, mode })),
    ),
  )(
    'keeps the final stop for the installed $name home through $mode',
    { timeout: 30_000 },
    async ({ name, mode }, test) => {
      requireLane(test, {
        lane: 'ubuntu-latest',
        condition: name !== 'quick-start' || scriptAvailable,
        reason: scriptReason,
      });
      const identityFailure = identityFailures.find((item) => item.mode === mode);
      const survives = ![
        'unreadable identity',
        'released',
        'unreadable stop',
        'terminal restart',
        'setup write',
        'setup write and stop',
        'restart write',
        'restart write and stop',
        'followup',
        'followup and stop',
        'restart followup',
        'restart followup and stop',
        'overflow',
        'overflow leak',
        'clock retry',
        'prompt echo',
      ].includes(mode);
      const start = performance.now();
      const launches: string[] = [];
      let passphrase = '';
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const command = join(evidence, 'stop');
      const called = join(evidence, 'called');
      const unreadableStop = mode === 'unreadable stop';
      const echo = mode === 'prompt echo';
      let login = '';
      const failedWrite = mode.includes(' write');
      const restartCase = mode.startsWith('restart ');
      const followup = mode.includes('followup');
      if (failedWrite)
        mkdirSync(
          join(
            evidence,
            name === 'release-install'
              ? 'release-install-04-uninstall-refused.json'
              : restartCase
                ? 'quick-start-04-daemon.json'
                : 'quick-start-03-setup.json',
          ),
        );
      const stopping = join(scratch, 'stopping');
      const attempts = join(scratch, 'attempts');
      const probes = join(scratch, 'probes');
      if (mode === 'released') {
        vi.stubEnv('LOGNAME', 'fixture-parent');
        test.onTestFinished(() => {
          vi.unstubAllEnvs();
        });
      }
      const controller = new AbortController();
      const scenarioModule = productionScenarios.find((item) => item.name === name);
      const mutation = scenarioModule?.phases.mutation;
      if (!scenarioModule || !mutation) throw new Error('installed walkthrough missing');
      const original = readFileSync(release.program, 'utf8');
      writeFileSync(
        release.program,
        [
          '#!/bin/sh',
          'version=0.1.0-beta.7',
          'root="$HOME/.local/share/stendar"',
          'target="$root/releases/$version"',
          'case "$1" in',
          '  --version)',
          '    if [ "$0" = ' + JSON.stringify(release.program) + ' ]; then',
          '      echo "$HOME|$PATH|$LANG|$LOGNAME" >> ' + JSON.stringify(probes),
          '    fi',
          '    if [ "$HOME" = ' +
            JSON.stringify(join(scratch, 'release-older-home')) +
            ' ]; then ' +
            (mode === 'older exit'
              ? 'echo private-older >&2; exit 9'
              : mode === 'older malformed'
                ? 'echo private-older; exit 0'
                : 'true') +
            '; fi; echo "$version (commit 0123456789abcdef0123456789abcdef01234567)"; exit 0 ;;',
          '  install)',
          '    mkdir -p "$target/bin" "$HOME/.local/bin"',
          '    ln -sfn "$target" "$root/current"',
          '    for name in stendar stendar-mcp-stdio stendar-mcp-http; do',
          '      cp "$0" "$target/bin/$name"',
          '      ln -sfn "$root/current/bin/$name" "$HOME/.local/bin/$name"',
          '    done',
          '    echo "Add $HOME/.local/bin to PATH" >&2',
          `    echo '{"kind":"installed"}'; exit 0 ;;`,
          '  mcp)',
          '    echo login >> ' + JSON.stringify(attempts),
          '    if [ ! -e "$HOME/retry" ]; then touch "$HOME/retry"; echo ' +
            JSON.stringify('{"result":{"kind":"command-failed","code":"CLOCK_UNCERTAIN"}}') +
            '; exit 2; fi',
          '    stty -echo || exit 3; printf "Login passphrase: " >&2; read -r login || exit 3',
          echo ? '    printf "%s" "$login" >&2' : '',
          '    credentials="$HOME/.config/stendar/agent-credentials"; mkdir -p "$credentials"',
          '    touch "$credentials/claude-code.credential"; chmod 600 "$credentials/claude-code.credential"',
          '    claude mcp add --scope user stendar -- "$HOME/.local/bin/stendar-mcp-stdio" --credential claude-code',
          `    printf '{"kind":"mcp-client-set-up","clientConfig":{"kind":"written","change":"added","via":{"kind":"client-command","program":"%s"}}}\\n' "$(command -v claude)"; exit 0 ;;`,
          '  doctor) stty -echo || exit 3; printf "Login passphrase: " >&2; read -r login || exit 3',
          `    echo '{"parts":[{"cause":"running"},{"cause":"enrolled"},{"cause":"clock_trusted"}]}'; exit 0 ;;`,
          '  setup) if [ "$0" = "$HOME/.local/bin/stendar" ]; then echo private-terminal >&2; exit 7; fi ;;',
          '  daemon) if [ "$2" = start ]; then echo private-terminal >&2; exit 8; fi',
          '    if [ "$2" = stop ]; then',
          '    echo "$HOME" >> ' + JSON.stringify(called),
          unreadableStop
            ? '    echo private-record > "' +
              daemonRunRecordPath('$HOME/.local/state/stendar') +
              '"'
            : '',
          mode === 'slow stop'
            ? '    echo $$ > ' + JSON.stringify(stopping) + '; trap "" TERM; exec sleep 16'
            : mode === 'failed setup'
              ? '    exit 4'
              : survives
                ? '    exit 0'
                : '    touch ' + JSON.stringify(command),
          '    sleep 0.4',
          mode.endsWith('and stop') ? '    if [ -f "$HOME/stop-failure" ]; then exit 4; fi' : '',
          '    exit 0',
          '  fi ;;',
          'esac',
          original,
        ].join('\n'),
      );
      let child: ChildProcess | undefined;
      const home = join(scratch, name === 'release-install' ? 'release-home' : 'quick-start-home');
      const state = join(home, '.local', 'state', 'stendar');
      const setup = async (secret: string) => {
        passphrase = secret;
        launches.push('setup');
        if (mode.endsWith('and stop') && (!restartCase || launches.length === 2))
          writeFileSync(join(home, 'stop-failure'), '1');
        child = spawn(
          process.execPath,
          [
            '-e',
            "const fs=require('node:fs');setInterval(()=>{if(fs.existsSync(process.argv[1]))process.exit(0)},10);setTimeout(()=>process.exit(1),15000)",
            command,
          ],
          { stdio: 'ignore' },
        );
        const identity = child.pid === undefined ? undefined : recordProcess(child.pid);
        if (!identity) throw new Error('fixture child missing');
        remember(identity.pid);
        if (mode !== 'unpublished')
          writeDaemonRunRecord(state, {
            version: 'daemon-process.v1',
            boot: readHostBootIdentity(),
            pid: identity.pid,
            startTimeTicks: identity.startTime,
            startedAt: new Date().toISOString(),
            end: { kind: 'started' },
          });
        if (['released', 'survives', 'unpublished', 'slow stop'].includes(mode)) {
          controller.abort();
          throw new Error('interrupted after setup');
        }
        if (mode === 'failed setup' || mode === 'overflow leak')
          writeFileSync(join(state, 'runtime.log'), passphrase);
        return {
          status: mode === 'failed setup' ? 7 : 0,
          stdout: '{"kind":"enrolled"}',
          stderr: '',
          descriptor: '',
          transcript: '',
        };
      };
      const following = () => {
        if (mode === 'lost record' || (followup && (!restartCase || launches.length === 2))) {
          if (mode === 'lost record') rmSync(daemonRunRecordPath(state));
          throw new Error('private walkthrough failure ' + home);
        }
        return Promise.resolve({
          status: 0,
          stdout: '{"runState":"running"}',
          stderr: '',
          descriptor: '',
        });
      };
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        build: 'installed',
        installedBin: release.bin,
        signal: controller.signal,
        ...(identityFailure
          ? {
              readProcessStartTime: (pid: number) =>
                pid === child?.pid ? identityObservation(mode) : recordProcess(pid)?.startTime,
            }
          : {}),
        scenarios: [
          {
            ...scenarioModule,
            phases: {
              mutation: (context) =>
                mutation({
                  ...context,
                  runTerminal: (input) => {
                    if (
                      mode === 'terminal setup' ||
                      (mode === 'terminal restart' && input.args[1] === 'start')
                    ) {
                      launches.push(input.args.join(' '));
                      return context.runTerminal(input);
                    }
                    if (input.args[0] === 'setup') return setup(input.steps.at(-1)?.input ?? '');
                    if (mode === 'clock retry' || echo || restartCase) {
                      if (input.args[0] === 'mcp') login = input.steps[0]?.input ?? '';
                      if (input.args[1] === 'start') {
                        rmSync(command);
                        return setup(input.steps[0]?.input ?? '').then((result) => ({
                          ...result,
                          stdout: '{"kind":"started"}',
                        }));
                      }
                      return context.runTerminal(input);
                    }
                    launches.push(input.args.join(' '));
                    throw new Error('unexpected restart');
                  },
                  runProduct: async (...input) => {
                    const [command, args] = input;
                    if (args[1] === 'status') return following();
                    const output = await context.runProduct(...input);
                    if (
                      mode.startsWith('path ') &&
                      (command === '/bin/sh' || command === 'stendar')
                    ) {
                      expect(output.status).toBe(0);
                      expect(output.stdout.trim()).toBe(
                        command === '/bin/sh'
                          ? join(home, '.local', 'bin', 'stendar')
                          : '0.1.0-beta.7 (commit 0123456789abcdef0123456789abcdef01234567)',
                      );
                      return { ...output, status: mode === 'path exit' ? 7 : null };
                    }
                    return output;
                  },
                  runProductWithInput: (input) =>
                    mode === 'failed setup' && input.args[0] === '--version'
                      ? Promise.resolve({
                          status: 8,
                          stdout: 'private version ' + home,
                          stderr: '',
                          descriptor: '',
                        })
                      : input.args[0] === 'setup'
                        ? setup(input.input?.trim() ?? '').then((result) =>
                            mode.startsWith('overflow')
                              ? context.runProductWithInput({
                                  ...input,
                                  command: process.execPath,
                                  args: [
                                    '-e',
                                    "process.stdin.resume();process.stdout.write('x'.repeat(1100000))",
                                  ],
                                })
                              : result,
                          )
                        : input.args[0] === 'uninstall'
                          ? following()
                          : context.runProductWithInput(input),
                }),
            },
          },
          ...(identityFailure
            ? [
                {
                  ...scenario('later', ['later'], async () => [passed('later')]),
                  daemon: { kind: 'production-entry-own-installation' as const },
                },
              ]
            : []),
        ],
      });
      if (identityFailure) {
        expect(result.summary.cleanup).toBe('unresolved-launch');
        expect(result.exitCode).toBe(1);
        expect(result.summary.leftRunning ?? []).toEqual([]);
        expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain(
          'installation blocked',
        );
        expect(launches).toEqual(['setup']);
        expect(readFileSync(called, 'utf8').trim()).toBe(home);
        expect(child?.pid).toBeDefined();
        expect(processRunning(Number(child?.pid))).toBe(false);
        const id = 'release-uninstall-refuses-running-daemon';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
        expect(detail).toContain('Installed setup exited 0. ' + identityFailure.reason);
        expectLaunchReports(evidence, name, id, detail, [
          'private identity observation',
          passphrase,
          home,
        ]);
        return;
      }
      if (mode === 'released') {
        const homes =
          name === 'release-install' ? [home, join(scratch, 'release-older-home')] : [home];
        expect(readFileSync(probes, 'utf8')).toBe(
          homes.map((path) => path + '|/usr/bin:/bin|C.UTF-8|\n').join(''),
        );
      }
      if (mode.startsWith('path ') || mode.startsWith('older')) {
        const id = name + '-secrets-unprinted';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
        expect(detail).toContain('installed setup was not confirmed');
        expectLaunchReports(evidence, name, id, detail, ['private-older', home, scratch]);
      }
      if (mode.startsWith('path ')) {
        expect(result.exitCode).toBe(1);
        expect(launches).toEqual([]);
        const id = 'quick-start-path';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
        const outcome = mode === 'path exit' ? ' exited 7' : ' ended without an exit code';
        expect(detail).toContain('command -v stendar' + outcome);
        expect(detail).toContain('stendar --version' + outcome);
        expectLaunchReports(evidence, name, id, detail, ['did not', home, scratch]);
        return;
      }
      if (mode.startsWith('older')) {
        expect(result.exitCode).toBe(1);
        expect(launches).toEqual([]);
        expect(existsSync(join(scratch, 'release-older-home'))).toBe(false);
        expect(result.summary.scenarios[0]?.invariants).toContainEqual(
          passed('release-install-path-hint'),
        );
        const id = 'release-install-refuses-older';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
        expect(detail).toContain(
          mode === 'older exit'
            ? 'stendar --version exited 9'
            : 'stendar --version exited 0. No valid release stamp',
        );
        expectLaunchReports(evidence, name, id, detail, ['private-older', home, scratch]);
        return;
      }
      if (mode !== 'terminal setup') expect(child?.pid).toBeDefined();
      if (failedWrite || followup || mode === 'lost record') {
        expect(result.exitCode).toBe(1);
        expect(processRunning(Number(child?.pid))).toBe(survives);
        expect(launches).toHaveLength(restartCase ? 2 : 1);
        const id =
          name === 'release-install'
            ? 'release-uninstall-refuses-running-daemon'
            : restartCase
              ? 'quick-start-daemon-restart'
              : 'quick-start-setup';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
        expect(detail).toContain(
          failedWrite ? 'The verifier could not write evidence' : 'scenario failed',
        );
        if (restartCase) expect(detail).not.toContain('Installed setup exited 0');
        expect(detail).toContain(
          restartCase ? 'Installed restart exited 0' : 'Installed setup exited 0',
        );
        if (mode.endsWith('and stop')) expect(detail).toContain('Installed home stop exited 4');
        expectLaunchReports(evidence, name, id, detail, [
          passphrase,
          scratch,
          release.root,
          'private walkthrough failure',
        ]);
        if (!survives) {
          expect(result.summary.cleanup).toBe(
            mode.endsWith('and stop') ? 'unresolved-launch' : 'released',
          );
          return;
        }
      }
      if (echo) {
        const key = 'quick-start-secrets-unprinted';
        const rows = result.summary.scenarios[0]?.invariants ?? [];
        expect(login.length).toBeGreaterThan(16);
        expect(rows.filter((row) => row.id !== key)).toEqual(
          scenarioModule.invariantIds.filter((id) => id !== key).map(passed),
        );
        expect(result.summary.cleanup).toBe('released');
        expect(processRunning(Number(child?.pid))).toBe(false);
        expect(evidenceText(evidence)).not.toContain(login);
        expect(result.exitCode).toBe(1);
        expectLaunchReports(evidence, name, key, 'an output or log carried a passphrase', [
          passphrase,
          login,
          home,
        ]);
        return;
      }
      if (mode === 'clock retry') {
        expect(readFileSync(attempts, 'utf8')).toBe('login\nlogin\n');
        expect(result.summary.scenarios[0]?.invariants).toEqual(
          scenarioModule.invariantIds.map(passed),
        );
        expect(result.summary.cleanup).toBe('released');
        expect(processRunning(Number(child?.pid))).toBe(false);
        expect(result.exitCode).toBe(0);
        return;
      }
      expect(result.exitCode).toBe(1);
      expect(existsSync(called)).toBe(true);
      if (mode.startsWith('terminal')) {
        const restart = mode === 'terminal restart';
        expect(launches).toEqual(restart ? ['setup', 'daemon start'] : ['setup']);
        const id = restart ? 'quick-start-daemon-restart' : 'quick-start-setup';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
        expect(detail).toContain(
          restart ? 'Installed restart exited 8' : 'Installed setup exited 7',
        );
        expect(result.summary.cleanup).toBe('unresolved-launch');
        if (restart) expect(processRunning(Number(child?.pid))).toBe(false);
        expectLaunchReports(evidence, name, id, detail, ['private-terminal', home]);
        const secrets = name + '-secrets-unprinted';
        const reason =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === secrets)?.detail ?? '';
        expect(reason).toContain('installed command output was incomplete');
        expectLaunchReports(evidence, name, secrets, reason, ['private-terminal', home]);
        return;
      }
      expect(launches).toEqual(['setup']);
      if (mode === 'slow stop') {
        const pid = readPid(stopping);
        remember(pid);
        expect(processRunning(pid)).toBe(false);
        expect(processRunning(Number(child?.pid))).toBe(true);
        expect(performance.now() - start).toBeLessThan(20000);
        for (const file of ['manifest', 'summary']) {
          const report = readJsonRecord(join(evidence, file + '.json'));
          expect(report.leftRunning).toEqual([child?.pid]);
          expect(report.cleanupDetail).toContain('Installed home stop ended without an exit code');
        }
        const settled = evidenceText(evidence);
        await wait(150);
        expect(evidenceText(evidence)).toBe(settled);
        return;
      }
      if (mode.startsWith('overflow')) {
        expect(processRunning(Number(child?.pid))).toBe(false);
        expect(result.summary.cleanup).toBe('released');
        const id = 'release-install-secrets-unprinted';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
        expect(detail).toContain('installed command output was incomplete');
        expect(detail).toContain('product command output exceeded the byte limit');
        if (mode === 'overflow leak')
          expect(detail).toContain('an output or log carried a passphrase');
        expectLaunchReports(evidence, name, id, detail, [passphrase, 'xxxx', home]);
        return;
      }
      expect(readFileSync(called, 'utf8')).toBe(
        (home + '\n').repeat(mode === 'false stop' || unreadableStop ? 2 : 1),
      );
      expect(processRunning(Number(child?.pid))).toBe(survives);
      if (mode === 'unpublished') {
        expect(result.summary.cleanup).toBe('unresolved-launch');
        expect(result.summary.cleanupDetail).toContain('no new readable record');
        expect(readJsonRecord(join(evidence, 'manifest.json')).cleanup).toBe('unresolved-launch');
        return;
      }
      if (unreadableStop) {
        expect(result.exitCode).toBe(1);
        expect(result.summary.cleanup).toBe('unresolved-launch');
        expect(result.summary.leftRunning).toEqual([]);
        expect(processRunning(Number(child?.pid))).toBe(false);
        expect(launches).toEqual(['setup']);
        const key = name + '-secrets-unprinted';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === key)?.detail ?? '';
        expect(detail).toContain(
          'Installed intermediate stop exited 0. The new daemon record is unreadable',
        );
        expect(detail).toContain(
          'Installed home stop exited 0. The previous daemon record is unreadable. The new daemon record is unreadable',
        );
        expect(detail).toContain('installed daemon shutdown was not confirmed');
        expectLaunchReports(evidence, name, key, detail, [home, passphrase, 'private-record']);
        return;
      }
      if (mode === 'false stop' || mode === 'failed setup') {
        const key = name + '-secrets-unprinted';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === key)?.detail ?? '';
        expect(detail).toContain('installed daemon shutdown was not confirmed');
        expect(detail).toContain(
          'Installed home stop exited ' + (mode === 'false stop' ? '0' : '4'),
        );
        expectLaunchReports(evidence, name, key, detail, [passphrase, home, scratch]);
      }
      if (mode === 'failed setup') {
        expect(passphrase.length).toBeGreaterThan(16);
        if (name === 'release-install')
          expect(result.summary.scenarios[0]?.invariants[0]?.detail).toContain(
            'stendar --version exited 8',
          );
        const rows = result.summary.scenarios[0]?.invariants ?? [];
        expect(rows).toContainEqual(
          passed(name === 'quick-start' ? 'quick-start-path' : 'release-install-path-hint'),
        );
        for (const [id, reason] of [
          [
            name === 'quick-start'
              ? 'quick-start-setup'
              : 'release-uninstall-refuses-running-daemon',
            'Installed setup exited 7',
          ],
          [name + '-secrets-unprinted', 'an output or log carried a passphrase'],
        ] as const) {
          const detail = rows.find((row) => row.id === id)?.detail ?? '';
          expect(detail).toContain(reason);
          expect(detail).toContain('Installed home stop exited 4');
          expectLaunchReports(evidence, name, id, detail, [passphrase, home, 'private version']);
        }
      }
      expect(result.summary.cleanup).toBe(survives ? 'left-running' : 'released');
      expect(result.summary.leftRunning).toEqual(survives ? [child?.pid] : undefined);
      if (survives) {
        expect(result.summary.cleanupDetail).toContain(
          'Installed home stop exited ' + (mode === 'failed setup' ? '4' : '0'),
        );
        if (mode === 'false stop')
          expect(result.summary.cleanupDetail).toContain('Installed intermediate stop exited 0');
        expect(JSON.stringify(result.summary)).not.toContain('private walkthrough failure');
        expect(readJsonRecord(join(evidence, 'manifest.json')).leftRunning).toEqual([child?.pid]);
      }
    },
  );

  it.each(['exit', 'overflow', 'cancel', 'timeout'])(
    'accounts for a source stamp %s before the installed walkthrough',
    { timeout: 20_000 },
    async (mode) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const pidFile = join(scratch, 'version');
      const finished = join(scratch, 'finished');
      const controller = new AbortController();
      const scenario = productionScenarios.find((item) => item.name === 'release-install');
      if (!scenario) throw new Error('expected release-install');
      const original = readFileSync(release.program, 'utf8');
      writeFileSync(
        release.program,
        [
          '#!/bin/sh',
          'if [ "$1" = install ]; then touch ' + JSON.stringify(finished) + '; fi',
          'if [ "$1" = --version ]; then',
          '  echo $$ > ' + JSON.stringify(pidFile),
          '  echo private-stamp >&2',
          mode === 'timeout'
            ? `  trap 'echo "0.1.0-beta.7 (commit 0123456789abcdef0123456789abcdef01234567)"; exit 0' TERM; sleep 8`
            : mode === 'cancel'
              ? '  sleep 4; touch ' + JSON.stringify(finished)
              : mode === 'overflow'
                ? '  head -c 1100000 /dev/zero'
                : '  echo private-diagnostic',
          '  exit 9',
          'fi',
          original,
        ].join('\n'),
      );
      const pending = runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        build: 'installed',
        installedBin: release.bin,
        scenarios: [
          {
            ...scenario,
            phases: {
              mutation: async (context) => {
                const mutation = scenario.phases.mutation;
                if (!mutation) throw new Error('expected release mutation');
                return mutation({
                  ...context,
                  runProduct: (command, args, env, timeout, environmentMode) =>
                    context.runProduct(
                      command,
                      args,
                      env,
                      mode === 'timeout' ? Math.min(timeout ?? 8000, 1200) : timeout,
                      environmentMode,
                    ),
                });
              },
            },
          },
        ],
        signal: controller.signal,
      });
      const pid = await waitForPid(pidFile);
      if (mode === 'cancel') controller.abort();
      const result = await pending;
      expect(processRunning(pid)).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(existsSync(finished)).toBe(false);
      if (mode === 'timeout') expect(result.summary.cleanup).toBe('released');
      if (mode !== 'cancel') {
        const id = 'release-install-secrets-unprinted';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
        expect(detail).toContain(
          mode === 'timeout'
            ? 'stendar --version exited 0. The version probe timed out'
            : mode === 'exit'
              ? 'stendar --version exited 9'
              : 'product command output exceeded the byte limit',
        );
        expectLaunchReports(evidence, scenario.name, id, detail, [
          'private-stamp',
          'private-diagnostic',
          scratch,
          release.root,
        ]);
      }
    },
  );

  it.each(['cancelled', 'cleanup failed', 'existing'])(
    'settles the installed service unit before doctor when %s',
    async (mode) => {
      const release = fakeInstalledRelease();
      const scratch = temporaryDirectory();
      const evidence = temporaryDirectory();
      const directory = join(release.bin, '..', '..', '.config', 'systemd', 'user');
      mkdirSync(directory, { recursive: true });
      const unit = join(directory, 'stendar-mcp-http-grok-bot.service');
      const started = join(scratch, 'server');
      const invoked = join(scratch, 'commands');
      const controller = new AbortController();
      const scenario = productionScenarios.find((item) => item.name === 'mcp-remote');
      const mutation = scenario?.phases.mutation;
      if (!scenario || !mutation) throw new Error('expected installed HTTP mutation');
      if (mode === 'existing') writeFileSync(unit, 'original');
      writeFileSync(
        join(release.bin, 'stendar-mcp-http'),
        '#!/bin/sh\ntouch ' + JSON.stringify(started) + '\nexit 6\n',
        { mode: 0o755 },
      );
      writeFileSync(
        release.program,
        [
          '#!/bin/sh',
          'case "$1" in',
          'mcp) echo add >> ' + JSON.stringify(invoked),
          mode === 'cleanup failed'
            ? 'mkdir ' + JSON.stringify(unit)
            : 'echo created > ' + JSON.stringify(unit),
          'exit 0 ;;',
          'doctor) echo doctor >> ' + JSON.stringify(invoked) + '; exit 0 ;;',
          'esac',
          readFileSync(release.program, 'utf8'),
        ].join('\n'),
      );
      let settled = false;
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        build: 'installed',
        installedBin: release.bin,
        signal: controller.signal,
        scenarios: [
          {
            ...scenario,
            prerequisites: [],
            phases: {
              mutation: (context) =>
                mutation({
                  ...context,
                  runProductWithInput: async (input) => {
                    const output = await context.runProductWithInput(input);
                    if (input.args.includes('add') && mode !== 'existing') {
                      controller.abort();
                      await wait(120);
                      settled = true;
                    }
                    return output;
                  },
                }),
            },
          },
        ],
      });
      expect(result.exitCode).toBe(1);
      expect(existsSync(started)).toBe(false);
      if (mode === 'existing') {
        expect(existsSync(invoked)).toBe(false);
        expect(readFileSync(unit, 'utf8')).toBe('original');
        return;
      }
      expect(readFileSync(invoked, 'utf8')).toBe('add\n');
      expect(settled).toBe(true);
      if (mode === 'cancelled') expect(existsSync(unit)).toBe(false);
      const row = result.summary.scenarios[0]?.invariants[0];
      const detail = row?.detail ?? '';
      expect(detail).toContain('MCP remote verification was interrupted');
      if (mode === 'cleanup failed') {
        expect(detail).toContain('could not remove the MCP service unit');
        expect(result.summary.cleanup).toBe('unresolved-launch');
      }
      expectLaunchReports(evidence, scenario.name, row?.id ?? '', detail, [release.root, scratch]);
    },
  );

  it.each([
    'cancellation',
    'timeout',
    'early exit',
    'write failure',
    'unit failure',
    'refused signals',
    'inherited pipe',
    'both failures',
    'replacement',
    'removal',
  ])(
    'waits for the installed HTTP server on %s before it listens',
    { timeout: 30000 },
    async (mode) => {
      const release = fakeInstalledRelease();
      const scratch = temporaryDirectory();
      const evidence = temporaryDirectory();
      const ready = join(scratch, 'listening');
      const unit = join(
        release.bin,
        '..',
        '..',
        '.config',
        'systemd',
        'user',
        'stendar-mcp-http-grok-bot.service',
      );
      const logBlocked = mode === 'write failure' || mode === 'both failures';
      const blockedPath = mode === 'unit failure' || mode === 'both failures';
      const ownedFile = mode === 'replacement' || mode === 'removal';
      const unitBlocked = blockedPath || ownedFile;
      const held = mode === 'inherited pipe';
      const holder = join(scratch, 'holder');
      const refused = mode === 'refused signals';
      const blocked = held || unitBlocked || refused;
      const directory = join(unit, '..');
      const waiting = mode === 'cancellation' || mode === 'timeout' || refused;
      if (ownedFile) {
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          release.program,
          [
            '#!/bin/sh',
            'if [ "$1" = mcp ]; then echo original > ' + JSON.stringify(unit) + '; exit 0; fi',
            readFileSync(release.program, 'utf8'),
          ].join('\n'),
        );
      }
      if (logBlocked) mkdirSync(join(evidence, 'mcp-remote-03-server-stderr.log'));

      const controller = new AbortController();
      const remote = productionScenarios.find((item) => item.name === 'mcp-remote');
      if (!remote) throw new Error('expected installed HTTP scenario');
      writeFileSync(
        join(release.bin, 'stendar-mcp-http'),
        [
          '#!' + process.execPath,
          "const fs=require('node:fs')",
          blockedPath ? 'fs.mkdirSync(' + JSON.stringify(unit) + ',{recursive:true})' : '',
          'const file=' + JSON.stringify(unit),
          mode === 'replacement'
            ? "fs.renameSync(file,file+'.old');fs.writeFileSync(file,'replacement')"
            : '',
          mode === 'removal' ? 'fs.chmodSync(' + JSON.stringify(directory) + ',0o500)' : '',
          held
            ? holdMcpPipe(holder)
            : waiting
              ? 'const fallback=setTimeout(()=>{process.exitCode=1},30000)'
              : "process.stderr.write('private-http-error');process.exitCode=6",
          "process.on('SIGTERM',()=>setTimeout(()=>clearTimeout(fallback),1200))",
          'fs.writeFileSync(' + JSON.stringify(ready) + ',String(process.pid))',
        ].join('\n'),
        { mode: 0o755 },
      );
      const pending = runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        build: 'installed',
        installedBin: release.bin,
        scenarios: [
          ...(blocked ? [scenario('peer', ['peer'], async () => [passed('peer')])] : []),
          { ...remote, prerequisites: [] },
          ...(blocked
            ? [
                {
                  ...scenario('next', ['next'], async () => [passed('next')]),
                  daemon: { kind: 'production-entry-own-installation' as const },
                },
              ]
            : []),
        ],
        signal: controller.signal,
      });
      const pid = await waitForPid(ready);
      remember(pid);
      const original = ChildProcess.prototype.kill;
      const kill = refused
        ? vi
            .spyOn(ChildProcess.prototype, 'kill')
            .mockImplementation(function (this: ChildProcess, signal) {
              return this.pid === pid ? false : original.call(this, signal);
            })
        : undefined;
      if (mode === 'cancellation') controller.abort();
      const result = await pending.finally(() => {
        kill?.mockRestore();
        if (mode === 'removal') chmodSync(directory, 0o700);
      });
      expect(result.exitCode).toBe(1);
      expect(processRunning(pid)).toBe(refused);
      if (held) {
        remember(readPid(holder));
        expect(processRunning(readPid(holder))).toBe(true);
        expect(result.summary.leftRunning).toEqual([]);
      }
      if (ownedFile)
        expect(readFileSync(unit, 'utf8')).toBe(mode === 'removal' ? 'original\n' : 'replacement');
      if (blocked) {
        expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
        expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain(
          'installation blocked',
        );
      }
      for (const file of ['manifest', 'summary']) {
        const report = readJsonRecord(join(evidence, file + '.json'));
        expect(report.cleanup).toBe(blocked ? 'unresolved-launch' : 'released');
        if (refused) expect(report.leftRunning).toEqual([pid]);
        if (unitBlocked)
          expect(report.cleanupDetail).toContain('could not remove the MCP service unit');
      }
      const row = result.summary.scenarios[blocked ? 1 : 0]?.invariants[0];
      const detail = row?.detail ?? '';
      if (refused) {
        expect(detail).toContain('startup timed out');
        expect(detail).toContain('could not confirm process exit');
        expect(detail).not.toContain('ended without an exit code');
      } else
        expect(detail).toContain(
          'stendar-mcp-http exited ' + (waiting ? '0' : '6') + ' before it listened',
        );
      if (mode === 'cancellation') {
        expect(detail).toContain('startup was interrupted');
        expect(detail).not.toContain('timed out');
      }
      if (held) expect(detail).toContain('could not confirm MCP stream closure');
      if (mode === 'timeout') expect(detail).toContain('startup timed out');
      if (logBlocked) expect(detail).toContain('could not write evidence');
      if (unitBlocked) expect(detail).toContain('could not remove the MCP service unit');
      expectLaunchReports(evidence, remote.name, row?.id ?? '', detail, [
        'private-http-error',
        scratch,
        release.root,
      ]);
      if (!logBlocked) expect(evidenceText(evidence)).not.toContain('private-http-error');
      const snapshot = logBlocked
        ? readFileSync(join(evidence, 'summary.json'), 'utf8')
        : evidenceText(evidence);
      await wait(100);
      expect(
        logBlocked ? readFileSync(join(evidence, 'summary.json'), 'utf8') : evidenceText(evidence),
      ).toBe(snapshot);
    },
  );

  it.each(['CLI', 'CLI with cleanup', 'unclassified', 'afterStop'])(
    'keeps private command diagnostics out of every report for %s',
    async (mode) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const original = readFileSync(release.program, 'utf8');
      writeFileSync(
        release.program,
        [
          '#!/bin/sh',
          'case "$1" in',
          '  private-option) echo "private-stderr ' + scratch + '" >&2; exit 7 ;;',
          '  daemon) exit 4 ;;',
          'esac',
          original,
        ].join('\n'),
      );
      const cleanup = mode === 'CLI with cleanup';
      const phase: NonNullable<ScenarioModule['phases']['mutation']> = async (context) => {
        if (!mode.startsWith('CLI')) throw new Error('private-exception ' + scratch);
        if (cleanup)
          await context.runCliInInstallation({ installation: 'nested', args: ['--version'] });
        await context.runCli(['private-option', scratch]);
        return [passed('diagnostic')];
      };
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        build: 'installed',
        installedBin: release.bin,
        scenarios: [
          {
            ...scenario('private', ['diagnostic'], phase),
            phases: mode === 'afterStop' ? { afterStop: phase } : { mutation: phase },
          },
        ],
      });
      expect(result.exitCode).toBe(1);
      const reason = mode.startsWith('CLI') ? 'CLI exited 7' : 'scenario failed';
      expectLaunchReports(
        evidence,
        'private',
        'diagnostic',
        reason +
          (cleanup
            ? '. Nested installation stop exited 4. Nested installation cleanup could not be confirmed'
            : ''),
        ['private-option', 'private-stderr', 'private-exception', scratch],
      );
    },
  );

  it.each(['nested stop', 'replacement'])(
    'finishes cancellation reports when the stalled %s command cannot be stopped',
    { timeout: 30_000 },
    async (operation) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const command = join(evidence, 'command');
      const controller = new AbortController();
      const entered: string[] = [];
      let target: number | undefined;
      const { result, rejected } = await withFailedLivenessRead(
        () => target,
        async () => {
          const running = runVerifier({
            ...baseInput(packageRoot, evidence, scratch),
            build: 'installed',
            installedBin: release.bin,
            signal: controller.signal,
            startupTimeoutMs: 25_000,
            scenarios: [
              scenario('peer', ['peer'], async () => [passed('peer')]),
              scenario('pending', ['pending'], async (context) => {
                writeFileSync(
                  release.program,
                  '#!/bin/sh\nexec ' +
                    JSON.stringify(process.execPath) +
                    ' -e ' +
                    JSON.stringify(
                      "require('node:fs').writeFileSync(process.argv[1],String(process.pid)); setTimeout(()=>{},21000)",
                    ) +
                    ' ' +
                    JSON.stringify(command) +
                    '\n',
                );
                if (operation === 'replacement') await context.restartDaemon();
                else
                  await context.runCliInInstallation({
                    installation: 'custody-installation',
                    args: ['daemon', 'stop'],
                  });
                return [passed('pending')];
              }),
              scenario('next', ['next'], async () => {
                entered.push('next');
                return [passed('next')];
              }),
            ],
          });
          const pid = await waitForPid(command);
          remember(pid);
          target = pid;
          const started = performance.now();
          controller.abort();
          const outcome = await running;
          expect(performance.now() - started).toBeLessThan(19_000);
          return outcome;
        },
      );
      const pid = readPid(command);
      expect(rejected).toBe(pid);
      expect(processRunning(pid)).toBe(true);
      expect(entered).toEqual([]);
      expect(result.exitCode).toBe(1);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      expect(result.summary.scenarios[2]?.invariants[0]?.status).toBe('failed');
      const detail = result.summary.scenarios[1]?.invariants[0]?.detail ?? '';
      expect(detail).toContain('command cleanup could not be confirmed');
      expectLaunchReports(evidence, 'pending', 'pending', detail, [
        'cannot observe launched process',
        release.root,
        scratch,
      ]);
      for (const name of ['summary.json', 'manifest.json']) {
        const report = readJsonRecord(join(evidence, name));
        expect(report.cleanup).toBe('unresolved-launch');
        expect(report.leftRunning).toEqual([pid]);
        expect(report.cleanupDetail).toContain('command cleanup could not be confirmed');
      }
    },
  );

  it.each([
    ['06-custody-setup.json', 'daemon-custody-setup-descriptor', 'setup exited 0'],
    [
      '07-restart-refused.json',
      'daemon-restart-requires-unlock',
      'a start without the unlock passphrase exited 2',
    ],
    [
      '11-locked-start.json',
      'daemon-locked-start-without-passphrase',
      'a locked start exited 2 and left running',
    ],
    [
      '12-unlock-piped.json',
      'daemon-unlock-refuses-piped-passphrase',
      'a piped unlock exited 2 and left running',
    ],
    [
      '09-restart-wrong-unlock.json',
      'daemon-wrong-unlock-rejected',
      'a start with a wrong unlock passphrase exited 2 after',
    ],
    [
      'intermediate stop',
      'daemon-unlock-refuses-piped-passphrase',
      'a piped unlock exited 2 and left running',
    ],
  ] as const)(
    'keeps the custody observation through a failed %s',
    async (where, id, observation) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const module = productionScenarios.find((item) => item.name === 'daemon-and-doctor');
      const mutation = module?.phases.mutation;
      if (!module || !mutation) throw new Error('expected custody scenario');
      const liveness = vi.spyOn(composed, 'readComposedLiveness');
      const original = readFileSync(release.program, 'utf8');
      const intermediate = where === 'intermediate stop';
      if (!intermediate) mkdirSync(join(evidence, where));
      const secrets: string[] = [];
      let stops = 0;
      const after: string[] = [];
      try {
        const result = await runVerifier({
          ...baseInput(packageRoot, evidence, scratch),
          build: 'installed',
          installedBin: release.bin,
          scenarios: [
            {
              ...module,
              phases: {
                mutation: (context) => {
                  liveness.mockResolvedValue({ startupNonce: context.startupNonce });
                  return mutation({
                    ...context,
                    runCliInInstallation: async (input) => {
                      const [command, action] = input.args;
                      if (input.inputDescriptor) secrets.push(input.inputDescriptor.trim());
                      if (stops >= 2) after.push(input.args.join(' '));
                      if (action === 'stop' && ++stops === 2 && intermediate) {
                        writeFileSync(
                          release.program,
                          '#!/bin/sh\necho private-interruption >&2\nexit 4\n',
                        );
                        try {
                          return await context.runCliInInstallation(input);
                        } finally {
                          writeFileSync(release.program, original);
                        }
                      }
                      return {
                        status:
                          command === 'setup' || action === 'stop' || action === 'status' ? 0 : 2,
                        stdout: action === 'status' ? '{"runState":"running"}' : '{}',
                        stderr: 'private-interruption',
                        descriptor: '',
                      };
                    },
                  });
                },
              },
            },
            ...(intermediate
              ? [
                  {
                    ...scenario('next', ['next'], async () => [passed('next')]),
                    daemon: { kind: 'production-entry-own-installation' as const },
                  },
                ]
              : []),
          ],
        });
        const message =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
        expect(result.exitCode).toBe(1);
        if (intermediate) {
          expect(stops).toBe(3);
          expect(after).toEqual(['daemon stop']);
          expect(result.summary.cleanup).toBe('unresolved-launch');
          expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain(
            'installation blocked',
          );
          expect(message).toContain('Nested installation stop exited 4');
        } else {
          expect(result.summary.cleanup).toBe('released');
          expect(message).toContain('could not write evidence');
        }
        expect(message).toContain(observation);
        expectLaunchReports(evidence, module.name, id, message, [
          ...secrets,
          'private-interruption',
          scratch,
        ]);
      } finally {
        liveness.mockRestore();
      }
    },
  );

  it.each([
    'normal',
    'unexpected status',
    'documented status',
    'final overflow',
    'final live',
    'final output',
    'final log',
    'final early echo stop',
    'final exit echo stop',
    'final prelog',
    'final unreadable',
    'final late log stop',
    'unset wrong code',
    'unset missing hint',
    'unset valid',
    'error envelope',
    'write',
    'stop',
    'write and stop',
  ])(
    'reports a successful custody restart and a rejected repeated setup through %s',
    async (mode) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const state = join(scratch, 'custody-installation', 'state');
      const module = productionScenarios.find((item) => item.name === 'daemon-and-doctor');
      const mutation = module?.phases.mutation;
      if (!module || !mutation) throw new Error('expected custody scenario');
      const liveness = vi.spyOn(composed, 'readComposedLiveness');
      const original = readFileSync(release.program, 'utf8');
      const calls: (number | null)[] = [];
      if (mode.includes('write')) mkdirSync(join(evidence, '08-restart.json'));
      let pid: number | undefined;
      let attempts = 0;
      const secrets: string[] = [];
      const unset = mode.startsWith('unset ');
      const incomplete = mode === 'final overflow' || mode === 'final live';
      const blocked = mode.includes('stop') || incomplete || unset;
      try {
        const result = await runVerifier({
          ...baseInput(packageRoot, evidence, scratch),
          build: 'installed',
          installedBin: release.bin,
          scenarios: [
            {
              ...module,
              phases: {
                mutation: (context) => {
                  liveness.mockResolvedValue({ startupNonce: context.startupNonce });
                  return mutation({
                    ...context,
                    runCliInInstallation: async (input) => {
                      const [command, action] = input.args;
                      if (input.inputDescriptor) secrets.push(input.inputDescriptor.trim());
                      if (unset && input.installation === 'unset-installation') {
                        const code = mode === 'unset wrong code' ? 'other' : 'not_set_up';
                        const hint =
                          mode === 'unset missing hint' ? 'private-no-hint' : '`stendar setup`';
                        const script =
                          action === 'start'
                            ? "echo '" +
                              JSON.stringify({ result: { code } }) +
                              "'; echo '" +
                              hint +
                              "' >&2; exit 2"
                            : action === 'status'
                              ? 'echo \'{"runState":"never_started"}\''
                              : 'exit 4';
                        writeFileSync(release.program, '#!/bin/sh\n' + script + '\n');
                        try {
                          return await context.runCliInInstallation(input);
                        } finally {
                          writeFileSync(release.program, original);
                        }
                      }
                      const start = action === 'start' && input.args.includes('--unlock-secret-fd');
                      if (
                        input.installation !== 'custody-installation' ||
                        (pid === undefined && (!start || ++attempts === 1))
                      ) {
                        const status =
                          command === 'setup' || action === 'stop' || action === 'status' ? 0 : 2;
                        const response =
                          mode === 'documented status'
                            ? { runState: 'failed_to_start' }
                            : mode === 'error envelope'
                              ? {
                                  requestId: 'request',
                                  result: { kind: 'daemon-status', runState: 'record_unreadable' },
                                }
                              : mode === 'unexpected status'
                                ? { runState: 'private-state ' + scratch }
                                : { runState: 'stopped' };
                        return {
                          status: action === 'status' && mode === 'error envelope' ? 5 : status,
                          stdout:
                            action === 'status'
                              ? JSON.stringify(response)
                              : '{"runState":"stopped"}',
                          stderr:
                            start && mode === 'final early echo stop'
                              ? 'unlock passphrase rejected ' + input.inputDescriptor
                              : '',
                          descriptor: '',
                        };
                      }
                      if (command === 'setup' && mode === 'final prelog')
                        writeFileSync(join(state, 'runtime.log'), secrets[0] ?? '');
                      if (action === 'stop' && mode === 'final prelog')
                        writeFileSync(join(state, 'runtime.log'), '');
                      if (command === 'setup')
                        writeFileSync(
                          release.program,
                          '#!/bin/sh\necho private-rejection\nexit 2\n',
                        );
                      if (action === 'stop' && mode.includes('stop')) {
                        const echo =
                          mode === 'final exit echo stop'
                            ? 'echo ' + JSON.stringify(secrets[0]) + ' >&2; '
                            : '';
                        writeFileSync(
                          release.program,
                          original
                            .replace('"$@" ;;', '"$@" ; ' + echo + 'exit 4 ;;')
                            .replace('exec ', ''),
                        );
                      }
                      if (action === 'stop' && mode === 'final live')
                        writeFileSync(join(state, 'false-success'), '1');
                      if (action === 'stop' && mode === 'final overflow')
                        writeFileSync(
                          release.program,
                          original
                            .replace('exec ', '')
                            .replace(
                              '"$@" ;;',
                              '"$@" ; exec ' +
                                JSON.stringify(process.execPath) +
                                ' -e "process.stdout.write(Buffer.alloc(1100000,120))" ;;',
                            ),
                        );
                      try {
                        const answer = await context.runCliInInstallation(input);
                        calls.push(answer.status);
                        if (action === 'stop' && mode === 'final output')
                          return { ...answer, stdout: secrets[0] ?? '' };
                        if (action === 'stop' && mode === 'final unreadable') {
                          mkdirSync(join(state, 'daemon-stderr.log'));
                          writeFileSync(join(state, 'runtime.log'), secrets[1] ?? '');
                        }
                        if (action === 'stop' && mode === 'final log')
                          writeFileSync(join(state, 'daemon-stderr.log'), secrets[1] ?? '');
                        if (start) {
                          pid = await waitForPid(join(state, 'ready'));
                          remember(pid);
                          return { ...answer, stdout: '{"kind":"started"}' };
                        }
                        return answer;
                      } finally {
                        if (action === 'stop' && mode === 'final late log stop')
                          writeFileSync(join(state, 'runtime.log'), secrets[0] ?? '');
                        writeFileSync(release.program, original);
                      }
                    },
                  });
                },
              },
            },
            ...(blocked
              ? [
                  {
                    ...scenario('next', ['next'], async () => [passed('next')]),
                    daemon: { kind: 'production-entry-own-installation' as const },
                  },
                ]
              : []),
          ],
        });
        expect(calls).toEqual(incomplete || mode.includes('stop') ? [0, 2] : [0, 2, 0]);
        expect(pid).toBeDefined();
        expect(processRunning(Number(pid))).toBe(mode === 'final live');
        const cleanup =
          mode === 'final live' ? 'left-running' : blocked ? 'unresolved-launch' : 'released';
        expect(result.summary.cleanup).toBe(cleanup);
        for (const file of ['summary.json', 'manifest.json']) {
          const report = readJsonRecord(join(evidence, file));
          expect(report.cleanup).toBe(cleanup);
          if (mode === 'final live') expect(report.leftRunning).toEqual([pid]);
        }
        if (blocked)
          expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain(
            'installation blocked',
          );
        if (unset) {
          const key = 'daemon-start-before-setup-refused';
          const message =
            result.summary.scenarios[0]?.invariants.find((row) => row.id === key)?.detail ?? '';
          expect(message).toContain('Nested installation stop exited 4');
          if (mode === 'unset wrong code') expect(message).toContain('did not report not_set_up');
          if (mode === 'unset missing hint')
            expect(message).toContain('did not name stendar setup');
          expectLaunchReports(evidence, module.name, key, message, [
            ...secrets,
            scratch,
            'private-no-hint',
          ]);
        }
        if (mode.startsWith('final ') || mode === 'stop') {
          const key = 'daemon-unlock-passphrase-unprinted';
          const message =
            result.summary.scenarios[0]?.invariants.find((row) => row.id === key)?.detail ?? '';
          expect(secrets.length).toBeGreaterThanOrEqual(2);
          if (blocked || mode === 'final unreadable')
            expect(message).toContain('could not inspect all custody output');
          if (!blocked || (mode.startsWith('final ') && mode.includes('stop')))
            expect(message).toContain('an output carried the unlock passphrase');
          if (mode.includes('stop')) expect(message).toContain('Nested installation stop exited 4');
          if (mode === 'final unreadable')
            expect(message).toContain('could not read the final custody logs');
          if (mode === 'final overflow')
            expect(message).toContain('output exceeded the byte limit');
          expectLaunchReports(evidence, module.name, key, message, [...secrets, scratch]);
        }
        if (mode.includes('write')) {
          const id = 'daemon-restart-requires-unlock';
          const detail =
            result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
          expect(detail).toContain('could not inspect or redact all evidence');
          expectLaunchReports(evidence, module.name, id, detail, [scratch]);
        } else if (mode === 'normal' || mode === 'stop')
          expect(result.summary.scenarios[0]?.invariants).toContainEqual(
            passed('daemon-restart-requires-unlock'),
          );
        if (mode !== 'normal') {
          const stateDetail =
            mode === 'unexpected status'
              ? 'unrecognized state'
              : mode === 'error envelope'
                ? 'record_unreadable'
                : mode === 'documented status'
                  ? 'failed_to_start'
                  : 'stopped';
          for (const [key, step] of [
            ['daemon-locked-start-without-passphrase', 'a locked start'],
            ['daemon-unlock-refuses-piped-passphrase', 'a piped unlock'],
          ] as const) {
            const message =
              result.summary.scenarios[0]?.invariants.find((row) => row.id === key)?.detail ?? '';
            expect(message).toContain(step + ' exited 2');
            expect(message).toContain(stateDetail);
            if (mode.includes('stop'))
              expect(message).toContain('Nested installation stop exited 4');
            if (mode.includes('write')) expect(message).toContain('could not write evidence');
            expectLaunchReports(evidence, module.name, key, message, ['private-state', scratch]);
          }
        }
        const id = 'daemon-restart-through-descriptor';
        const detail =
          result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
        if (mode.includes('write'))
          expect(detail).toContain('The verifier could not write evidence');
        if (mode.includes('stop')) expect(detail).toContain('Nested installation stop exited 4');
        expect(detail).toContain('start with the unlock passphrase exited 0');
        expect(detail).toContain('repeated setup exited 2');
        expectLaunchReports(evidence, module.name, id, detail, [
          release.root,
          'private-rejection',
          scratch,
        ]);
      } finally {
        liveness.mockRestore();
      }
    },
  );

  it.each(identityFailures)(
    'blocks later work after nested setup with $mode even after a successful stop',
    async ({ mode, reason }) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const state = join(scratch, 'custody-installation', 'state');
      let pid: number | undefined;
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        build: 'installed',
        installedBin: release.bin,
        readProcessStartTime: (candidate) => {
          const observed = readDaemonRunRecord(state);
          if (
            observed.kind === 'present' &&
            'pid' in observed.record &&
            observed.record.pid === candidate
          )
            return identityObservation(mode);
          return recordProcess(candidate)?.startTime;
        },
        scenarios: [
          scenario('outer', ['nested'], async (context) => {
            const run = (args: string[]) =>
              context.runCliInInstallation({
                installation: 'custody-installation',
                args,
                input: 'test\n',
                inputDescriptor: 'unlock\n',
              });
            try {
              await run(['setup']);
              pid = await waitForPid(join(state, 'ready'));
              remember(pid);
              return [passed('nested')];
            } finally {
              await run(['daemon', 'stop']);
            }
          }),
          {
            ...scenario('later', ['later'], async () => [passed('later')]),
            daemon: { kind: 'production-entry-own-installation' },
          },
        ],
      });
      expect(result.summary.cleanup).toBe('unresolved-launch');
      expect(result.exitCode).toBe(1);
      expect(result.summary.leftRunning ?? []).toEqual([]);
      expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain('installation blocked');
      expect(pid).toBeDefined();
      expect(processRunning(Number(pid))).toBe(false);
      const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
      expect(detail).toContain('Nested installation command exited 0. ' + reason);
      expect(detail).toContain('Nested installation stop exited 0');
      expectLaunchReports(evidence, 'outer', 'nested', detail, [
        'private identity observation',
        scratch,
        release.root,
      ]);
    },
  );

  it.each(['unchanged', 'failed'])(
    'checks the %s startup record on repeated nested setup',
    async (record) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const state = join(scratch, 'custody-installation', 'state');
      let pid: number | undefined;
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        build: 'installed',
        installedBin: release.bin,
        scenarios: [
          scenario('outer', ['nested'], async (context) => {
            const run = (args: string[]) =>
              context.runCliInInstallation({
                installation: 'custody-installation',
                args,
                input: 'test\n',
                inputDescriptor: 'unlock\n',
              });
            const original = readFileSync(release.program, 'utf8');
            try {
              await run(['setup']);
              pid = await waitForPid(join(state, 'ready'));
              remember(pid);
              const change =
                "const fs=require('node:fs');const path=process.argv[1];const old=JSON.parse(fs.readFileSync(path));fs.writeFileSync(path,JSON.stringify({...old,end:{kind:'failed_to_start',reason:'untyped'}}))";
              writeFileSync(
                release.program,
                record === 'unchanged'
                  ? '#!/bin/sh\nexit 0\n'
                  : '#!/bin/sh\nexec ' +
                      JSON.stringify(process.execPath) +
                      ' -e ' +
                      JSON.stringify(change) +
                      ' ' +
                      JSON.stringify(daemonRunRecordPath(state)) +
                      '\n',
              );
              await run(['setup']);
              return [passed('nested')];
            } finally {
              writeFileSync(release.program, original);
              await run(['daemon', 'stop']);
            }
          }),
          scenario('peer', ['peer'], async () => [passed('peer')]),
        ],
      });
      expect(readDaemonRunRecord(state)).toMatchObject({
        kind: 'present',
        record: { pid, end: { kind: record === 'unchanged' ? 'started' : 'failed_to_start' } },
      });
      expect(processRunning(Number(pid))).toBe(false);
      expect(result.summary.cleanup).toBe('released');
      expect(result.summary.scenarios[1]?.invariants).toEqual([passed('peer')]);
      expect(result.exitCode).toBe(record === 'unchanged' ? 0 : 1);
      if (record === 'failed')
        expectLaunchReports(
          evidence,
          'outer',
          'nested',
          'Nested installation command exited 0. The launcher provided no new readable record of a started daemon. Nested installation stop exited 0',
          [scratch, release.root],
        );
      else expect(result.summary.scenarios[0]?.invariants).toEqual([passed('nested')]);
    },
  );

  it.each(['production', 'nested'])(
    'keeps a zero exit and the missing %s record after command overflow',
    async (kind) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const overflow = () =>
        writeFileSync(
          release.program,
          '#!/bin/sh\nexec ' +
            JSON.stringify(process.execPath) +
            ' -e ' +
            JSON.stringify(
              "const timer=setTimeout(()=>process.exit(1),5000);process.once('SIGTERM',()=>clearTimeout(timer));process.stderr.write('x'.repeat(1048577));process.exitCode=0;",
            ) +
            '\n',
        );
      if (kind === 'production') overflow();
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        build: 'installed',
        installedBin: release.bin,
        scenarios: [
          scenario('outer', ['ready'], async (context) => {
            if (kind === 'nested') {
              const original = readFileSync(release.program, 'utf8');
              overflow();
              try {
                await context.runCliInInstallation({
                  installation: 'custody-installation',
                  args: ['setup'],
                });
              } finally {
                writeFileSync(release.program, original);
                await context.runCliInInstallation({
                  installation: 'custody-installation',
                  args: ['daemon', 'stop'],
                });
              }
            }
            return [passed('ready')];
          }),
          {
            ...scenario('peer', ['peer'], async () => [passed('peer')]),
            daemon: { kind: 'production-entry-own-installation' },
          },
        ],
      });
      expect(result.exitCode).toBe(1);
      expect(result.summary.cleanup).toBe('unresolved-launch');
      expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain('installation blocked');
      const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
      expect(detail).toContain(
        (kind === 'production' ? 'stendar setup' : 'Nested installation command') + ' exited 0',
      );
      expect(detail).toContain('product command output exceeded the byte limit');
      expect(detail).toContain('no new readable record of a started daemon');
      expectLaunchReports(evidence, 'outer', 'ready', detail, ['xxxx', release.root, scratch]);
    },
  );

  it.each(['successful', 'rejected'])(
    'keeps a failed nested launch through a %s final stop',
    async (stop) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, temporaryDirectory()),
        build: 'installed',
        installedBin: release.bin,
        scenarios: [
          scenario('outer', ['nested'], async (context) => {
            const command = (args: string[]) =>
              context.runCliInInstallation({ installation: 'custody-installation', args });
            writeFileSync(
              release.program,
              '#!/bin/sh\nexec ' +
                JSON.stringify(process.execPath) +
                ' -e ' +
                JSON.stringify(
                  "const timer=setTimeout(()=>process.exit(1),5000);process.once('SIGTERM',()=>clearTimeout(timer));process.stderr.write('x'.repeat(1048577));process.exitCode=7;",
                ) +
                '\n',
            );
            try {
              await command(['setup']);
            } finally {
              if (stop === 'rejected') chmodSync(release.program, 0o600);
              else writeFileSync(release.program, '#!/bin/sh\nexit 0\n');
              await command(['daemon', 'stop']);
            }
            return [passed('nested')];
          }),
          {
            ...scenario('next', ['next'], async () => [passed('next')]),
            daemon: { kind: 'production-entry-own-installation' },
          },
        ],
      });
      expect(result.exitCode).toBe(1);
      expect(result.summary.cleanup).toBe('unresolved-launch');
      expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain('installation blocked');
      const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
      expect(detail).toContain(
        'Nested installation command exited 7. product command output exceeded the byte limit',
      );
      if (stop === 'rejected') expect(detail).toContain('Nested installation stop could not run');
      expectLaunchReports(evidence, 'outer', 'nested', detail, [
        release.root,
        release.bin,
        'EACCES',
        'xxxx',
      ]);
    },
  );

  it.each(
    [false, true].flatMap((published) =>
      [
        { setup: 2, first: 4, final: 0 },
        { setup: 2, first: 4, final: 4 },
        { setup: 2, first: 0, final: 4 },
        { setup: 2, first: 0, final: 0 },
        { setup: 7, first: 0, final: 0 },
        { setup: 7, first: 4, final: 0 },
      ].map((row) => ({ ...row, published })),
    ),
  )(
    'retains nested setup exit $setup and intermediate stop $first across final cleanup $final with publication $published',
    async ({ setup, first, final, published }) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const unsafe = setup !== 2 || first !== 0 || final !== 0;
      const calls: (number | null)[] = [];
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, temporaryDirectory()),
        installedBin: release.bin,
        build: 'installed',
        scenarios: [
          scenario('outer', ['nested'], async (context) => {
            const run = async (args: string[], status: number) => {
              writeFileSync(
                release.program,
                '#!/bin/sh\necho private-nested-output\nexit ' + String(status) + '\n',
              );
              const result = await context.runCliInInstallation({
                installation: 'custody-installation',
                args,
              });
              calls.push(result.status);
            };
            try {
              await run(['setup'], setup);
              if (published) context.writeEvidence('setup.json', 'recorded');
              await run(['daemon', 'stop'], first);
              return [passed('nested')];
            } finally {
              await run(['daemon', 'stop'], final);
            }
          }),
          ...(unsafe
            ? [
                {
                  ...scenario('next', ['next'], async () => [passed('next')]),
                  daemon: { kind: 'production-entry-own-installation' as const },
                },
              ]
            : []),
        ],
      });
      expect(result.exitCode).toBe(unsafe ? 1 : 0);
      if (published) expect(readFileSync(join(evidence, 'setup.json'), 'utf8')).toBe('recorded\n');
      if (!unsafe) {
        expect(calls).toEqual([2, 0, 0]);
        expect(result.summary.cleanup).toBe('released');
        return;
      }
      expect(result.summary.cleanup).toBe('unresolved-launch');
      expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain('installation blocked');
      const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
      expect(detail).toContain('Nested installation command exited ' + String(setup));
      if (setup === 7) expect(detail).toContain('no new readable record');
      if (first === 4) expect(detail).toContain('Nested installation stop exited 4');
      expect(detail).toContain('Nested installation stop exited ' + String(final));
      expect(detail).toContain('cleanup could not be confirmed');
      expectLaunchReports(evidence, 'outer', 'nested', detail, [
        release.root,
        'private-nested-output',
      ]);
    },
  );

  it.each(
    ['setup', 'start', 'unlock'].flatMap((operation) =>
      [0, 4].map((stop) => ({ operation, stop })),
    ),
  )(
    'retains nested $operation rejection when evidence fails before final stop $stop',
    async ({ operation, stop }) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const calls: (number | null)[] = [];
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, temporaryDirectory()),
        installedBin: release.bin,
        build: 'installed',
        scenarios: [
          scenario('outer', ['nested'], async (context) => {
            const run = async (args: string[], status: number) => {
              writeFileSync(release.program, '#!/bin/sh\nexit ' + String(status) + '\n');
              const result = await context.runCliInInstallation({
                installation: 'custody-installation',
                args,
              });
              calls.push(result.status);
            };
            try {
              await run(operation === 'setup' ? ['setup'] : ['daemon', operation], 2);
              mkdirSync(join(evidence, 'setup.json'));
              context.writeEvidence('setup.json', 'private-setup-output');
              return [passed('nested')];
            } finally {
              await run(['daemon', 'stop'], stop);
            }
          }),
          scenario('peer', ['peer'], async () => [passed('peer')]),
        ],
      });
      expect(calls).toEqual(stop === 0 ? [2, 0] : [2]);
      expect(result.exitCode).toBe(1);
      if (stop === 0) {
        expect(result.summary.cleanup).toBe('released');
        expect(result.summary.scenarios[1]?.invariants).toEqual([passed('peer')]);
      } else {
        expect(result.summary.cleanup).toBe('unresolved-launch');
        expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain(
          'installation blocked',
        );
      }
      const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
      if (stop === 4) expect(detail).toContain('Nested installation stop exited 4');
      expect(detail).toContain('The verifier could not write evidence');
      expect(detail).toContain('Nested installation command exited 2');
      expectLaunchReports(evidence, 'outer', 'nested', detail, [
        release.root,
        'private-setup-output',
      ]);
    },
  );

  it.each(['evidence', 'status', 'recovered', 'live'])(
    'attributes the current nested launch and reconciles the final stop on %s',
    async (mode) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const state = join(scratch, 'custody-installation', 'state');
      const original = readFileSync(release.program, 'utf8');
      let pid: number | undefined;
      let stopped = false;
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        installedBin: release.bin,
        build: 'installed',
        scenarios: [
          scenario('peer', ['peer'], async () => [passed('peer')]),
          scenario('outer', ['nested'], async (context) => {
            const run = (args: string[]) =>
              context.runCliInInstallation({
                installation: 'custody-installation',
                args,
                inputDescriptor: 'unlock\n',
              });
            try {
              writeFileSync(release.program, '#!/bin/sh\nexit 2\n');
              const refusal = await run(['daemon', 'start', '--automation']);
              context.writeEvidence('refused.json', JSON.stringify({ status: refusal.status }));
              writeFileSync(release.program, original);
              await run(['daemon', 'start', '--locked']);
              pid = await waitForPid(join(state, 'ready'));
              remember(pid);
              if (mode === 'status') {
                writeFileSync(
                  release.program,
                  `#!/bin/sh\nexec "${process.execPath}" -e "process.on('SIGTERM',()=>process.exit(9));setTimeout(()=>process.exit(8),5000);process.stdout.write('x'.repeat(1100000))"\n`,
                );
                await run(['daemon', 'status']);
              } else if (mode === 'evidence') {
                mkdirSync(join(evidence, 'locked.json'));
                context.writeEvidence('locked.json', 'private-locked-output');
              } else {
                writeFileSync(release.program, '#!/bin/sh\necho private-stop-output\nexit 4\n');
                await run(['daemon', 'stop']);
              }
              return [passed('nested')];
            } finally {
              if (mode !== 'live') writeFileSync(release.program, original);
              try {
                await run(['daemon', 'stop']);
              } finally {
                stopped = pid !== undefined && !processRunning(pid);
                writeFileSync(release.program, original);
              }
            }
          }),
          scenario('next', ['next'], async () => [passed('next')]),
        ],
      });
      expect(pid).toBeDefined();
      expect(stopped).toBe(mode !== 'live');
      expect(result.exitCode).toBe(1);
      expect(readJsonRecord(join(evidence, 'refused.json'))).toEqual({ status: 2 });
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      const detail = result.summary.scenarios[1]?.invariants[0]?.detail ?? '';
      if (mode === 'evidence' || mode === 'status') {
        if (mode === 'status') expect(detail).toContain('Nested installation command exited 9');
        expect(detail).toContain('Nested installation command exited 0');
        expect(detail).toContain(
          mode === 'evidence'
            ? 'The verifier could not write evidence'
            : 'product command output exceeded the byte limit',
        );
        expect(result.summary.scenarios[2]?.invariants).toEqual([passed('next')]);
        expect(result.summary.cleanup).toBe('released');
      } else {
        expect(detail).toContain(
          'Nested installation stop exited 4. Nested installation cleanup could not be confirmed',
        );
        expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain(
          'installation blocked',
        );
        if (mode === 'recovered') {
          expect(detail).toContain('Nested installation stop exited 0');
          expect(detail).not.toContain(
            'stop exited 0. Nested installation cleanup could not be confirmed',
          );
        }
        for (const name of ['summary.json', 'manifest.json']) {
          const report = readJsonRecord(join(evidence, name));
          expect(report.leftRunning).toEqual(mode === 'live' ? [pid] : []);
          expect(report.cleanup).toBe(mode === 'live' ? 'left-running' : 'unresolved-launch');
          expect(report.cleanupDetail).toContain('Nested installation stop exited 4');
        }
      }
      expect(detail).not.toContain('Nested installation command exited 2');
      expectLaunchReports(evidence, 'outer', 'nested', detail, [
        release.root,
        'private-locked-output',
        'private-stop-output',
        scratch,
      ]);
    },
  );

  it('keeps the failing fresh nested launch through a confirmed stop and a failed final stop', async () => {
    const release = fakeInstalledRelease();
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const state = join(scratch, 'custody-installation', 'state');
    let nestedPid: number | undefined;
    let confirmed = false;
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      build: 'installed',
      installedBin: release.bin,
      scenarios: [
        scenario('outer', ['nested'], async (context) => {
          const run = (args: string[]) =>
            context.runCliInInstallation({
              installation: 'custody-installation',
              args,
              input: 'test\n',
              inputDescriptor: 'unlock\n',
            });
          const script = readFileSync(release.program, 'utf8');
          writeFileSync(
            release.program,
            script.replace('#!/bin/sh', '#!/bin/sh\nexport STENDAR_VERIFY_FAKE_CLI_EXIT=7'),
          );
          try {
            const started = await run(['setup']);
            if (started.status !== 7) throw new Error('unexpected setup result');
            nestedPid = await waitForPid(join(state, 'ready'));
            remember(nestedPid);
            writeFileSync(release.program, script);
            await run(['daemon', 'stop']);
          } finally {
            confirmed = nestedPid !== undefined && !processRunning(nestedPid);
            writeFileSync(release.program, '#!/bin/sh\necho private-stop-output\nexit 4\n');
            await run(['daemon', 'stop']);
          }
          return [passed('nested')];
        }),
      ],
    });
    expect(confirmed).toBe(true);
    expect(result.exitCode).toBe(1);
    expect(result.summary.cleanup).toBe('unresolved-launch');
    expect(result.summary.leftRunning).toEqual([]);
    const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
    expect(detail).toContain('Nested installation command exited 7');
    expect(detail).toContain('Nested installation stop exited 4');
    expectLaunchReports(evidence, 'outer', 'nested', detail, [
      release.root,
      'private-stop-output',
      'fake setup started',
    ]);
  });

  it.each(['live', 'unreadable', 'exited', 'absent'])(
    'checks nested rejection before another start when the record is %s',
    async (record) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const state = join(scratch, 'custody-installation', 'state');
      const commands = join(evidence, 'commands');
      const unsafe = record === 'live' || record === 'unreadable';
      let pid: number | undefined;
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        installedBin: release.bin,
        build: 'installed',
        scenarios: [
          scenario('outer', ['nested'], async (context) => {
            const run = (args: string[]) =>
              context.runCliInInstallation({
                installation: 'custody-installation',
                args,
                inputDescriptor: 'unlock\n',
              });
            const command =
              record === 'absent'
                ? ''
                : record === 'unreadable'
                  ? 'mkdir ' + JSON.stringify(daemonRunRecordPath(state))
                  : 'STENDAR_VERIFY_FAKE_RESTART_FAILURE="' +
                    (record === 'live' ? 'failed but live' : 'failed and exited') +
                    '" ' +
                    JSON.stringify(process.execPath) +
                    ' ' +
                    JSON.stringify(fakeCli) +
                    ' "$@"';
            writeFileSync(release.program, '#!/bin/sh\n' + command + '\nexit 2\n');
            try {
              const refused = await run(['daemon', 'start']);
              if (refused.status !== 2) throw new Error('unexpected rejection');
              if (record === 'live') {
                pid = await waitForPid(join(state, 'ready'));
                remember(pid);
              }
              writeFileSync(
                release.program,
                '#!/bin/sh\necho "$2" >> ' +
                  JSON.stringify(commands) +
                  '\nif [ "$2" = start ]; then exit 2; fi\n',
              );
              await run(['daemon', 'start']);
              return [passed('nested')];
            } finally {
              await run(['daemon', 'stop']);
            }
          }),
        ],
      });
      expect(readFileSync(commands, 'utf8').trim().split('\n')).toEqual(
        unsafe ? ['stop'] : ['start', 'stop'],
      );
      expect(result.exitCode).toBe(unsafe ? 1 : 0);
      if (!unsafe) {
        expect(result.summary.cleanup).toBe('released');
        return;
      }
      if (record === 'live') expect(result.summary.leftRunning).toContain(pid);
      const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
      expect(detail).toContain('Nested installation command exited 2');
      expect(detail).toContain('cleanup could not be confirmed');
      if (record === 'unreadable') {
        expect(detail).toContain(
          'Nested installation command exited 2. The new daemon record is unreadable',
        );
        expect(detail).toContain(
          'Nested installation stop exited 0. The previous daemon record is unreadable. The new daemon record is unreadable',
        );
      }
      expectLaunchReports(evidence, 'outer', 'nested', detail, [scratch, 'fake daemon']);
    },
  );

  it.each(['automatic', 'explicit'])(
    'rejects a nested zero exit with a fresh failed process and permits work after %s release',
    async (mode) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const directory = join(scratch, 'custody-installation', 'state');
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        installedBin: release.bin,
        build: 'installed',
        scenarios: [
          scenario('outer', ['nested'], async (context) => {
            const run = (args: string[]) =>
              context.runCliInInstallation({
                installation: 'custody-installation',
                args,
                inputDescriptor: 'unlock\n',
              });
            const script = readFileSync(release.program, 'utf8');
            writeFileSync(
              release.program,
              '#!/bin/sh\nSTENDAR_VERIFY_FAKE_RESTART_FAILURE="failed and exited" ' +
                JSON.stringify(process.execPath) +
                ' ' +
                JSON.stringify(fakeCli) +
                ' "$@"\nexit 0\n',
            );
            try {
              await run(['daemon', 'start']);
              return [passed('nested')];
            } finally {
              writeFileSync(release.program, script);
              if (mode === 'explicit') await run(['daemon', 'stop']);
            }
          }),
          scenario('peer', ['peer'], async () => [passed('peer')]),
        ],
      });
      const record = readDaemonRunRecord(directory);
      if (record.kind !== 'present' || !('pid' in record.record))
        throw new Error('no nested process');
      remember(record.record.pid);
      expect(record.record.end.kind).toBe('failed_to_start');
      expect(processRunning(record.record.pid)).toBe(false);
      expect(result.summary.cleanup).toBe('released');
      expect(result.summary.scenarios[1]?.invariants).toEqual([passed('peer')]);
      expect(result.exitCode).toBe(1);
      expectLaunchReports(
        evidence,
        'outer',
        'nested',
        'Nested installation command exited 0. The launcher provided no new readable record of a started daemon. Nested installation stop exited 0',
        [release.root, scratch],
      );
    },
  );

  it.each(['explicit', 'automatic', 'cancelled', 'throwing'])(
    'blocks further shared production work after an uncertain %s nested stop',
    async (mode) => {
      const release = fakeInstalledRelease();
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const controller = new AbortController();
      const state = join(scratch, 'custody-installation', 'state');
      const stop = join(evidence, 'stopping');
      const entered: string[] = [];
      let nested: number | undefined;
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        build: 'installed',
        installedBin: release.bin,
        signal: controller.signal,
        scenarios: [
          scenario('peer', ['peer'], async () => [passed('peer')]),
          scenario('outer', ['nested'], async (context) => {
            const run = (args: string[]) =>
              context.runCliInInstallation({
                installation: 'custody-installation',
                args,
                input: 'test\n',
                inputDescriptor: 'unlock\n',
              });
            await run(['setup']);
            nested = await waitForPid(join(state, 'ready'));
            remember(nested);
            writeFileSync(
              release.program,
              '#!/bin/sh\necho $$ > ' +
                JSON.stringify(stop) +
                '\necho private-stop-output\n' +
                (mode === 'cancelled' ? 'sleep 0.3\n' : '') +
                'exit ' +
                (mode === 'explicit' ? '0' : '4') +
                '\n',
            );
            if (mode === 'throwing') throw new Error('scenario assertion failed');
            if (mode === 'explicit') await run(['daemon', 'stop']);
            if (mode === 'cancelled') {
              const pending = run(['daemon', 'stop']);
              await waitForPid(stop);
              controller.abort();
              await pending;
            }
            return [passed('nested')];
          }),
          scenario('next', ['next'], async () => {
            entered.push('next');
            return [passed('next')];
          }),
        ],
      });
      expect(entered).toEqual([]);
      expect(existsSync(stop)).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.summary.leftRunning).toEqual([nested]);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      const expected =
        'Nested installation stop exited ' +
        (mode === 'explicit' ? '0' : '4') +
        '. Nested installation cleanup could not be confirmed';
      if (mode !== 'explicit') {
        expect(result.summary.cleanupDetail).toContain(expected);
        expect(readJsonRecord(join(evidence, 'manifest.json')).cleanupDetail).toContain(expected);
      }
      expectLaunchReports(
        evidence,
        'outer',
        'nested',
        mode === 'throwing'
          ? 'scenario failed. Nested installation command exited 0. ' + expected
          : expected + '. Nested installation command exited 0',
        ['scenario assertion failed', 'private-stop-output', scratch],
      );
      if (mode !== 'cancelled') {
        const detail = result.summary.scenarios[2]?.invariants[0]?.detail ?? '';
        expect(detail).toContain('incomplete daemon cleanup');
        expectLaunchReports(evidence, 'next', 'next', detail, ['private-stop-output']);
      }
      expect(processRunning(Number(result.summary.runtime.daemonPid))).toBe(false);
    },
  );

  it('keeps a rejected nested setup private and blocks later installations', async () => {
    const release = fakeInstalledRelease();
    const evidence = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, temporaryDirectory()),
      build: 'installed',
      installedBin: release.bin,
      scenarios: [
        scenario('outer', ['nested'], async (context) => {
          chmodSync(release.program, 0o600);
          await context.runCliInInstallation({
            installation: 'custody-installation',
            args: ['setup'],
          });
          return [passed('nested')];
        }),
        {
          ...scenario('next', ['next'], async () => [passed('next')]),
          daemon: { kind: 'production-entry-own-installation' },
        },
      ],
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary.cleanup).toBe('unresolved-launch');
    expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain('installation blocked');
    expectLaunchReports(
      evidence,
      'outer',
      'nested',
      'Nested installation command could not run. Nested installation stop could not run. Nested installation cleanup could not be confirmed',
      [release.bin, release.root, 'EACCES'],
    );
  });

  it('keeps a rejected CLI command and its path private when no status was returned', async () => {
    const release = fakeInstalledRelease();
    chmodSync(release.program, 0o600);
    const evidence = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, temporaryDirectory()),
      build: 'installed',
      installedBin: release.bin,
      scenarios: [scenario('setup', ['started'], async () => [passed('started')])],
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary.cleanup).toBe('unresolved-launch');
    expectLaunchReports(evidence, 'setup', 'started', 'stendar setup could not run', [
      release.bin,
      release.root,
      'EACCES',
    ]);
  });

  it('runs an any-build scenario against the stendar and stendar-mcp-stdio launchers that the installed bin directory links to', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const release = fakeInstalledRelease();
    const pidFile = join(evidence, 'daemon.pid');
    const observed: Record<string, unknown> = {};
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      build: 'installed',
      installedBin: release.bin,
      scenarios: [
        scenario('alpha', ['alpha-launchers'], async (context) => {
          observed.cli = context.cli;
          observed.mcp = context.mcp;
          observed.installedRelease = context.installedRelease;
          observed.cliOutput = (await context.runCliResult(['status'])).stdout;
          observed.mcpOutput = (
            await context.runProduct(context.mcp.command, [...context.mcp.args, '--probe'])
          ).stdout;
          return [passed('alpha-launchers')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(0);
    expect(observed).toEqual({
      cli: { command: join(release.bin, 'stendar'), args: [] },
      mcp: { command: join(release.bin, 'stendar-mcp-stdio'), args: [] },
      installedRelease: { bin: release.bin, root: release.root, program: release.program },
      cliOutput: 'installed-cli status\n',
      mcpOutput: 'installed-mcp --probe\n',
    });
  });

  it.each([
    { case: 'no installed bin directory', bin: (): string | undefined => undefined },
    {
      case: 'a bin directory without the installed launchers',
      bin: (): string | undefined => temporaryDirectory(),
    },
  ])(
    'fails an installed build run with $case before it launches a daemon and names STENDAR_VERIFY_INSTALLED_BIN',
    async ({ bin }) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const pidFile = join(evidence, 'daemon.pid');
      const installedBin = bin();
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        build: 'installed',
        ...(installedBin === undefined ? {} : { installedBin }),
        scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
        daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
      });
      if (existsSync(pidFile)) remember(readPid(pidFile));
      expect(result.exitCode).toBe(1);
      expect(existsSync(pidFile)).toBe(false);
      if (installedBin) expect(JSON.stringify(result.summary)).not.toContain(installedBin);
      expect(result.summary.scenarios).toEqual([
        {
          name: 'alpha',
          invariants: [
            {
              id: 'alpha-ready',
              status: 'failed',
              detail: matching.stringContaining('STENDAR_VERIFY_INSTALLED_BIN'),
            },
          ],
        },
      ]);
    },
  );

  it('applies an installed-only scenario to installed builds and records it as not applicable on a workspace build', () => {
    const installedOnly: ScenarioModule = {
      ...scenario('installed-only', ['installed-ready'], async () => [passed('installed-ready')]),
      applicability: {
        local: true,
        ci: ['ubuntu'],
        build: 'installed',
        platforms: ['linux'],
        terminal: 'none',
      },
    };
    expect(scenarioApplies(installedOnly, 'ci', 'linux', 'installed')).toBe(true);
    expect(scenarioApplies(installedOnly, 'local', 'linux', 'installed')).toBe(true);
    expect(scenarioApplies(installedOnly, 'ci', 'linux', 'workspace')).toBe(false);
    expect(
      selectScenarios({ root: packageRoot, scenarios: [installedOnly], os: 'linux', context: 'ci' })
        .skipped,
    ).toEqual([{ name: 'installed-only', reason: 'not-applicable' }]);
  });
});

describe('verify-stendar verification launch groups', () => {
  it('skips a workspace-only scenario on an installed build and still runs the production group', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const environmentLog = join(evidence, 'environment.log');
    let ran = false;
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      build: 'installed',
      installedBin: fakeInstalledRelease().bin,
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')]),
        verificationScenario('venue', ['venue-ready'], async () => {
          ran = true;
          return [passed('venue-ready')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: environmentLog },
    });
    const launched = readEnvironmentLog(environmentLog);
    for (const entry of launched) remember(entry.pid);
    expect(result.exitCode).toBe(0);
    expect(result.summary.skipped).toEqual([{ name: 'venue', reason: 'not-applicable' }]);
    expect(result.summary.scenarios.map((entry) => entry.name)).toEqual(['alpha']);
    expect(ran).toBe(false);
    expect(launched.map((entry) => entry.config)).toEqual(['']);
  });

  it('fails a verification scenario that claims a build other than workspace without launching a daemon, because the verification entry composes workspace modules', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const environmentLog = join(evidence, 'environment.log');
    let ran = false;
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      build: 'installed',
      installedBin: fakeInstalledRelease().bin,
      scenarios: [
        {
          ...verificationScenario('venue', ['venue-ready'], async () => {
            ran = true;
            return [passed('venue-ready')];
          }),
          applicability: {
            local: true,
            ci: ['ubuntu'],
            build: 'any',
            platforms: ['linux'],
            terminal: 'none',
          },
        },
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: environmentLog },
    });
    for (const entry of readEnvironmentLog(environmentLog)) remember(entry.pid);
    expect(result.exitCode).toBe(1);
    expect(ran).toBe(false);
    expect(readEnvironmentLog(environmentLog)).toEqual([]);
    expect(result.summary.scenarios).toEqual([
      {
        name: 'venue',
        invariants: [
          {
            id: 'venue-ready',
            status: 'failed',
            detail:
              'venue launches the verification entry, which composes workspace modules, and must declare the workspace build',
          },
        ],
      },
    ]);
  });

  it.each([
    {
      violation: 'a verification scenario with a prerequisite',
      registry: (): ScenarioModule[] => [
        verificationScenario('venue', ['venue-ready'], async () => [passed('venue-ready')]),
        {
          ...verificationScenario('venue-two', ['venue-two-ready'], async () => [
            passed('venue-two-ready'),
          ]),
          prerequisites: ['venue'],
        },
      ],
      detail: 'venue-two launches the verification entry and must declare no prerequisites',
    },
    {
      violation: 'a production scenario whose prerequisite launches the verification entry',
      registry: (): ScenarioModule[] => [
        verificationScenario('venue', ['venue-ready'], async () => [passed('venue-ready')]),
        scenario('beta', ['beta-ready'], async () => [passed('beta-ready')], ['venue']),
      ],
      detail: 'beta names prerequisite venue that launches another daemon kind',
    },
  ])('fails the run without launching a daemon for $violation', async ({ registry, detail }) => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: registry(),
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    if (existsSync(pidFile)) remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(existsSync(pidFile)).toBe(false);
    const invariants = result.summary.scenarios.flatMap((entry) => entry.invariants);
    expect(invariants.length).toBeGreaterThan(0);
    expect(invariants.map((invariant) => invariant.detail)).toEqual(invariants.map(() => detail));
  });

  it('finds no declaration violation in the production registry', () => {
    expect(scenarioDeclarationFailures(productionScenarios)).toEqual([]);
  });

  it('runs the production group first and then each verification scenario on its own released daemon', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const environmentLog = join(evidence, 'environment.log');
    const calls: { name: string; pid: number; scratchRoot: string; earlierAlive: boolean[] }[] = [];
    const record =
      (name: string, id: string): NonNullable<ScenarioModule['phases']['mutation']> =>
      async (context) => {
        calls.push({
          name,
          pid: context.daemonPid,
          scratchRoot: context.scratchRoot,
          earlierAlive: calls.map((call) => processRunning(call.pid)),
        });
        return processRunning(context.daemonPid)
          ? [passed(id)]
          : [{ id, status: 'failed', detail: 'scenario daemon was not running' }];
      };
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        verificationScenario(
          'venue-one',
          ['venue-one-ready'],
          record('venue-one', 'venue-one-ready'),
        ),
        scenario('alpha', ['alpha-ready'], record('alpha', 'alpha-ready')),
        verificationScenario(
          'venue-two',
          ['venue-two-ready'],
          record('venue-two', 'venue-two-ready'),
        ),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: environmentLog },
    });
    for (const entry of readEnvironmentLog(environmentLog)) remember(entry.pid);
    expect(result.exitCode).toBe(0);
    expect(calls.map((call) => call.name)).toEqual(['alpha', 'venue-one', 'venue-two']);
    expect(calls.map((call) => call.scratchRoot)).toEqual([
      scratch,
      join(scratch, 'venue-one'),
      join(scratch, 'venue-two'),
    ]);
    expect(new Set(calls.map((call) => call.pid)).size).toBe(3);
    expect(calls.map((call) => call.earlierAlive)).toEqual([[], [false], [false, false]]);
    expect(calls.map((call) => processRunning(call.pid))).toEqual([false, false, false]);
  });

  it('refuses groups that share a scratch directory or claim the same evidence', () => {
    const first = {
      ...verificationScenario('one', ['ready'], async () => [passed('ready')]),
      artifacts: ['observation.json'],
    };
    expect(scenarioDeclarationFailures([first, { ...first, name: 'two' }])).toEqual([
      'duplicate evidence artifact: observation.json',
    ]);
    expect(scenarioDeclarationFailures([first, { ...first, artifacts: [] }])).toEqual([
      'duplicate scenario: one',
    ]);
  });

  it.each(['released', 'cancelled', 'refuse-stop', 'false-success'])(
    'isolates nested custody launches and checks the final stop when %s',
    async (outcome) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const installation = 'custody-installation';
      const state = join(scratch, installation, 'state');
      const file = join(state, 'ready');
      const launches = join(evidence, 'launches');
      const controller = new AbortController();
      const nested: number[] = [];
      const overlapped: boolean[] = [];
      const peers: string[] = [];
      const stopped = Promise.withResolvers<void>();
      const timeout = setTimeout(stopped.resolve, 7000);
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, scratch),
          requiredEndStates: [],
          signal: controller.signal,
          daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: launches },
          scenarios: [
            scenario('production', ['setup'], async (context) => {
              const run = (args: string[]) =>
                context.runCliInInstallation({
                  installation,
                  args,
                  input: 'enroll\n',
                  inputDescriptor: 'unlock\n',
                });
              try {
                for (const command of [['setup'], ['daemon', 'start']]) {
                  if (nested.length) {
                    await run(['daemon', 'stop']);
                    rmSync(file);
                  }
                  await run(command);
                  const pid = await waitForPid(file);
                  remember(pid);
                  nested.push(pid);
                  overlapped.push(
                    readEnvironmentLog(launches).some(
                      (row) => row.config !== '' && processRunning(row.pid),
                    ),
                  );
                }
                if (outcome === 'cancelled') controller.abort();
                else if (outcome !== 'released') writeFileSync(join(state, outcome), '1');
                return [passed('setup')];
              } finally {
                await run(['daemon', 'stop']);
                stopped.resolve();
              }
            }),
            ...['a', 'b', 'c', 'queued'].map((name) =>
              verificationScenario(name, [name], async () => {
                peers.push(name);
                await stopped.promise;
                return [passed(name)];
              }),
            ),
          ],
        });
        expect(nested).toHaveLength(2);
        expect(new Set(nested).size).toBe(2);
        expect(overlapped).toEqual([false, false]);
        expect(readEnvironmentLog(launches).filter((row) => row.config)).toHaveLength(
          outcome === 'released' ? 4 : 0,
        );
        expect(peers.sort()).toEqual(outcome === 'released' ? ['a', 'b', 'c', 'queued'] : []);
        const stuck = outcome === 'refuse-stop' || outcome === 'false-success';
        expect(nested.map((pid) => processRunning(pid))).toEqual([false, stuck]);
        expect(result.exitCode).toBe(outcome === 'released' ? 0 : 1);
        expect(result.summary.cleanup).toBe(stuck ? 'left-running' : 'released');
        if (stuck)
          expect(readJsonRecord(join(evidence, 'manifest.json')).leftRunning).toEqual([nested[1]]);
        expect(new Set(readFileSync(join(state, 'caches'), 'utf8').trim().split('\n'))).toEqual(
          new Set([join(scratch, installation, 'cli-compile-cache')]),
        );
      } finally {
        clearTimeout(timeout);
        stopped.resolve();
        remember(positivePidIn(file));
        for (const row of readEnvironmentLog(launches)) remember(row.pid);
      }
    },
  );

  it('keeps the original launch failure when a concurrent peer is cancelled', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const entry = join(evidence, 'entry.mjs');
    const launches = join(evidence, 'launches');
    writeFileSync(
      entry,
      `if (process.env.STENDAR_VERIFICATION_VENUE_CONFIG.endsWith('/broken/venue.json')) process.exit(3);
      await import(${JSON.stringify(fakeDaemon)});`,
    );
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const released = Promise.withResolvers<void>();
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      requiredEndStates: [],
      verificationDaemonEntry: entry,
      signal: controller.signal,
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: launches },
      scenarios: [
        verificationScenario('broken', ['start'], async () => [passed('start')]),
        verificationScenario('peer', ['peer'], async () => {
          released.resolve();
          return [passed('peer')];
        }),
        ...['a', 'b', 'c', 'd'].map((name) =>
          verificationScenario(name, [name], async (context) => {
            await released.promise;
            if (name === 'd') controller.abort();
            const interrupted = Promise.withResolvers<void>();
            const listener = addAbortListener(context.signal, () => interrupted.resolve());
            await interrupted.promise;
            listener[Symbol.dispose]();
            return [passed(name)];
          }),
        ),
      ],
    });
    clearTimeout(timeout);
    const expected = {
      id: 'start',
      status: 'failed',
      detail: 'verification daemon did not reach nonce-bound liveness',
    };
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios[0]?.invariants).toEqual([expected]);
    expect(readJsonRecord(join(evidence, 'broken.result.json')).invariants).toEqual([expected]);
    expect(readJsonRecord(join(evidence, 'peer.result.json')).invariants).toEqual([passed('peer')]);
    expect(readJsonRecord(join(evidence, 'manifest.json'))).toMatchObject({
      invariants: result.summary.scenarios.flatMap((row) => row.invariants),
      verificationRuntimes: result.summary.verificationRuntimes,
    });
    expect(readEnvironmentLog(launches).filter((row) => processRunning(row.pid))).toEqual([]);
  });

  it('retains clean prerequisite evidence outside a successful named summary', async () => {
    const evidence = temporaryDirectory();
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, temporaryDirectory()),
      scenarioNames: ['beta'],
      scenarios: [
        scenario('alpha', ['a'], async () => [passed('a')]),
        scenario('beta', ['b'], async () => [passed('b')], ['alpha']),
      ],
    });
    expect(result.exitCode).toBe(0);
    expect(result.summary.scenarios.map((row) => row.name)).toEqual(['beta']);
    expect(readJsonRecord(join(evidence, 'alpha.result.json'))).toEqual({
      name: 'alpha',
      invariants: [passed('a')],
    });
  });

  it.each(['selected', 'prerequisite', 'quoted prerequisite'])(
    'fails a %s with a registered secret in its result and preserves peers',
    async (mode) => {
      const evidence = temporaryDirectory();
      let detail = '';
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, temporaryDirectory()),
        ...(mode === 'selected' ? {} : { scenarioNames: ['beta'] }),
        scenarios: [
          scenario('alpha', ['a'], async (context) => {
            detail =
              mode === 'quoted prerequisite'
                ? 'registered "diagnostic" value'
                : context.daemonToken;
            if (mode === 'quoted prerequisite') context.rememberSecret(detail);
            return [{ ...passed('a'), detail }];
          }),
          scenario('beta', ['b'], async () => [passed('b')], ['alpha']),
        ],
      });
      expect(detail.length).toBeGreaterThan(15);
      expect(result.exitCode).toBe(1);
      expect(result.summary.scenarios.map((row) => row.name)).toEqual(['alpha', 'beta']);
      expect(result.summary.scenarios[1]?.invariants).toEqual([passed('b')]);
      expectLaunchReports(
        evidence,
        'alpha',
        'a',
        '[redacted]. generated secret remained in evidence',
        [detail],
      );
      expect(readJsonRecord(join(evidence, 'beta.result.json')).invariants).toEqual([passed('b')]);
      expect(readJsonRecord(join(evidence, 'manifest.json')).invariants).toEqual(
        result.summary.scenarios.flatMap((row) => row.invariants),
      );
    },
  );

  it.each(['evidence', 'runtime', 'unattributed'])(
    'fails on leaked %s without overwriting independent results',
    async (source) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        requiredEndStates: [],
        scenarios: [
          verificationScenario('leak', ['leak'], async (context) => {
            if (source === 'evidence') context.writeEvidence('trace.txt', context.daemonToken);
            else if (source === 'runtime')
              writeFileSync(join(context.scratchRoot, 'state', 'runtime.log'), context.daemonToken);
            else writeFileSync(join(evidence, 'unowned.txt'), context.daemonToken);
            return [passed('leak')];
          }),
          verificationScenario('peer', ['peer'], async () => [passed('peer')]),
        ],
      });
      expect(result.exitCode).toBe(1);
      const detail = 'generated secret remained in evidence';
      const leak =
        source === 'unattributed' ? passed('leak') : { id: 'leak', status: 'failed', detail };
      if (source !== 'runtime')
        expect(
          readFileSync(
            join(evidence, source === 'evidence' ? 'trace.txt' : 'unowned.txt'),
            'utf8',
          ).trim(),
        ).toBe('[redacted]');
      const summary = readJsonRecord(join(evidence, 'summary.json'));
      const manifest = readJsonRecord(join(evidence, 'manifest.json'));
      for (const report of [manifest, summary]) {
        expect(report.result).toBe('failed');
        if (source === 'unattributed') expect(report.detail).toContain(detail);
      }
      expect(summary.scenarios).toEqual([
        { name: 'leak', invariants: [leak] },
        { name: 'peer', invariants: [passed('peer')] },
      ]);
      expect(manifest.invariants).toEqual([leak, passed('peer')]);
      expect(readJsonRecord(join(evidence, 'leak.result.json')).invariants).toEqual([leak]);
      expect(readJsonRecord(join(evidence, 'peer.result.json')).invariants).toEqual([
        passed('peer'),
      ]);
    },
  );

  it('keeps verification refusals out of the production runtime', async () => {
    const evidence = temporaryDirectory();
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, temporaryDirectory()),
      requiredEndStates: [],
      startupTimeoutMs: 1000,
      daemonEnvironment: { STENDAR_VERIFY_HEALTH_NONCE: 'mismatch' },
      scenarios: [verificationScenario('only', ['only'], async () => [passed('only')])],
    });
    for (const pid of result.refusedSignals) remember(pid);
    expect(result.refusedSignals).toHaveLength(1);
    expect(result.summary.verificationRuntimes?.[0]?.daemonPid).toBe(result.refusedSignals[0]);
    for (const name of ['summary.json', 'manifest.json'])
      expect(readJsonRecord(join(evidence, name)).runtime).toEqual({
        daemonPid: null,
        startupNonce: null,
        baseUrl: null,
      });
  });

  it('reports mixed runtime identities in registry order across reversed completions', async () => {
    const evidence = temporaryDirectory();
    const seen = new Map<string, { scenario: string; daemonPid: number; startupNonce: string }>();
    const second = Promise.withResolvers<void>();
    const observe =
      (name: string): NonNullable<ScenarioModule['phases']['mutation']> =>
      async (context) => {
        if (name === 'first') await Promise.race([second.promise, wait(3000)]);
        seen.set(name, {
          scenario: name,
          daemonPid: context.daemonPid,
          startupNonce: context.startupNonce,
        });
        if (name === 'second') second.resolve();
        return [passed(name)];
      };
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, temporaryDirectory()),
      requiredEndStates: [],
      scenarios: [
        {
          ...scenario('own', ['own'], observe('own')),
          daemon: { kind: 'production-entry-own-installation' },
        },
        verificationScenario('first', ['first'], observe('first')),
        verificationScenario('second', ['second'], observe('second')),
      ],
    });
    expect(result.exitCode).toBe(0);
    expect([...seen.keys()].indexOf('second')).toBeLessThan([...seen.keys()].indexOf('first'));
    const expected = ['own', 'first', 'second'].map((name) => seen.get(name));
    expect(result.summary.verificationRuntimes).toEqual(expected);
    expect(readJsonRecord(join(evidence, 'manifest.json')).verificationRuntimes).toEqual(expected);
  });

  it('refuses a nested launch at the descriptor limit without abandoning the active daemon', () => {
    const evidence = temporaryDirectory();
    const log = join(evidence, 'launches');
    const input = {
      ...groupInput(packageRoot, evidence, temporaryDirectory()),
      requiredEndStates: [],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: log },
      scenarios: [
        scenario('outer', ['nested'], async () => []),
        verificationScenario('next', ['next'], async () => []),
      ],
    };
    const child = spawnSync(
      'bash',
      [
        '-c',
        'ulimit -n 96 && exec "$@"',
        'limit',
        process.execPath,
        '--input-type=module',
        '-e',
        `
      import fs from 'node:fs';
      import {runVerifier} from './dist/index.js';
      const input=JSON.parse(process.argv[1]);
      input.scenarios[0].phases.mutation=async context=>{
        const held=[];
        try {
          try { for (let i=0;i<96;i++) held.push(fs.openSync('/dev/null','r')); }
          catch (error) { if (error.code!=='EMFILE') throw error; }
          await context.runCliInInstallation({installation:'custody-installation',args:['setup']});
        } finally {
          for (const fd of held) fs.closeSync(fd);
        }
        return [];
      };
      const result=await runVerifier(input);
      process.stdout.write('controlled exit '+ result.exitCode);
    `,
        JSON.stringify(input),
      ],
      { cwd: packageRoot, env: inheritedProcessEnvironment(), encoding: 'utf8', timeout: 20_000 },
    );
    const launched = readEnvironmentLog(log);
    for (const { pid } of launched) remember(pid);
    expect(launched).toHaveLength(1);
    expect(child.stderr).not.toContain('Unhandled');
    expect(child.status).toBe(0);
    expect(child.stdout).toBe('controlled exit 1');
    expectLaunchReports(
      evidence,
      'outer',
      'nested',
      'Nested installation command could not run. The previous daemon record is unreadable. Nested installation stop exited 0. Nested installation cleanup could not be confirmed',
      ['EMFILE', packageRoot],
    );
    expect(readJsonRecord(join(evidence, 'manifest.json')).cleanup).toBe('unresolved-launch');
    expect(readJsonRecord(join(evidence, 'next.result.json')).invariants).toEqual([
      {
        id: 'next',
        status: 'failed',
        detail: 'installation blocked by incomplete daemon cleanup after an unresolved launch',
      },
    ]);
    expect(launched.filter(({ pid }) => processRunning(pid))).toEqual([]);
  }, 25000);

  it.each(['runtime', 'evidence'])(
    'finishes redaction and cleanup after a failed %s inspection',
    async (source) => {
      const evidence = temporaryDirectory();
      let root = '';
      let secret = '';
      const owned = mkdtempSync(join(tmpdir(), 'verify-stendar.'));
      dirs.push(owned);
      const input = groupInput(packageRoot, evidence, owned);
      const result = await runVerifier({
        ...input,
        releaseScratch: true,
        requiredEndStates: [],
        scenarios: [
          verificationScenario('peer', ['peer'], async () => [passed('peer')]),
          {
            ...scenario('owner', ['owner'], async (context) => {
              root = context.scratchRoot;
              secret = context.daemonToken;
              context.writeEvidence('z-private.txt', secret);
              if (source === 'runtime') mkdirSync(join(root, 'state', 'runtime.log'));
              else {
                context.writeEvidence('a-unreadable.txt', 'non-sensitive');
                fs.renameSync(join(evidence, 'a-unreadable.txt'), join(evidence, 'original.txt'));
                symlinkSync(join(root, 'missing'), join(evidence, 'a-unreadable.txt'));
              }
              return [passed('owner')];
            }),
            daemon: { kind: 'production-entry-own-installation' },
          },
        ],
      });
      expect(result.exitCode).toBe(1);
      expect(root).not.toBe('');
      expect(existsSync(owned)).toBe(false);
      expect(readFileSync(join(evidence, 'z-private.txt'), 'utf8').trim()).toBe('[redacted]');
      const detail = result.summary.scenarios[1]?.invariants[0]?.detail ?? '';
      expect(detail).toContain('could not inspect');
      expect(detail).toContain('generated secret remained in evidence');
      expectLaunchReports(evidence, 'owner', 'owner', detail, [root, secret, 'EISDIR', 'ENOENT']);
      for (const file of ['summary.json', 'manifest.json']) {
        const report = readJsonRecord(join(evidence, file));
        expect(report.result).toBe('failed');
        expect(report.detail).toContain('could not inspect');
      }
      expect(readJsonRecord(join(evidence, 'peer.result.json')).invariants).toEqual([
        passed('peer'),
      ]);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      expect(readJsonRecord(join(evidence, 'manifest.json')).invariants).toContainEqual(
        passed('peer'),
      );
    },
  );

  it.each(['recorded', 'recorded prerequisite', 'declared prerequisite'])(
    'fails the owner when a %s output disappears before inspection',
    async (source) => {
      const evidence = temporaryDirectory();
      const path = join(evidence, 'trace.txt');
      const declared = source === 'declared prerequisite';
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, temporaryDirectory()),
        scenarioNames: source === 'recorded' ? ['owner', 'peer'] : ['peer'],
        scenarios: [
          {
            ...scenario('owner', ['owner'], async (context) => {
              if (declared) writeFileSync(path, 'checkpoint');
              else context.writeEvidence('trace.txt', 'checkpoint');
              return [passed('owner')];
            }),
            artifacts: declared ? ['trace.txt'] : [],
          },
          scenario(
            'peer',
            ['peer'],
            async () => {
              fs.unlinkSync(path);
              return [passed('peer')];
            },
            ['owner'],
          ),
        ],
      });
      expect(result.exitCode).toBe(1);
      expectLaunchReports(
        evidence,
        'owner',
        'owner',
        declared
          ? 'missing evidence artifact trace.txt'
          : 'The verifier could not inspect or redact all evidence',
        [evidence],
      );
      expect(result.summary.scenarios).toContainEqual({
        name: 'peer',
        invariants: [passed('peer')],
      });
      expect(readJsonRecord(join(evidence, 'peer.result.json')).invariants).toEqual([
        passed('peer'),
      ]);
      expect(readJsonRecord(join(evidence, 'manifest.json')).secrets).toEqual({
        includedInEvidence: null,
      });
    },
  );

  it.each(['declared', 'recorded'])(
    'requires a regular file for a %s artifact even when the directory exists',
    async (source) => {
      const evidence = temporaryDirectory();
      const scratch = mkdtempSync(join(tmpdir(), 'verify-stendar.'));
      dirs.push(scratch);
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        releaseScratch: true,
        requiredEndStates: [],
        scenarios: [
          {
            ...verificationScenario('owner', ['owner'], async (context) => {
              const file = join(evidence, 'a-data.txt');
              if (source === 'recorded') {
                context.writeEvidence('a-data.txt', 'initial');
                fs.renameSync(file, join(evidence, 'initial.txt'));
              }
              mkdirSync(file);
              return [passed('owner')];
            }),
            artifacts: source === 'declared' ? ['a-data.txt'] : [],
          },
          verificationScenario('peer', ['peer'], async () => [passed('peer')]),
        ],
      });
      expect(result.exitCode).toBe(1);
      expect(existsSync(scratch)).toBe(false);
      expectLaunchReports(
        evidence,
        'owner',
        'owner',
        'The verifier could not inspect or redact all evidence',
        [scratch, evidence, 'EISDIR'],
      );
      expect(readJsonRecord(join(evidence, 'peer.result.json')).invariants).toEqual([
        passed('peer'),
      ]);
    },
  );

  it.each(
    ['owner.result.json', 'manifest.json', 'summary.json'].flatMap((file) =>
      ['directory', 'link', 'hard link'].map((kind) => ({ file, kind })),
    ),
  )('continues publishing after a $kind blocks $file', async ({ file, kind }) => {
    const evidence = temporaryDirectory();
    const scratch = mkdtempSync(join(tmpdir(), 'verify-stendar.'));
    dirs.push(scratch);
    const target = join(temporaryDirectory(), 'untouched');
    const original = kind === 'hard link' ? 'mcr_' + 'c'.repeat(32) : 'untouched';
    writeFileSync(target, original);
    const blocked = join(evidence, file);
    if (kind === 'directory') mkdirSync(blocked);
    else if (kind === 'hard link') fs.linkSync(target, blocked);
    else symlinkSync(target, blocked);
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      releaseScratch: true,
      requiredEndStates: [],
      scenarios: ['owner', 'peer'].map((name) =>
        verificationScenario(name, [name], async () => [passed(name)]),
      ),
    });
    expect(readFileSync(target, 'utf8')).toBe(original);
    if (kind === 'hard link') expect(fs.statSync(blocked).nlink).toBe(2);
    expect(fs.lstatSync(blocked).isSymbolicLink()).toBe(kind === 'link');
    expect(result.exitCode).toBe(1);
    expect(existsSync(scratch)).toBe(false);
    const reports = [
      result.summary,
      ...['summary.json', 'manifest.json']
        .filter((name) => name !== file)
        .map((name) => readJsonRecord(join(evidence, name))),
    ];
    for (const report of reports) {
      expect(report.result).toBe('failed');
      expect(report.detail).toContain('could not publish');
      expect(JSON.stringify(report)).not.toContain(evidence);
      expect(JSON.stringify(report)).not.toContain('EISDIR');
    }
    const owner = file === 'owner.result.json' ? 'failed' : 'passed';
    expect(result.summary.scenarios[0]?.invariants[0]?.status).toBe(owner);
    expect(result.summary.scenarios[1]?.invariants).toEqual([passed('peer')]);
    expect(readJsonRecord(join(evidence, 'peer.result.json')).invariants).toEqual([passed('peer')]);
    if (file !== 'manifest.json')
      expect(readJsonRecord(join(evidence, 'manifest.json')).invariants).toEqual(
        result.summary.scenarios.flatMap((s) => s.invariants),
      );
  });

  it.each(['owner.result.json', 'summary.json', 'manifest.json'])(
    'corrects a visible pass after directory sync failed for %s',
    async (file) => {
      const evidence = temporaryDirectory();
      let failed = false;
      const sync = fs.fsyncSync;
      const spy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        if (
          !failed &&
          fs.fstatSync(fd).isDirectory() &&
          fs.realpathSync('/proc/self/fd/' + String(fd)) === fs.realpathSync(evidence) &&
          existsSync(join(evidence, file))
        ) {
          failed = true;
          throw new Error('private directory sync failure');
        }
        sync(fd);
      });
      syncBuiltinESMExports();
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, temporaryDirectory()),
          requiredEndStates: [],
          scenarios: ['owner', 'peer'].map((name) =>
            verificationScenario(name, [name], async () => [passed(name)]),
          ),
        });
        expect(failed).toBe(true);
        expect(result.exitCode).toBe(1);
        expect(result.summary.detail).toContain('could not publish');
        expect(readJsonRecord(join(evidence, 'summary.json'))).toEqual(result.summary);
        expect(readJsonRecord(join(evidence, 'manifest.json'))).toMatchObject({
          result: 'failed',
          invariants: result.summary.scenarios.flatMap((row) => row.invariants),
        });
        for (const row of result.summary.scenarios)
          expect(readJsonRecord(join(evidence, row.name + '.result.json'))).toEqual(row);
        expect(result.summary.scenarios[1]?.invariants).toEqual([passed('peer')]);
        expect(JSON.stringify(result.summary)).not.toContain('private directory sync failure');
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it.each(['registered', 'forbidden', 'parent', 'safe'])(
    'only emits a safe path in the direct marker for %s',
    async (kind) => {
      const secret =
        kind === 'forbidden' ? 'pcr_' + 'a'.repeat(32) : 'private-generated-evidence-location';
      const evidence = join(
        temporaryDirectory(),
        kind === 'safe' ? 'ordinary' : secret,
        kind === 'parent' ? 'ordinary' : '',
      );
      const marker = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      vi.stubEnv('STENDAR_VERIFY_SUPPRESS_MARKER', '0');
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, temporaryDirectory()),
          suppressMarker: false,
          scenarios: [
            verificationScenario('peer', ['peer'], async (context) => {
              if (kind !== 'forbidden') context.rememberSecret(secret);
              return [passed('peer')];
            }),
          ],
        });
        expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
        const output = marker.mock.calls.map((call) => String(call[0])).join('');
        expect(output).not.toContain(secret);
        if (kind === 'safe') expect(output).toContain('VERIFY_STENDAR_EVIDENCE=' + evidence + '\n');
        else expect(output).not.toContain('VERIFY_STENDAR_EVIDENCE=');
      } finally {
        marker.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it('inspects known shared and individual logs when directory enumeration fails', async () => {
    const evidence = temporaryDirectory();
    const scratch = mkdtempSync(join(tmpdir(), 'verify-stendar.'));
    dirs.push(scratch);
    const secret = 'generated-synthetic-test-marker';
    const list = fs.readdirSync;
    let denied = false;
    const spy = vi
      .spyOn(fs, 'readdirSync')
      .mockImplementation((...args: Parameters<typeof list>) => {
        if (args[0] === evidence) {
          denied = true;
          throw new Error('private listing failure');
        }
        return list(...args);
      });
    syncBuiltinESMExports();
    try {
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        releaseScratch: true,
        requiredEndStates: [],
        scenarios: [
          scenario('shared', ['shared'], async (context) => {
            context.rememberSecret(secret);
            fs.appendFileSync(join(evidence, 'daemon.stdout.log'), secret);
            return [passed('shared')];
          }),
          scenario('other', ['other'], async () => [passed('other')]),
          verificationScenario('owner', ['owner'], async (context) => {
            context.writeEvidence('trace.txt', secret);
            fs.appendFileSync(join(evidence, 'owner.daemon.stderr.log'), secret);
            return [passed('owner')];
          }),
          verificationScenario('peer', ['peer'], async () => [passed('peer')]),
        ],
      });
      expect(denied).toBe(true);
      expect(result.exitCode).toBe(1);
      for (const name of ['daemon.stdout.log', 'owner.daemon.stderr.log', 'trace.txt']) {
        const data = readFileSync(join(evidence, name), 'utf8');
        expect(data).not.toContain(secret);
        expect(data).toContain('[redacted]');
      }
      expect(result.summary.scenarios[3]?.invariants).toEqual([passed('peer')]);
      expect(readJsonRecord(join(evidence, 'peer.result.json')).invariants).toEqual([
        passed('peer'),
      ]);
      expect(result.summary.detail).toContain('could not inspect');
      expect(JSON.stringify(result.summary)).not.toContain('private listing failure');
      expect(existsSync(scratch)).toBe(false);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each(['owner.result.json', 'summary.json', 'manifest.json'])(
    'invalidates the visible pass when replacement fails again after %s',
    async (file) => {
      const evidence = temporaryDirectory();
      const sync = fs.fsyncSync;
      const rename = fs.renameSync;
      let unsynced = false;
      const syncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        if (
          !unsynced &&
          fs.fstatSync(fd).isDirectory() &&
          fs.realpathSync('/proc/self/fd/' + String(fd)) === fs.realpathSync(evidence) &&
          existsSync(join(evidence, file))
        ) {
          unsynced = true;
          throw new Error('private sync refusal');
        }
        sync(fd);
      });
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (
          unsynced &&
          (to === join(evidence, file) ||
            (file === 'summary.json' && to === join(evidence, 'manifest.json')))
        )
          throw new Error('private rename refusal');
        rename(from, to);
      });
      syncBuiltinESMExports();
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, temporaryDirectory()),
          requiredEndStates: [],
          scenarios: ['owner', 'peer'].map((name) =>
            verificationScenario(name, [name], async () => [passed(name)]),
          ),
        });
        expect(unsynced).toBe(true);
        expect(result.exitCode).toBe(1);
        expect(result.summary.detail).toContain('could not publish');
        expect(JSON.stringify(result.summary)).not.toContain('private');
        expect(readJsonRecord(join(evidence, 'peer.result.json')).invariants).toEqual([
          passed('peer'),
        ]);
        for (const name of ['summary.json', 'manifest.json'])
          if (existsSync(join(evidence, name)))
            expect(readJsonRecord(join(evidence, name)).result).toBe('failed');
        if (existsSync(join(evidence, 'owner.result.json')))
          expect(readJsonRecord(join(evidence, 'owner.result.json'))).toEqual(
            result.summary.scenarios[0],
          );
      } finally {
        syncSpy.mockRestore();
        renameSpy.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it.each(['trace.txt', 'owner.daemon.stdout.log', 'daemon.stdout.log', 'owner.daemon.stderr.log'])(
    'protects another file before opening %s for output',
    async (file) => {
      const evidence = temporaryDirectory();
      const scratch = mkdtempSync(join(tmpdir(), 'verify-stendar.'));
      dirs.push(scratch);
      const original = join(temporaryDirectory(), 'other');
      writeFileSync(original, 'original contents');
      const linked = join(evidence, file);
      fs.linkSync(original, linked);
      const shared = file === 'daemon.stdout.log';
      const dedicated = file === 'owner.daemon.stderr.log';
      const launches = join(evidence, 'launches');
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        releaseScratch: true,
        requiredEndStates: [],
        daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: launches },
        scenarios: [
          shared || dedicated
            ? {
                ...scenario('owner', ['owner'], async () => [passed('owner')]),
                daemon: { kind: shared ? 'production-entry' : 'production-entry-own-installation' },
              }
            : verificationScenario('owner', ['owner'], async (context) => {
                const marker = 'synthetic-evidence-test-material';
                context.rememberSecret(marker);
                context.writeEvidence('trace.txt', marker);
                return [passed('owner')];
              }),
          verificationScenario('peer', ['peer'], async () => [passed('peer')]),
        ],
      });
      for (const pid of result.refusedSignals) remember(pid);
      expect(readFileSync(original, 'utf8')).toBe('original contents');
      expect(fs.statSync(linked).nlink).toBe(2);
      expect(fs.statSync(linked).ino).toBe(fs.statSync(original).ino);
      expect(result.exitCode).toBe(1);
      expect(existsSync(scratch)).toBe(false);
      const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
      expect(detail).toContain(
        file === 'trace.txt' ? 'could not write evidence' : 'could not record the launcher log',
      );
      if (file === 'owner.daemon.stdout.log') {
        expect(readEnvironmentLog(launches)).toHaveLength(1);
        expect(detail).toBe(
          'Verification daemon launch failed. The verifier could not record the launcher log. The verifier could not inspect or redact all evidence',
        );
      }
      expectLaunchReports(evidence, 'owner', 'owner', detail, [original, evidence]);
      expect(readJsonRecord(join(evidence, 'owner.result.json'))).toEqual(
        result.summary.scenarios[0],
      );
      const peer = readJsonRecord(join(evidence, 'peer.result.json')).invariants;
      expect(peer).toEqual(result.summary.scenarios[1]?.invariants);
      if (shared || dedicated) {
        expect(result.summary.cleanup).toBe('refused-signal');
        expect(result.refusedSignals).toHaveLength(1);
      }
      if (shared) {
        expect(peer).toEqual([
          {
            id: 'peer',
            status: 'failed',
            detail:
              'installation blocked by incomplete daemon cleanup for PID ' +
              String(result.refusedSignals[0]),
          },
        ]);
      } else expect(peer).toEqual([passed('peer')]);
      expect(JSON.stringify(result.summary)).not.toContain(evidence);
    },
  );

  it.each([
    { listing: true, length: 23, rollback: true, fault: 'ordinary' },
    { listing: false, length: 23, rollback: true, fault: 'ordinary' },
    { listing: true, length: 7, rollback: false, fault: 'ordinary' },
    { listing: false, length: 7, rollback: false, fault: 'ordinary' },
    { listing: true, length: 7, rollback: false, fault: 'restored' },
    { listing: false, length: 7, rollback: false, fault: 'restored' },
    { listing: true, length: 7, rollback: false, fault: 'persistent' },
    { listing: true, length: 7, rollback: false, fault: 'replaced' },
    { listing: true, length: 7, rollback: true, fault: 'append' },
    { listing: true, length: 7, rollback: true, fault: 'append shared front' },
    { listing: true, length: 7, rollback: true, fault: 'append restored' },
    { listing: true, length: 7, rollback: true, fault: 'append changed' },
    { listing: true, length: 7, rollback: true, fault: 'append concurrent' },
    { listing: true, length: 7, rollback: true, fault: 'append concurrent deferred' },
    { listing: true, length: 7, rollback: true, fault: 'append tail replaced' },
    { listing: true, length: 7, rollback: false, fault: 'append refused' },
    { listing: true, length: 7, rollback: false, fault: 'external' },
    { listing: true, length: 7, rollback: false, fault: 'recreated' },
  ])(
    'removes an interrupted output after $length bytes with listing $listing and recovery $fault',
    async ({ listing, length, rollback, fault }) => {
      const evidence = temporaryDirectory();
      const scratch = mkdtempSync(join(tmpdir(), 'verify-stendar.'));
      dirs.push(scratch);
      const append = fault.startsWith('append');
      const shared = fault === 'append shared front';
      const concurrent = fault.startsWith('append concurrent');
      const lateAccess = [
        'append changed',
        'append restored',
        'append concurrent deferred',
      ].includes(fault);
      let pinned = false;
      let pendingFd = -1;
      let originalInode = 0;
      const otherRoot = temporaryDirectory();
      const entered = Promise.withResolvers<() => void>();
      const dispatched = Promise.withResolvers<void>();
      const target = join(
        evidence,
        shared ? 'owner.coinbase.log' : append ? 'owner.daemon.stdout.log' : 'partial.txt',
      );
      const prior = 'earlier log entry\n';
      if (append) writeFileSync(target, prior);
      const other = join(temporaryDirectory(), 'other');
      const replacement = 'mcr_' + 'c'.repeat(32);
      if (fault === 'replaced') writeFileSync(other, replacement);
      let inspecting = false;
      let metadataDenied = false;
      const stat = fs.lstatSync;
      const secret = 'generated-synthetic-test-material';
      const write = fs.writeSync;
      const list = fs.readdirSync;
      const truncate = fs.ftruncateSync;
      let written = 0;
      let interrupted = false;
      let refused = false;
      const atTarget = (fd: number) => fs.realpathSync('/proc/self/fd/' + String(fd)) === target;
      const writeSpy = vi
        .spyOn(fs, 'writeSync')
        .mockImplementation(
          (
            fd,
            bytes: string | NodeJS.ArrayBufferView,
            offset?: number | null,
            size?: number | BufferEncoding | null,
            position?: number | null,
          ) => {
            if (typeof bytes === 'string')
              return write(fd, bytes, offset, typeof size === 'string' ? size : undefined);
            if (!interrupted && atTarget(fd)) {
              if (!written) {
                pendingFd = fd;
                originalInode = fs.fstatSync(fd).ino;
                written = write(fd, bytes, offset, length, position);
                return written;
              }
              interrupted = true;
              if (concurrent) fs.appendFileSync(target, 'another entry');
              if (fault === 'append tail replaced') writeFileSync(target, prior + 'updated');
              throw new Error('private output failure');
            }
            return write(fd, bytes, offset, typeof size === 'number' ? size : undefined, position);
          },
        );
      const rename = fs.renameSync;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (fault === 'append refused' && to === target)
          throw new Error('private replacement refusal');
        rename(from, to);
      });
      let truncated = false;
      const truncateSpy = vi.spyOn(fs, 'ftruncateSync').mockImplementation((fd, size) => {
        if (interrupted && shared && atTarget(fd)) truncated = true;
        if (interrupted && !rollback && atTarget(fd)) {
          refused = true;
          throw new Error('private rollback failure');
        }
        truncate(fd, size);
      });
      const statSpy = vi
        .spyOn(fs, 'lstatSync')
        .mockImplementation((...args: Parameters<typeof stat>) => {
          if (
            interrupted &&
            args[0] === target &&
            (!append || lateAccess) &&
            fault !== 'ordinary' &&
            (!inspecting || fault === 'persistent')
          ) {
            metadataDenied = true;
            throw new Error('private metadata error');
          }
          return stat(...args);
        });
      const listSpy = vi
        .spyOn(fs, 'readdirSync')
        .mockImplementation((...args: Parameters<typeof list>) => {
          if (!inspecting && args[0] === evidence) {
            inspecting = true;
            if (fault === 'replaced') fs.renameSync(other, target);
            if (fault === 'recreated') {
              fs.unlinkSync(target);
              try {
                pinned = fs.fstatSync(pendingFd).ino === originalInode;
              } catch {
                pinned = false;
              }
              writeFileSync(target, replacement);
            }
            if (fault === 'append changed') fs.appendFileSync(target, 'another entry');
          }
          if (!listing && args[0] === evidence) throw new Error('private listing error');
          return list(...args);
        });
      syncBuiltinESMExports();
      try {
        const origin = runVerifier(
          {
            ...groupInput(packageRoot, evidence, scratch),
            releaseScratch: true,
            requiredEndStates: [],
            scenarios: [
              append
                ? {
                    ...scenario('owner', ['owner'], async () => [passed('owner')]),
                    daemon: shared
                      ? {
                          kind: 'production-entry-fake-coinbase',
                          coinbaseConfiguration: coinbaseConfiguration(),
                        }
                      : { kind: 'production-entry-own-installation' },
                  }
                : verificationScenario('owner', ['owner'], async (context) => {
                    context.rememberSecret(secret);
                    const send = () => context.writeEvidence('partial.txt', secret);
                    if (fault === 'external') {
                      entered.resolve(send);
                      await dispatched.promise;
                    } else send();
                    return [passed('owner')];
                  }),
              verificationScenario('peer', ['peer'], async () => [passed('peer')]),
            ],
          },
          shared
            ? {
                capability: () => ({
                  kind: 'available',
                  elevate: [join(scratch, 'no-such-elevation')],
                }),
                open: openFakeCoinbaseWorld,
                launch: () => {
                  throw new Error('unexpected launch');
                },
              }
            : undefined,
        );
        if (fault === 'external') {
          const send = await entered.promise;
          let failure: unknown = new Error('write unexpectedly succeeded');
          const second = await runVerifier({
            ...groupInput(packageRoot, otherRoot, temporaryDirectory()),
            requiredEndStates: [],
            scenarios: [
              verificationScenario('elsewhere', ['elsewhere'], async (context) => {
                context.writeEvidence('partial.txt', 'independent');
                try {
                  send();
                } catch (cause) {
                  failure = cause;
                }
                return [passed('elsewhere')];
              }),
            ],
          });
          dispatched.reject(failure);
          await origin;
          expect(second.exitCode).toBe(0);
          expect(readFileSync(join(otherRoot, 'partial.txt'), 'utf8').trim()).toBe('independent');
          expect(readJsonRecord(join(otherRoot, 'manifest.json')).secrets).toEqual({
            includedInEvidence: false,
          });
        }
        const result = await origin;
        for (const pid of result.refusedSignals) remember(pid);
        expect(written).toBe(length);
        expect(interrupted).toBe(true);
        const uncertain =
          shared ||
          concurrent ||
          [
            'persistent',
            'replaced',
            'recreated',
            'append changed',
            'append tail replaced',
            'append refused',
          ].includes(fault);
        if (fault === 'ordinary') expect(refused).toBe(!rollback);
        else if (append) {
          if (lateAccess) expect(metadataDenied).toBe(true);
          if (uncertain) {
            expect(existsSync(target)).toBe(true);
            expect(statSync(target).ino).toBe(originalInode);
            expect(() => fs.fstatSync(pendingFd)).toThrow();
          }
          if (shared) {
            expect(truncated).toBe(false);
            expect(readFileSync(target, 'utf8')).toBe(prior + '{"kind"');
            expect(result.summary.cleanup).toBe('released');
            expect(result.refusedSignals).toEqual([]);
          } else if (fault === 'append refused') {
            expect(refused).toBe(true);
            expect(readFileSync(target, 'utf8')).toBe(prior + 'fake se');
          } else if (fault === 'append tail replaced')
            expect(readFileSync(target, 'utf8')).toBe(prior + 'updated');
          else if (fault === 'append changed' || concurrent)
            expect(readFileSync(target, 'utf8')).toBe(prior + 'fake seanother entry');
          else expect(readFileSync(target, 'utf8')).toBe(prior);
        } else expect(metadataDenied).toBe(true);
        if (fault === 'recreated') {
          expect(pinned).toBe(true);
          expect(() => fs.fstatSync(pendingFd)).toThrow();
        }
        if (fault === 'replaced' || fault === 'recreated')
          expect(readFileSync(target, 'utf8')).toBe(replacement);
        else if (fault === 'persistent')
          expect(readFileSync(target, 'utf8')).toBe(secret.slice(0, length));
        else expect(readFileSync(target, 'utf8')).not.toContain(secret.slice(0, length));
        expect(result.exitCode).toBe(1);
        expect(result.summary.scenarios[0]?.invariants[0]?.detail).toContain(
          shared
            ? 'the fake Coinbase exchange could not be started'
            : append
              ? 'could not record the launcher log'
              : 'could not write evidence',
        );
        expect(readJsonRecord(join(evidence, 'owner.result.json'))).toEqual(
          result.summary.scenarios[0],
        );
        if (append && !shared) {
          expect(result.summary.cleanup).toBe('refused-signal');
          expect(result.refusedSignals).toHaveLength(1);
          if (!uncertain) {
            expect(JSON.stringify(result.summary)).not.toContain(
              'could not inspect or redact all evidence',
            );
            expect(() => fs.fstatSync(pendingFd)).toThrow();
          }
        }
        expect(readJsonRecord(join(evidence, 'manifest.json')).secrets).toEqual({
          includedInEvidence: listing && !uncertain && !append ? false : null,
        });
        expect(readJsonRecord(join(evidence, 'peer.result.json')).invariants).toEqual([
          passed('peer'),
        ]);
        if (uncertain) {
          expect(result.summary.scenarios[0]?.invariants[0]?.detail).toContain(
            'could not inspect or redact all evidence',
          );
          expect(result.summary.detail).toContain('could not inspect or redact all evidence');
        }
        expect(readJsonRecord(join(evidence, 'summary.json'))).toEqual(result.summary);
        expect(readJsonRecord(join(evidence, 'manifest.json')).invariants).toEqual(
          result.summary.scenarios.flatMap((row) => row.invariants),
        );
        expect(JSON.stringify(result.summary)).not.toContain('private');
        expect(existsSync(scratch)).toBe(false);
      } finally {
        for (const spy of [writeSpy, truncateSpy, listSpy, statSpy, renameSpy]) spy.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it.each([
    'rename',
    'close',
    'transient',
    'persistent',
    'unreadable fallback',
    'sync',
    'sync during redaction',
    'sync recovers',
  ])(
    'removes sensitive content when listing and replacing evidence both fail during %s',
    async (fault) => {
      const evidence = temporaryDirectory();
      const scratch = mkdtempSync(join(tmpdir(), 'verify-stendar.'));
      dirs.push(scratch);
      const names = ['trace.txt', 'owner.daemon.stderr.log'];
      const paths = names.map((name) => join(evidence, name));
      const rename = fs.renameSync;
      const list = fs.readdirSync;
      const persistent = fault === 'persistent' || fault === 'unreadable fallback';
      const directoryFault = fault.startsWith('sync');
      let publishing = false;
      let inspecting = false;
      const refused = new Set<string>();
      const listSpy = vi
        .spyOn(fs, 'readdirSync')
        .mockImplementation((...args: Parameters<typeof list>) => {
          if (args[0] !== evidence || directoryFault) return list(...args);
          inspecting = true;
          throw new Error('private listing failure');
        });
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(to).endsWith('.result.json')) publishing = true;
        if (inspecting && paths.includes(String(to))) {
          refused.add(String(to));
          throw new Error('private rename failure');
        }
        rename(from, to);
      });
      const close = fs.closeSync;
      const sync = fs.fsyncSync;
      const truncate = fs.ftruncateSync;
      let closed = false;
      let unsynced = false;
      const blocked = new Set<string>();
      const read = fs.readFileSync;
      const unreadable = new Set<string>();
      const readSpy = vi
        .spyOn(fs, 'readFileSync')
        .mockImplementation((...args: Parameters<typeof read>) => {
          if (fault === 'unreadable fallback' && blocked.has(String(args[0]))) {
            unreadable.add(String(args[0]));
            throw new Error('private final read failure');
          }
          return read(...args);
        });
      const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        const reject =
          fault === 'close' &&
          !closed &&
          fs.realpathSync('/proc/self/fd/' + String(fd)) === paths[0];
        close(fd);
        if (reject) {
          closed = true;
          throw new Error('private close failure');
        }
      });
      const truncateSpy = vi.spyOn(fs, 'ftruncateSync').mockImplementation((fd, length) => {
        if (inspecting && (persistent || fault === 'transient')) {
          const name = fs.realpathSync('/proc/self/fd/' + String(fd));
          if (paths.includes(name) && (persistent || !blocked.has(name))) {
            blocked.add(name);
            throw new Error('private overwrite failure');
          }
        }
        truncate(fd, length);
      });
      const syncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        if (
          directoryFault &&
          (fault !== 'sync during redaction' || !publishing) &&
          (fault !== 'sync recovers' || !unsynced) &&
          fs.fstatSync(fd).isDirectory() &&
          fs.realpathSync('/proc/self/fd/' + String(fd)) === evidence
        ) {
          unsynced = true;
          throw new Error('private directory sync failure');
        }
        sync(fd);
      });
      syncBuiltinESMExports();
      try {
        const secret = 'synthetic-evidence-test-material';
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, scratch),
          releaseScratch: true,
          requiredEndStates: [],
          scenarios: [
            verificationScenario('owner', ['owner'], async (context) => {
              context.rememberSecret(secret);
              fs.appendFileSync(join(evidence, 'owner.daemon.stderr.log'), secret);
              context.writeEvidence('trace.txt', secret);
              return [passed('owner')];
            }),
            verificationScenario('peer', ['peer'], async () => [passed('peer')]),
          ],
        });
        if (fault === 'close') expect(closed).toBe(true);
        if (fault === 'unreadable fallback') expect(unreadable).toEqual(new Set(paths));
        if (directoryFault) expect(unsynced).toBe(true);
        else expect(refused).toEqual(new Set(paths));
        if (fault === 'transient' || persistent) expect(blocked).toEqual(new Set(paths));
        expect(readJsonRecord(join(evidence, 'manifest.json')).secrets).toEqual({
          includedInEvidence: fault === 'sync recovers' ? false : null,
        });
        for (const path of paths) {
          if (persistent) {
            expect(existsSync(path)).toBe(false);
            continue;
          }
          expect(readFileSync(path, 'utf8')).not.toContain(secret);
          expect(readFileSync(path, 'utf8')).toContain('[redacted]');
        }
        expect(result.exitCode).toBe(1);
        expect(existsSync(scratch)).toBe(false);
        expect(result.summary.scenarios[0]?.invariants[0]?.detail).toContain('generated secret');
        const peer = readJsonRecord(join(evidence, 'peer.result.json')).invariants;
        expect(peer).toEqual(result.summary.scenarios[1]?.invariants);
        if (fault === 'sync') {
          expect(peer).toEqual([
            {
              id: 'peer',
              status: 'failed',
              detail:
                'The verifier could not publish all reports. The verifier could not confirm correction of all reports',
            },
          ]);
          expect(readJsonRecord(join(evidence, 'summary.json'))).toEqual(result.summary);
          expect(readJsonRecord(join(evidence, 'manifest.json')).detail).toEqual(
            result.summary.detail,
          );
        } else expect(peer).toEqual([passed('peer')]);
        expect(JSON.stringify(result.summary)).not.toContain('private');
      } finally {
        for (const spy of [closeSpy, truncateSpy, syncSpy, readSpy]) spy.mockRestore();
        listSpy.mockRestore();
        renameSpy.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it.each(
    ['owner.result.json', 'summary.json', 'manifest.json']
      .flatMap((file) =>
        ['rename', 'close', 'sync and truncate', 'stale', 'unreadable fallback', 'metadata'].map(
          (fault) => ({
            file,
            fault,
          }),
        ),
      )
      .concat(['summary.json', 'manifest.json'].map((file) => ({ file, fault: 'correction' }))),
  )('reconciles $file after report failure during $fault', async ({ file, fault }) => {
    const evidence = temporaryDirectory();
    const scratch = mkdtempSync(join(tmpdir(), 'verify-stendar.'));
    dirs.push(scratch);
    const target = join(evidence, file);
    const stale = fault === 'stale' || fault === 'unreadable fallback';
    let unreadable = false;
    if (stale || ['metadata', 'rename'].includes(fault))
      writeFileSync(
        target,
        JSON.stringify(
          file === 'owner.result.json'
            ? { name: 'owner', invariants: [passed('owner')] }
            : { result: 'passed', prior: true },
        ),
      );
    const close = fs.closeSync;
    const sync = fs.fsyncSync;
    const truncate = fs.ftruncateSync;
    const rename = fs.renameSync;
    const descriptor = (fd: number) => fs.realpathSync('/proc/self/fd/' + String(fd));
    let failed = false;
    let refused = false;
    const stat = fs.lstatSync;
    let inspected = false;
    const read = fs.readFileSync;
    const readSpy = vi
      .spyOn(fs, 'readFileSync')
      .mockImplementation((...args: Parameters<typeof read>) => {
        if (fault === 'unreadable fallback' && refused && args[0] === target) {
          unreadable = true;
          throw new Error('private final read error');
        }
        const bytes = read(...args);
        if (args[0] === target) inspected = true;
        return bytes;
      });
    const statSpy = vi
      .spyOn(fs, 'lstatSync')
      .mockImplementation((...args: Parameters<typeof stat>) => {
        if (!failed && inspected && fault === 'metadata' && args[0] === target) {
          failed = true;
          throw new Error('private metadata failure');
        }
        return stat(...args);
      });
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
      const reject = !failed && fault === 'close' && descriptor(fd) === target;
      close(fd);
      if (reject) {
        failed = true;
        throw new Error('private close error');
      }
    });
    const syncSpy = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      if (
        !failed &&
        (fault === 'sync and truncate' || fault === 'correction') &&
        existsSync(target) &&
        fs.fstatSync(fd).isDirectory() &&
        descriptor(fd) === evidence
      ) {
        failed = true;
        throw new Error('private sync error');
      }
      sync(fd);
    });
    const truncateSpy = vi.spyOn(fs, 'ftruncateSync').mockImplementation((fd, length) => {
      if (
        failed &&
        descriptor(fd) === target &&
        (fault === 'sync and truncate' || fault === 'correction' || stale)
      ) {
        refused = true;
        throw new Error('private truncate error');
      }
      truncate(fd, length);
    });
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (
        to === target &&
        (stale || (!failed && fault === 'rename') || (failed && fault === 'correction'))
      ) {
        failed = true;
        throw new Error('private rename error');
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        releaseScratch: true,
        requiredEndStates: [],
        scenarios: ['owner', 'peer'].map((name) =>
          verificationScenario(name, [name], async () => [passed(name)]),
        ),
      });
      expect(failed).toBe(true);
      if (fault === 'unreadable fallback') expect(unreadable).toBe(true);
      if (fault === 'correction' || fault === 'sync and truncate' || stale)
        expect(refused).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.summary.detail).toContain('could not publish');
      if (fault === 'correction' || stale)
        expect(result.summary.detail).toContain('could not confirm correction');
      expect(existsSync(scratch)).toBe(false);
      expect(JSON.stringify(result.summary)).not.toContain('private');
      expect(result.summary.scenarios[1]?.invariants).toEqual([passed('peer')]);
      if (stale) expect(existsSync(target)).toBe(false);
      for (const row of result.summary.scenarios) {
        const path = join(evidence, row.name + '.result.json');
        if (!stale || path !== target) expect(readJsonRecord(path)).toEqual(row);
      }
      for (const name of ['summary.json', 'manifest.json']) {
        if ((fault === 'correction' || stale) && name === file) {
          expect(existsSync(target)).toBe(false);
          continue;
        }
        expect(readJsonRecord(join(evidence, name))).toMatchObject({
          result: 'failed',
          detail: result.summary.detail,
        });
      }
    } finally {
      for (const spy of [closeSpy, syncSpy, truncateSpy, renameSpy, readSpy, statSpy])
        spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each(['registered', 'forbidden'])(
    'applies the evidence policy to a %s manifest run id',
    async (kind) => {
      const sensitive =
        kind === 'registered' ? 'verification-generated-sensitive-text' : 'mcr_' + 'c'.repeat(32);
      const evidence = join(temporaryDirectory(), sensitive);
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, temporaryDirectory()),
        scenarios: [
          verificationScenario('peer', ['peer'], async (context) => {
            if (kind === 'registered') context.rememberSecret(sensitive);
            return [passed('peer')];
          }),
        ],
      });
      const manifest = readJsonRecord(join(evidence, 'manifest.json'));
      expect(JSON.stringify(manifest)).not.toContain(sensitive);
      expect(manifest.runId).toBe('[redacted]');
      expect(result.exitCode).toBe(1);
      expect(manifest.result).toBe('failed');
      expect(manifest.invariants).toEqual([passed('peer')]);
    },
  );

  it('keeps the cleanup diagnostic when final ownership and cleanup logging both fail', async () => {
    const evidence = temporaryDirectory();
    const log = join(evidence, 'launches');
    mkdirSync(join(evidence, 'first.daemon.cleanup.log'));
    let first: number | undefined;
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, temporaryDirectory()),
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: log },
      requiredEndStates: [],
      readProcessStartTime: (pid) => {
        if (pid === first) throw new Error('private identity failure ' + evidence);
        return recordProcess(pid)?.startTime;
      },
      scenarios: [
        verificationScenario('first', ['first'], async ({ daemonPid }) => {
          first = daemonPid;
          remember(first);
          return [passed('first')];
        }),
        verificationScenario('peer', ['peer'], async () => [passed('peer')]),
        {
          ...scenario('next', ['next'], async () => [passed('next')]),
          daemon: { kind: 'production-entry-own-installation' },
        },
      ],
    });
    expect(first).toBeDefined();
    expect(result.exitCode).toBe(1);
    expect(readEnvironmentLog(log)).toHaveLength(2);
    expect(result.summary.scenarios[1]?.invariants).toEqual([passed('peer')]);
    expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain('installation blocked');
    for (const report of [
      result.summary,
      readJsonRecord(join(evidence, 'summary.json')),
      readJsonRecord(join(evidence, 'manifest.json')),
    ]) {
      expect(report).toMatchObject({
        cleanup: 'left-running',
        leftRunning: [first],
        cleanupDetail:
          'The verifier could not confirm daemon release. The verifier could not record the daemon cleanup log',
      });
      expect(JSON.stringify(report)).not.toContain('private identity failure');
      expect(JSON.stringify(report)).not.toContain(evidence);
    }
  });

  it('blocks the next mount when the final afterStop observation is denied', async () => {
    const evidence = temporaryDirectory();
    let pid: number | undefined;
    let gone = false;
    let denied = false;
    let checked = false;
    let opened = false;
    const observe = processes.processMayRun;
    const probe = vi.spyOn(processes, 'processMayRun').mockImplementation((target) => {
      if (target === pid && gone) {
        denied = true;
        throw new Error('private final observation');
      }
      const live = observe(target);
      if (target === pid && !live) gone = true;
      return live;
    });
    try {
      const result = await runVerifier(
        {
          ...groupInput(packageRoot, evidence, temporaryDirectory()),
          requiredEndStates: [],
          scenarios: [
            verificationScenario('peer', ['peer'], async () => [passed('peer')]),
            {
              ...verificationScenario('owner', ['custody'], async () => []),
              phases: {
                mutation: async (context) => {
                  pid = context.daemonPid;
                  remember(pid);
                  return [];
                },
                afterStop: async () => {
                  checked = true;
                  return [passed('custody')];
                },
              },
            },
            {
              ...scenario('mount', ['next'], async () => [passed('next')]),
              daemon: {
                kind: 'production-entry-fake-coinbase',
                coinbaseConfiguration: coinbaseConfiguration(),
              },
            },
          ],
        },
        {
          capability: () => ({ kind: 'available', elevate: [] }),
          open: async () => {
            opened = true;
            throw new Error('unexpected open');
          },
          launch: () => {
            throw new Error('unexpected launch');
          },
        },
      );
      expect(denied).toBe(true);
      expect(checked).toBe(false);
      expect(opened).toBe(false);
      expect(result.summary.leftRunning).toEqual([pid]);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain('private mount blocked');
      expectLaunchReports(
        evidence,
        'owner',
        'custody',
        'The verifier could not confirm daemon release',
        ['private final observation'],
      );
    } finally {
      probe.mockRestore();
    }
  });

  it.each(['setup', 'restart', 'phase'])(
    'preserves the launcher after a denied %s process observation',
    async (stage) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      let initial: number | undefined;
      let target: number | undefined;
      const { result, rejected } = await withFailedLivenessRead(
        () => target,
        () =>
          runVerifier({
            ...baseInput(packageRoot, evidence, scratch),
            readProcessStartTime: (pid) => {
              const start = recordProcess(pid)?.startTime;
              if (pid !== process.pid) {
                initial ??= pid;
                if (stage === 'setup' || (stage === 'restart' && pid !== initial)) target = pid;
              }
              return start;
            },
            scenarios: [
              {
                ...scenario('owner', ['ready'], async () => []),
                phases: {
                  beforeMutation: async (context) => {
                    if (stage === 'phase') target = context.daemonPid;
                    return [];
                  },
                  mutation: async (context) => {
                    if (stage === 'restart') await context.restartDaemon();
                    return [passed('ready')];
                  },
                },
              },
            ],
          }),
      );
      for (const pid of result.refusedSignals) remember(pid);
      expect(rejected).toBeDefined();
      expect(rejected).toBe(target);
      expect(result.exitCode).toBe(1);
      expect(result.summary.cleanup).toBe('released');
      expect(processRunning(Number(target))).toBe(false);
      const launcher = stage === 'restart' ? 'stendar daemon start' : 'stendar setup';
      expectLaunchReports(
        evidence,
        'owner',
        'ready',
        launcher + ' exited 0. The verifier could not observe the daemon process',
        [scratch, 'cannot observe launched process', '/proc/'],
      );
    },
  );

  it('blocks launches on a failed final reap observation after successful release', async () => {
    const evidence = temporaryDirectory();
    const log = join(evidence, 'launches');
    let reaping: number | undefined;
    let gone = false;
    const { result, rejected } = await withFailedLivenessRead(
      () => {
        if (reaping === undefined || existsSync('/proc/' + String(reaping) + '/stat'))
          return undefined;
        if (gone) return reaping;
        gone = true;
        return undefined;
      },
      () =>
        runVerifier({
          ...groupInput(packageRoot, evidence, temporaryDirectory()),
          daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: log },
          requiredEndStates: [],
          scenarios: [
            verificationScenario('first', ['first'], async (context) => {
              reaping = context.daemonPid;
              await context.restartDaemon();
              return [passed('first')];
            }),
            verificationScenario('peer', ['peer'], async () => [passed('peer')]),
            {
              ...scenario('next', ['next'], async () => [passed('next')]),
              daemon: { kind: 'production-entry-own-installation' },
            },
          ],
        }),
    );
    const launched = readEnvironmentLog(log);
    for (const { pid } of launched) remember(pid);
    expect(rejected).toBeDefined();
    expect(rejected).toBe(reaping);
    expect(result.exitCode).toBe(1);
    expect(result.summary.leftRunning).toEqual([reaping]);
    expect(readJsonRecord(join(evidence, 'manifest.json')).leftRunning).toEqual([reaping]);
    expectLaunchReports(
      evidence,
      'first',
      'first',
      'The verifier could not confirm daemon release',
      ['cannot observe launched process'],
    );
    expect(result.summary.scenarios[1]?.invariants).toEqual([passed('peer')]);
    expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain('installation blocked');
    expect(launched).toHaveLength(2);
    expect(launched.filter(({ pid }) => processRunning(pid))).toEqual([]);
  });

  it('isolates a failed venue configuration after shared production and before dedicated launches', async () => {
    const evidence = temporaryDirectory();
    const scratch = mkdtempSync(join(tmpdir(), 'verify-stendar.'));
    dirs.push(scratch);
    const order: string[] = [];
    const config = join(scratch, 'broken', 'venue.json');
    mkdirSync(config, { recursive: true });
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      requiredEndStates: [],
      releaseScratch: true,
      scenarios: [
        scenario('shared', ['shared'], async () => {
          order.push(existsSync(join(scratch, 'healthy', 'venue.json')) ? 'early' : 'shared');
          return [passed('shared')];
        }),
        verificationScenario('broken', ['broken'], async () => [passed('broken')]),
        verificationScenario('healthy', ['healthy'], async () => {
          order.push('healthy');
          return [passed('healthy')];
        }),
        {
          ...scenario('own', ['own'], async () => {
            order.push('own');
            return [passed('own')];
          }),
          daemon: { kind: 'production-entry-own-installation' },
        },
      ],
    });
    expect(order).toEqual(['shared', 'healthy', 'own']);
    expect(result.exitCode).toBe(1);
    expect(result.summary.cleanup).toBe('released');
    expectLaunchReports(
      evidence,
      'broken',
      'broken',
      'The verifier could not prepare the installation',
      [scratch, 'EISDIR'],
    );
    for (const name of order)
      expect(readJsonRecord(join(evidence, name + '.result.json')).invariants).toEqual([
        passed(name),
      ]);
    expect(existsSync(scratch)).toBe(false);
  });

  it.each([
    'declared.txt',
    'runtime.txt',
    'summary.json',
    'manifest.json',
    'owner.result.json',
    'other.daemon.stdout.log',
  ])('refuses an overlapping evidence claim on %s before writing', async (name) => {
    const evidence = temporaryDirectory();
    const written = Promise.withResolvers<void>();
    const attempted = Promise.withResolvers<void>();
    const timeout = setTimeout(() => {
      written.resolve();
      attempted.resolve();
    }, 5000);
    let seen: string | undefined;
    try {
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, temporaryDirectory()),
        requiredEndStates: [],
        scenarios: [
          {
            ...verificationScenario('owner', ['owner'], async (context) => {
              context.writeEvidence('runtime.txt', 'initial');
              context.writeEvidence('runtime.txt', 'original');
              written.resolve();
              await attempted.promise;
              const path = join(evidence, name);
              seen = existsSync(path) ? readFileSync(path, 'utf8') : undefined;
              context.writeEvidence('declared.txt', 'owner');
              return [passed('owner')];
            }),
            artifacts: ['declared.txt'],
          },
          verificationScenario('other', ['other'], async (context) => {
            await written.promise;
            try {
              context.writeEvidence(name, 'conflicting');
              return [passed('other')];
            } finally {
              attempted.resolve();
            }
          }),
        ],
      });
      expect(result.exitCode).toBe(1);
      expect(seen).toBe(
        name === 'runtime.txt' ? 'original\n' : name.endsWith('.log') ? '' : undefined,
      );
      expect(readFileSync(join(evidence, 'declared.txt'), 'utf8')).toBe('owner\n');
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('owner')]);
      expectLaunchReports(
        evidence,
        'other',
        'other',
        'The evidence destination is already reserved',
        [evidence, 'conflicting'],
      );
    } finally {
      clearTimeout(timeout);
    }
  });

  it.each(['reserved', 'missing release'])(
    'replaces a stale pass on early refusal for %s',
    async (fault) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const pid = join(evidence, 'launch');
      const owner = scenario('owner', ['owner'], async () => [passed('owner')]);
      const stale = join(evidence, 'owner.result.json');
      writeFileSync(stale, JSON.stringify({ name: 'owner', invariants: [passed('owner')] }));
      const result = await runVerifier({
        ...baseInput(packageRoot, evidence, scratch),
        ...(fault === 'missing release'
          ? { build: 'installed' as const, installedBin: temporaryDirectory() }
          : {}),
        daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pid },
        scenarios: [{ ...owner, artifacts: fault === 'reserved' ? ['owner.result.json'] : [] }],
      });
      expect(result.exitCode).toBe(1);
      expect(existsSync(pid)).toBe(false);
      const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
      expect(detail).toContain(
        fault === 'reserved' ? 'reserved evidence artifact' : 'STENDAR_VERIFY_INSTALLED_BIN',
      );
      expectLaunchReports(evidence, 'owner', 'owner', detail, [scratch]);
    },
  );

  it('rejects a declared artifact reserved for a runner report before launch', () => {
    const owner = scenario('owner', ['owner'], async () => [passed('owner')]);
    expect(scenarioDeclarationFailures([{ ...owner, artifacts: ['owner.result.json'] }])).toEqual([
      'reserved evidence artifact: owner.result.json',
    ]);
  });

  it('drains a live peer when a verification entry fails to spawn', () => {
    const evidence = temporaryDirectory();
    const entry = join(evidence, 'verification-entry');
    const log = join(evidence, 'launches');
    writeFileSync(
      entry,
      '#!/bin/sh\nexec ' +
        JSON.stringify(process.execPath) +
        ' ' +
        JSON.stringify(fakeDaemon) +
        ' "$0"\n',
      { mode: 0o700 },
    );
    const input = {
      ...groupInput(packageRoot, evidence, temporaryDirectory()),
      verificationDaemonEntry: entry,
      requiredEndStates: [],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: log },
      scenarios: ['restart', 'peer'].map((name) =>
        verificationScenario(name, [name], async () => []),
      ),
    };
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { chmodSync } from 'node:fs';
      import { runVerifier } from './dist/index.js';
      const input = JSON.parse(process.argv[1]);
      const active = Promise.withResolvers();
      const stopped = Promise.withResolvers();
      input.scenarios[0].phases.mutation = async (context) => {
        await active.promise;
        chmodSync(input.verificationDaemonEntry, 0o600);
        try { await context.restartDaemon(); } finally { stopped.resolve(); }
        return [];
      };
      input.scenarios[1].phases.mutation = async () => {
        active.resolve();
        await stopped.promise;
        return [{ id: 'peer', status: 'passed' }];
      };
      const result = await runVerifier(input);
      process.stdout.write('controlled exit ' + result.exitCode);
    `,
        JSON.stringify(input),
      ],
      { cwd: packageRoot, env: inheritedProcessEnvironment(), encoding: 'utf8', timeout: 20_000 },
    );
    const launched = readEnvironmentLog(log);
    for (const { pid } of launched) remember(pid);
    expect(launched).toHaveLength(2);
    expect(child.stderr).not.toContain('Unhandled');
    expect(child.stdout).toBe('controlled exit 1');
    expect(child.status).toBe(0);
    expectLaunchReports(
      evidence,
      'restart',
      'restart',
      'Verification daemon launch failed. The verifier could not spawn the daemon',
      [entry, 'EACCES'],
    );
    expect(readJsonRecord(join(evidence, 'peer.result.json')).invariants).toEqual([passed('peer')]);
    expect(launched.filter(({ pid }) => processRunning(pid))).toEqual([]);
  }, 25_000);

  it('overlaps independent gate daemons, preserves their evidence order and fails on either result', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const live = new Map<string, number>();
    const started = Promise.withResolvers<void>();
    let together = false;
    const observe = (name: string, pid: number) => {
      remember(pid);
      live.set(name, pid);
      if (live.size === 3) {
        together = [...live.values()].every((running) => processRunning(running));
        started.resolve();
      }
    };
    const timer = setTimeout(() => started.resolve(), 8_000);
    try {
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        requiredEndStates: ['alpha', 'one', 'two'].map((name) => ({
          name,
          builds: ['workspace'],
          platforms: ['linux'],
        })),
        scenarios: [
          verificationScenario('alpha', ['alpha-ready'], async (context) => {
            observe('alpha', context.daemonPid);
            await started.promise;
            return [passed('alpha-ready')];
          }),
          verificationScenario('one', ['one-ready'], async (context) => {
            observe('one', context.daemonPid);
            await started.promise;
            await context.restartDaemon();
            return [passed('one-ready')];
          }),
          verificationScenario('two', ['two-ready'], async (context) => {
            observe('two', context.daemonPid);
            await started.promise;
            return [{ id: 'two-ready', status: 'failed', detail: 'rejected' }];
          }),
        ],
      });
      expect(together).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.summary.cleanup).toBe('released');
      expect(result.summary.scenarios).toEqual([
        { name: 'alpha', invariants: [passed('alpha-ready')] },
        { name: 'one', invariants: [passed('one-ready')] },
        { name: 'two', invariants: [{ id: 'two-ready', status: 'failed', detail: 'rejected' }] },
      ]);
      const runtimes = result.summary.verificationRuntimes ?? [];
      expect(runtimes.map(({ scenario }) => scenario)).toEqual(['alpha', 'one', 'two']);
      expect(runtimes[1]?.daemonPid).not.toBe(live.get('one'));
      for (const pid of [...live.values(), ...runtimes.map(({ daemonPid }) => daemonPid)]) {
        expect(processRunning(pid)).toBe(false);
      }
    } finally {
      clearTimeout(timer);
    }
  });

  it.each([
    { context: 'local', limit: 4 },
    { context: 'ci', limit: 1 },
  ] as const)(
    'bounds the $context gate at $limit live installations',
    async ({ context, limit }) => {
      const evidence = temporaryDirectory();
      const log = join(evidence, 'launches');
      const started = Promise.withResolvers<void>();
      const counts: number[] = [];
      const timeout = setTimeout(() => started.resolve(), 5_000);
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, temporaryDirectory()),
          requiredEndStates: [],
          context,
          daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: log },
          scenarios: ['one', 'two', 'three', 'four', 'five', 'six'].map((name) =>
            verificationScenario(name, [name], async () => {
              counts.push(readEnvironmentLog(log).filter(({ pid }) => processRunning(pid)).length);
              if (counts.length === limit) started.resolve();
              await started.promise;
              return [passed(name)];
            }),
          ),
        });
        expect(result.exitCode).toBe(0);
        expect(counts).toHaveLength(6);
        expect(Math.max(...counts)).toBe(limit);
      } finally {
        clearTimeout(timeout);
        for (const { pid } of readEnvironmentLog(log)) remember(pid);
      }
    },
  );

  it.each(['refusal', 'read failure'])(
    'stops scheduling as soon as a restart release fails by %s while its group is active',
    async (fault) => {
      const evidence = temporaryDirectory();
      const log = join(evidence, 'launches');
      const active = new Map<string, number>();
      const ready = Promise.withResolvers<void>();
      const drain = Promise.withResolvers<void>();
      const timeout = setTimeout(() => {
        ready.resolve();
        drain.resolve();
      }, 5000);
      let refused: number | undefined;
      let drained = false;
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, temporaryDirectory()),
          requiredEndStates: [],
          daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: log },
          readProcessStartTime: (pid) => {
            if (pid !== refused) return recordProcess(pid)?.startTime;
            if (fault === 'read failure') throw new Error('cannot read identity ' + evidence);
            return 'changed';
          },
          scenarios: ['one', 'two', 'three', 'four', 'five'].map((name) =>
            verificationScenario(name, [name], async (context) => {
              active.set(name, context.daemonPid);
              if (active.size === 4) ready.resolve();
              await ready.promise;
              if (name === 'one') {
                refused = context.daemonPid;
                try {
                  await context.restartDaemon();
                } finally {
                  drain.resolve();
                  for (let step = 0; step < 150; step++) {
                    if (
                      [...active.values()].every((pid) => pid === refused || !processRunning(pid))
                    ) {
                      drained = true;
                      await wait(400);
                      break;
                    }
                    await wait(20);
                  }
                }
              } else await drain.promise;
              return [passed(name)];
            }),
          ),
        });
        const launched = readEnvironmentLog(log);
        expect(drained).toBe(true);
        expect(launched).toHaveLength(4);
        expect(result.exitCode).toBe(1);
        expect(result.summary.scenarios.map((row) => row.name)).toEqual([
          'one',
          'two',
          'three',
          'four',
          'five',
        ]);
        expect(result.summary.scenarios.map((row) => row.invariants[0]?.status)).toEqual([
          'failed',
          'passed',
          'passed',
          'passed',
          'failed',
        ]);
        expect(launched.filter(({ pid }) => processRunning(pid)).map(({ pid }) => pid)).toEqual([
          refused,
        ]);
        const summary = readJsonRecord(join(evidence, 'summary.json'));
        if (fault === 'read failure')
          expectLaunchReports(
            evidence,
            'one',
            'one',
            'The verifier could not confirm daemon release',
            ['cannot read identity', evidence],
          );
        expect(summary.cleanup).toBe(fault === 'refusal' ? 'refused-signal' : 'left-running');
        expect(fault === 'refusal' ? summary.refusedSignals : summary.leftRunning).toEqual([
          refused,
        ]);
        for (const row of result.summary.scenarios)
          expect(readJsonRecord(join(evidence, row.name + '.result.json'))).toEqual(row);
      } finally {
        clearTimeout(timeout);
        for (const { pid } of readEnvironmentLog(log)) remember(pid);
      }
    },
  );

  it('retains a detached verification child when its identity reader throws during acquisition', async () => {
    const evidence = temporaryDirectory();
    const log = join(evidence, 'launches');
    const signalLog = join(evidence, 'signals');
    let peer: number | undefined;
    let unproved: number | undefined;
    try {
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, temporaryDirectory()),
        daemonEnvironment: {
          STENDAR_VERIFY_DAEMON_ENV_LOG: log,
          STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
        },
        scenarios: [
          verificationScenario('peer', ['peer'], async (context) => {
            peer = context.daemonPid;
            return [passed('peer')];
          }),
          verificationScenario('broken', ['broken'], async () => [passed('broken')]),
          verificationScenario('queued', ['queued'], async () => [passed('queued')]),
        ],
        readProcessStartTime: (pid) => {
          if (peer !== undefined && pid !== peer && pid !== process.pid && unproved === undefined) {
            unproved = pid;
            throw new Error('identity unavailable after spawn');
          }
          return recordProcess(pid)?.startTime;
        },
      });
      expect(unproved).toBeDefined();
      remember(unproved);
      await expect.poll(() => readEnvironmentLog(log).map(({ pid }) => pid)).toContain(unproved);
      expect(readEnvironmentLog(log).map(({ pid }) => pid)).toEqual([peer, unproved]);
      expect(processRunning(unproved!)).toBe(true);
      expect(readFileSync(signalLog, 'utf8').trim()).toBe('SIGTERM ' + String(peer));
      expect(result.exitCode).toBe(1);
      expect(result.summary.scenarios.map((row) => row.invariants[0]?.status)).toEqual([
        'passed',
        'failed',
        'failed',
      ]);
      expect(readJsonRecord(join(evidence, 'summary.json'))).toMatchObject({
        cleanup: 'refused-signal',
        refusedSignals: [unproved],
      });
      expect(readJsonRecord(join(evidence, 'peer.result.json'))).toEqual({
        name: 'peer',
        invariants: [passed('peer')],
      });
    } finally {
      remember(unproved);
      for (const { pid } of readEnvironmentLog(log)) remember(pid);
    }
  });

  it('keeps a live installation in its slot after release fails and drains the other workers', async () => {
    const evidence = temporaryDirectory();
    const log = join(evidence, 'launches');
    const ready = Promise.withResolvers<void>();
    const counts: number[] = [];
    const timeout = setTimeout(() => ready.resolve(), 5_000);
    try {
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, temporaryDirectory()),
        requiredEndStates: [],
        shutdownTimeoutMs: 150,
        daemonEnvironment: {
          STENDAR_VERIFY_DAEMON_ENV_LOG: log,
          STENDAR_VERIFY_IGNORE_SIGTERM: '1',
        },
        scenarios: ['one', 'two', 'three', 'four', 'five', 'six'].map((name) =>
          verificationScenario(name, [name], async () => {
            counts.push(readEnvironmentLog(log).filter(({ pid }) => processRunning(pid)).length);
            if (counts.length === 4) ready.resolve();
            await ready.promise;
            return [passed(name)];
          }),
        ),
      });
      const live = readEnvironmentLog(log)
        .map(({ pid }) => pid)
        .filter((pid) => processRunning(pid));
      expect(Math.max(...counts)).toBe(4);
      expect(live).toHaveLength(4);
      expect(result.summary.cleanup).toBe('left-running');
      expect(result.summary.leftRunning?.toSorted()).toEqual(live.toSorted());
      expect(readJsonRecord(join(evidence, 'manifest.json')).secrets).toEqual({
        includedInEvidence: null,
      });
      expect(result.summary.scenarios.map(({ invariants }) => invariants[0]?.status)).toEqual([
        'passed',
        'passed',
        'passed',
        'passed',
        'failed',
        'failed',
      ]);
      expect(result.summary.scenarios[4]?.invariants[0]?.detail).toContain(
        'incomplete daemon cleanup',
      );
    } finally {
      clearTimeout(timeout);
      for (const { pid } of readEnvironmentLog(log)) remember(pid);
    }
  });

  it.each(['stdout', 'stderr', 'refused'])(
    'retains the identified verification daemon through %s log closure failure',
    async (mode) => {
      const scratch = temporaryDirectory();
      const evidence = temporaryDirectory();
      const pidFile = join(scratch, 'launched');
      const signals = join(evidence, 'signals');
      const refused = mode === 'refused';
      const stream = refused ? 'stdout' : mode;
      const path = join(evidence, 'first.daemon.' + stream + '.log');
      let closed = false;
      const close = fs.closeSync;
      const spy = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        const fail = !closed && realpathSync('/proc/self/fd/' + String(fd)) === path;
        close(fd);
        if (fail) {
          closed = true;
          throw new Error('private close failure ' + path);
        }
      });
      syncBuiltinESMExports();
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, scratch),
          requiredEndStates: [],
          daemonEnvironment: {
            STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
            STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals,
            ...(refused ? { STENDAR_VERIFY_HEALTH_NONCE: 'wrong' } : {}),
          },
          scenarios: [
            verificationScenario('first', ['first'], async () => [passed('first')]),
            ...(refused
              ? [
                  {
                    ...scenario('next', ['next'], async () => [passed('next')]),
                    daemon: { kind: 'production-entry-own-installation' as const },
                  },
                ]
              : []),
          ],
        });
        const pid = await waitForPid(pidFile);
        remember(pid);
        expect(closed).toBe(true);
        expect(result.exitCode).toBe(1);
        const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
        expect(detail).toContain('could not close the daemon log');
        expectLaunchReports(evidence, 'first', 'first', detail, [
          scratch,
          evidence,
          'private close failure',
        ]);
        expect(processRunning(pid)).toBe(refused);
        expect(result.refusedSignals).toEqual(refused ? [pid] : []);
        if (refused) {
          expect(detail).toContain('could not confirm daemon cleanup');
          expect(existsSync(signals)).toBe(false);
          expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain(
            'installation blocked',
          );
        } else expect(readFileSync(signals, 'utf8').trim()).toBe('SIGTERM ' + String(pid));
      } finally {
        spy.mockRestore();
        syncBuiltinESMExports();
        if (existsSync(pidFile)) remember(readPid(pidFile));
      }
    },
  );

  it.each(['exchange', 'stdout', 'stderr', 'close stdout', 'close stderr', 'close refused'])(
    'reports an unavailable private mount %s log during startup',
    async (mode) => {
      const scratch = temporaryDirectory();
      const evidence = temporaryDirectory();
      const exchange = mode === 'exchange';
      const closing = mode.startsWith('close ');
      const refused = mode === 'close refused';
      const pidFile = join(scratch, 'first', 'coinbase', 'daemon.pid');
      const signals = join(evidence, 'signals');
      const path = join(
        evidence,
        exchange ? 'first.coinbase.log' : 'first.daemon.' + mode + '.log',
      );
      if (!closing) mkdirSync(path);
      writeFileSync(join(evidence, 'mount'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      const result = await runVerifier(
        {
          ...groupInput(packageRoot, evidence, scratch),
          daemonEnvironment: {
            STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals,
            ...(refused ? { STENDAR_VERIFY_HEALTH_NONCE: 'wrong' } : {}),
          },
          requiredEndStates: [],
          scenarios: [
            {
              ...scenario('first', ['first'], async () => [passed('first')]),
              daemon: {
                kind: 'production-entry-fake-coinbase',
                coinbaseConfiguration: coinbaseConfiguration(),
              },
            },
          ],
        },
        {
          capability: () => ({ kind: 'available', elevate: [] }),
          open: async (input) =>
            exchange
              ? openFakeCoinbaseWorld({ ...input, port: 0 })
              : {
                  port: 443,
                  loopbackAddress: '127.0.0.1',
                  loopbackHosts: ['127.0.0.1'],
                  caCertificatePath: join(input.directory, 'ca'),
                  hostsFile: join(input.directory, 'hosts'),
                  stateDirectory: input.directory,
                  close: async () => {},
                },
          launch: ({ planPath }) => ({
            command: process.execPath,
            args: [
              '--input-type=module',
              '-e',
              `
          import fs from 'node:fs';
          import {syncBuiltinESMExports} from 'node:module';
          process.env.PATH=process.argv[2];
          if(process.argv[3]){
            const plan=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));
            const target=process.argv[3]==='close stderr'?plan.stderrLog:plan.stdoutLog;
            const close=fs.closeSync;
            fs.closeSync=(fd)=>{
              const fail=fs.realpathSync('/proc/self/fd/'+fd)===target;
              close(fd);
              if(fail)throw new Error('private close failure '+target);
            };
            syncBuiltinESMExports();
          }
          process.argv.splice(1,0,'launcher');
          await import('./dist/fake-coinbase/namespace-daemon-program.js');
        `,
              planPath,
              evidence,
              closing ? mode : '',
            ],
          }),
        },
      );
      expect(result.exitCode).toBe(1);
      const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
      if (closing) {
        const pid = await waitForPid(pidFile);
        remember(pid);
        expect(detail).toContain('could not close the daemon log');
        expectLaunchReports(evidence, 'first', 'first', detail, [
          scratch,
          evidence,
          'private close failure',
        ]);
        expect(processRunning(pid)).toBe(refused);
        expect(result.refusedSignals).toEqual(refused ? [pid] : []);
        if (refused) {
          expect(detail).toContain('could not confirm daemon cleanup');
          expect(existsSync(signals)).toBe(false);
        } else expect(readFileSync(signals, 'utf8').trim()).toBe('SIGTERM ' + String(pid));
        return;
      }
      expect(detail).toContain(
        exchange
          ? 'could not open the exchange log'
          : 'namespace launcher exited 76: could not open the daemon log',
      );
      expectLaunchReports(evidence, 'first', 'first', detail, [
        scratch,
        evidence,
        'EISDIR',
        'ENOTDIR',
      ]);
      expect(result.summary.cleanup).toBe(exchange ? 'not-acquired' : 'unresolved-launch');
    },
  );

  it.each(
    ['missing', 'invalid'].flatMap((launcher) =>
      ['close', 'append', 'both'].map((fault) => ({ launcher, fault })),
    ),
  )(
    'preserves the $launcher exchange launcher and $fault log failures',
    async ({ launcher, fault }) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const target = join(evidence, 'front.coinbase.log');
      const open = fs.openSync;
      const close = fs.closeSync;
      let first: number | undefined;
      let opened = false;
      let closed = false;
      let refused = false;
      const opening = vi
        .spyOn(fs, 'openSync')
        .mockImplementation((...args: Parameters<typeof open>) => {
          if (args[0] !== target) return open(...args);
          if (opened && fault !== 'close' && !refused) {
            refused = true;
            throw new Error('private append failure ' + target);
          }
          const fd = open(...args);
          if (!opened) first = fd;
          opened = true;
          return fd;
        });
      const closing = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        close(fd);
        if (fd !== first) return;
        first = undefined;
        closed = true;
        if (fault !== 'append') throw new Error('private close failure ' + target);
      });
      syncBuiltinESMExports();
      try {
        const result = await runVerifier(
          {
            ...groupInput(packageRoot, evidence, scratch),
            requiredEndStates: [],
            scenarios: [
              {
                ...scenario('front', ['front'], async () => [passed('front')]),
                daemon: {
                  kind: 'production-entry-fake-coinbase',
                  coinbaseConfiguration: coinbaseConfiguration(),
                },
              },
            ],
          },
          {
            capability: () => ({
              kind: 'available',
              elevate: [launcher === 'missing' ? join(scratch, 'private-unavailable') : ''],
            }),
            open: openFakeCoinbaseWorld,
            launch: () => {
              throw new Error('unexpected daemon launch');
            },
          },
        );
        const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
        expect(result.exitCode).toBe(1);
        expect(result.summary.cleanup).toBe('not-acquired');
        expect(result.refusedSignals).toEqual([]);
        expect(result.summary.leftRunning ?? []).toEqual([]);
        expect(closed).toBe(true);
        expect(detail).toContain('exchange could not be started');
        if (fault !== 'append') expect(detail).toContain('could not close the exchange log');
        if (fault !== 'close') {
          expect(refused).toBe(true);
          expect(detail).toContain('could not write the exchange log');
          expect(readFileSync(target, 'utf8')).toBe('');
        } else expect(readFileSync(target, 'utf8')).toContain('front-failed');
        expectLaunchReports(evidence, 'front', 'front', detail, [
          scratch,
          evidence,
          'private-unavailable',
          'private append',
          'private close',
          'ENOENT',
        ]);
      } finally {
        opening.mockRestore();
        closing.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it.each([
    'stubborn',
    'cooperative',
    'unannounced wrapper',
    'certificate pipe',
    'close stubborn',
    'close cooperative',
    'malformed cooperative',
    'malformed stubborn',
    'malformed fields cooperative',
  ])('allows another mount only after a failed opening was cleaned up, %s', async (mode) => {
    const wrapper = mode === 'unannounced wrapper';
    const certificate = mode === 'certificate pipe';
    const closing = mode.startsWith('close ');
    const malformed = mode.startsWith('malformed ');
    const stubborn = mode.endsWith('stubborn');
    const unresolved = stubborn || wrapper;
    const evidence = temporaryDirectory();
    const pidFile = join(evidence, 'front.pid');
    const launcher = join(evidence, 'wrapper.sh');
    writeFileSync(launcher, '"$@" </dev/null &\nread line\nexit 0\n');
    const programPath = join(evidence, 'front.mjs');
    writeFileSync(
      programPath,
      [
        "import { writeFileSync } from 'node:fs';",
        stubborn ? "process.on('SIGTERM', () => undefined);" : '',
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        mode.includes('fields')
          ? `console.log(JSON.stringify({kind:"listening",port:0,pid:process.pid}))`
          : malformed
            ? 'console.log("private malformed announcement")'
            : '',
        'setTimeout(() => undefined, 15000);',
      ].join('\n'),
    );
    let attempts = 0;
    const result = await runVerifier(
      {
        ...groupInput(packageRoot, evidence, temporaryDirectory()),
        requiredEndStates: [],
        scenarios: [
          verificationScenario('peer', ['peer'], async () => [passed('peer')]),
          ...['first', 'second'].map(
            (name): ScenarioModule => ({
              ...scenario(name, [name], async () => [passed(name)]),
              daemon: {
                kind: 'production-entry-fake-coinbase',
                coinbaseConfiguration: coinbaseConfiguration(),
              },
            }),
          ),
        ],
      },
      {
        capability: () => ({ kind: 'available', elevate: wrapper ? ['/bin/sh', launcher] : [] }),
        open: async (input) => {
          attempts++;
          if (attempts > 1) throw new Error('private exchange error');
          if (certificate) {
            const helper = temporaryDirectory();
            writeFileSync(
              join(helper, 'openssl'),
              '#!/bin/sh\nsleep 8 & echo $! > ' +
                JSON.stringify(pidFile) +
                '\necho private-helper >&2; exit 7\n',
              { mode: 0o700 },
            );
            vi.stubEnv('PATH', helper + ':' + (process.env.PATH ?? ''));
            try {
              return await openFakeCoinbaseWorld({ ...input, port: 0, programPath });
            } finally {
              vi.unstubAllEnvs();
            }
          }
          if (malformed)
            return openFakeCoinbaseWorld({
              ...input,
              port: 0,
              programPath,
              signal: AbortSignal.any([input.signal, AbortSignal.timeout(3000)]),
              stopDeadlineMilliseconds: 200,
            });
          if (closing) {
            const close = fs.closeSync;
            const spy = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
              const fail = realpathSync('/proc/self/fd/' + String(fd)) === input.logPath;
              close(fd);
              if (fail) throw new Error('private exchange log failure ' + input.logPath);
            });
            syncBuiltinESMExports();
            try {
              return await openFakeCoinbaseWorld({
                ...input,
                port: 0,
                programPath,
                stopDeadlineMilliseconds: 1000,
              });
            } finally {
              spy.mockRestore();
              syncBuiltinESMExports();
            }
          }
          const controller = new AbortController();
          const opening = openFakeCoinbaseWorld({
            ...input,
            signal: controller.signal,
            port: 0,
            programPath,
            stopDeadlineMilliseconds: 200,
          });
          const abort = waitForPid(pidFile).then((pid) => {
            remember(pid);
            controller.abort();
          });
          const [world] = await Promise.all([opening, abort]);
          return world;
        },
        launch: () => {
          throw new Error('unexpected launch');
        },
      },
    );
    const pid = readPid(pidFile);
    if (closing || malformed) {
      remember(pid);
      const detail = result.summary.scenarios[1]?.invariants[0]?.detail ?? '';
      expect(result.summary.leftRunning ?? []).toEqual(stubborn ? [pid] : []);
      expect(detail).toContain(
        malformed ? 'invalid listening announcement' : 'could not close the exchange log',
      );
      if (stubborn) expect(detail).toContain('did not end after a termination signal');
      expectLaunchReports(evidence, 'first', 'first', detail, [
        'private exchange log failure',
        'private malformed announcement',
        evidence,
      ]);
    }
    if (certificate) {
      remember(pid);
      const detail = result.summary.scenarios[1]?.invariants[0]?.detail ?? '';
      expect(detail).toContain('certificate preparation failed with exit code 7');
      expectLaunchReports(evidence, 'first', 'first', detail, ['private-helper', pidFile]);
    }
    expect(processRunning(pid)).toBe(unresolved || certificate);
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
    expect(attempts).toBe(unresolved ? 1 : 2);
    expect(result.summary.cleanup).toBe(unresolved ? 'unresolved-launch' : 'released');
    if (stubborn) expect(result.summary.leftRunning).toContain(pid);
    if (wrapper) {
      expect(result.summary.leftRunning).toEqual([]);
      const detail = result.summary.scenarios[1]?.invariants[0]?.detail ?? '';
      expect(detail).toContain('stopped before the fake Coinbase exchange listened');
      expect(detail).toContain('could not confirm exchange process exit');
      expectLaunchReports(evidence, 'first', 'first', detail, [launcher]);
    }
    expect(readJsonRecord(join(evidence, 'manifest.json')).secrets).toEqual({
      includedInEvidence: unresolved ? null : false,
    });
    expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain(
      unresolved ? 'incomplete daemon cleanup' : 'the fake Coinbase exchange did not open',
    );
    for (const file of ['summary.json', 'manifest.json', 'second.result.json'])
      expect(readFileSync(join(evidence, file), 'utf8')).not.toContain('private exchange error');
  });

  it('blocks verification launches when the production daemon cannot be released', async () => {
    const evidence = temporaryDirectory();
    const entry = join(evidence, 'wrong-nonce.mjs');
    writeFileSync(
      entry,
      `process.env.STENDAR_VERIFY_HEALTH_NONCE = 'wrong'; await import(${JSON.stringify(fakeDaemon)});`,
    );
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, temporaryDirectory()),
      requiredEndStates: [],
      startupTimeoutMs: neverMatchedStartupTimeoutMs,
      daemonEntry: entry,
      daemonEnvironment: { STENDAR_VERIFY_FAKE_DAEMON_ENTRY: entry },
      scenarios: [
        scenario('production', ['unready'], async () => [passed('unready')]),
        verificationScenario('peer', ['ready'], async () => [passed('ready')]),
      ],
    });
    for (const pid of result.refusedSignals) remember(pid);
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios[0]?.invariants[0]?.status).toBe('failed');
    expectLaunchReports(
      evidence,
      'production',
      'unready',
      'stendar setup exited 0. startup nonce did not match the captured daemon',
      [entry],
    );
    expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain(
      'incomplete daemon cleanup',
    );
    expect(result.summary.verificationRuntimes).toEqual([]);
    expect(result.summary.cleanup).toBe('refused-signal');
    expect(readJsonRecord(join(evidence, 'manifest.json')).secrets).toEqual({
      includedInEvidence: null,
    });
  });

  it('waits for replacement startup on cancellation and releases both groups before removing scratch', async () => {
    const evidence = temporaryDirectory();
    const scratch = mkdtempSync(join(tmpdir(), 'verify-stendar.'));
    dirs.push(scratch);
    const listen = join(evidence, 'listen');
    const launches = join(evidence, 'launches');
    const controller = new AbortController();
    const peerReady = Promise.withResolvers<void>();
    const finishPeer = Promise.withResolvers<void>();
    writeFileSync(listen, '1');
    const running = runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      requiredEndStates: [],
      releaseScratch: true,
      signal: controller.signal,
      scenarios: [
        verificationScenario('peer', ['peer-ready'], async () => {
          peerReady.resolve();
          await finishPeer.promise;
          return [passed('peer-ready')];
        }),
        verificationScenario('restart', ['replacement-ready'], async (context) => {
          await peerReady.promise;
          rmSync(listen);
          await context.restartDaemon();
          return [passed('replacement-ready')];
        }),
      ],
      daemonEnvironment: {
        STENDAR_VERIFY_LISTEN_FILE: listen,
        STENDAR_VERIFY_DAEMON_ENV_LOG: launches,
      },
    });
    try {
      await expect.poll(() => readEnvironmentLog(launches).length, { timeout: 5_000 }).toBe(3);
      const live = readEnvironmentLog(launches).filter(({ pid }) => processRunning(pid));
      expect(live).toHaveLength(2);
    } finally {
      controller.abort();
      finishPeer.resolve();
      writeFileSync(listen, '1');
      await running;
      for (const { pid } of readEnvironmentLog(launches)) remember(pid);
    }
    const result = await running;
    const launched = readEnvironmentLog(launches);
    expect(launched.filter(({ pid }) => processRunning(pid))).toEqual([]);
    expect(result.exitCode).toBe(1);
    expect(result.summary.cleanup).toBe('released');
    expect(result.refusedSignals).toEqual([]);
    expect(existsSync(scratch)).toBe(false);
  });

  it.each(
    [
      ...[
        'present',
        'absent',
        'unreadable',
        'missing stat',
        'unproved start',
        'unreadable start',
        'unreadable entry',
      ].map((observation) => ({
        observation,
        status: 73,
        reason: 'daemon did not start',
      })),
      { observation: 'absent', status: 64, reason: 'missing launch plan' },
      { observation: 'absent', status: 71, reason: 'hosts file mount failed' },
      {
        observation: 'blocked socket cleanup',
        status: 71,
        reason: 'hosts file mount failed',
        log: 'blocked',
      },
      ...['absent', 'present', 'unreadable'].map((observation) => ({
        observation,
        status: 71,
        reason: 'hosts file mount failed',
        log: 'blocked',
      })),
      { observation: 'absent', status: 0, reason: 'no daemon pid' },
      ...[0, 71].flatMap((status) =>
        ['writable', 'blocked'].map((log) => ({
          observation: 'truncated',
          status,
          reason: status === 0 ? 'invalid daemon pid' : 'hosts file mount failed',
          log,
        })),
      ),
      ...['padded', 'decimal', 'leading zero', 'extra newline'].map((observation) => ({
        observation,
        status: 0,
        reason: 'invalid daemon pid',
      })),
      { observation: 'invalid', status: 0, reason: 'invalid daemon pid' },
      { observation: 'directory', status: 0, reason: 'could not read the daemon pid' },
      { observation: 'absent', status: 0, reason: 'no daemon pid', log: 'blocked' },
      {
        observation: 'present',
        status: 0,
        reason: 'could not record the launcher log',
        log: 'blocked',
      },
      { observation: 'absent', status: 72, reason: 'host resolution failed' },
      { observation: 'receipt and overflow', status: 75, reason: 'daemon pid publication failed' },
      { observation: 'absent and overflow', status: 0, reason: 'no daemon pid' },
      { observation: 'numeric diagnostic', status: 75, reason: 'daemon pid publication failed' },
      ...['held stderr', 'conflict held stderr', 'held stdout'].flatMap((observation) =>
        ['full', 'short'].map((receipt) => ({
          observation,
          status: 75,
          receipt,
          reason: 'daemon pid publication failed',
        })),
      ),
      ...['not-replaced', 'replaced-unsynced'].flatMap((observation) =>
        ['complete', 'failed', 'partial'].map((receipt) => ({
          observation,
          receipt,
          status: 75,
          reason: 'daemon pid publication failed',
        })),
      ),
      { observation: 'absent', status: 74, reason: 'clock disagreement' },
      { observation: 'absent', status: 99, reason: 'namespace launcher exited' },
      { observation: 'absent', status: 'missing', reason: 'namespace launcher could not run' },
      {
        observation: 'absent',
        status: null,
        reason: 'namespace launcher ended without an exit code',
      },
    ].map((row) => ({ log: 'writable', receipt: 'none', ...row })),
  )(
    'blocks a second mount after partial namespace launch with PID record $observation, status $status, $receipt receipt and $log log',
    async (failure) => {
      const { observation, status, reason } = failure;
      const publication = observation === 'not-replaced' || observation === 'replaced-unsynced';
      const heldPipe = observation.includes('held ');
      const conflict = observation === 'conflict held stderr';
      const publishedPid = observation === 'replaced-unsynced' || failure.receipt === 'complete';
      const recorded =
        publishedPid ||
        [
          'present',
          'unreadable',
          'missing stat',
          'unproved start',
          'unreadable start',
          'unreadable entry',
        ].includes(observation);
      const evidence = temporaryDirectory();
      if (failure.log === 'blocked') mkdirSync(join(evidence, 'first.daemon.launcher.log'));
      const scratch = temporaryDirectory();
      const opened: string[] = [];
      const launched = join(evidence, 'launched');
      const recordedPid = () => positivePidIn(join(scratch, 'first', 'coinbase', 'daemon.pid'));
      if (publication)
        writeFileSync(join(evidence, 'mount'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      const verify = () =>
        runVerifier(
          {
            ...groupInput(packageRoot, evidence, scratch),
            readProcessStartTime: (pid) => {
              if (observation === 'unproved start' && pid === recordedPid()) return undefined;
              if (observation === 'unreadable start' && pid === recordedPid())
                throw new Error('private time failure');
              return processes.recordProcess(pid)?.startTime;
            },
            requiredEndStates: [],
            scenarios: [
              verificationScenario('peer', ['completed'], async () => [passed('completed')]),
              ...['first', 'second'].map(
                (name): ScenarioModule => ({
                  ...scenario(name, [name], async () => [passed(name)]),
                  daemon: {
                    kind: 'production-entry-fake-coinbase',
                    coinbaseConfiguration: coinbaseConfiguration(),
                  },
                }),
              ),
            ],
          },
          {
            capability: () => ({ kind: 'available', elevate: [] }),
            open: async ({ directory }) => {
              opened.push(directory);
              return {
                port: 443,
                loopbackAddress: '127.0.0.1',
                loopbackHosts: ['exchange.invalid'],
                caCertificatePath: join(directory, 'ca'),
                hostsFile: join(directory, 'hosts'),
                stateDirectory: directory,
                close: async () => {},
              };
            },
            launch: ({ planPath }) =>
              publication
                ? {
                    command: process.execPath,
                    args: [
                      '--input-type=module',
                      '-e',
                      `
                import fs from 'node:fs';
                import { syncBuiltinESMExports } from 'node:module';
                const [path, helpers, observation, launched, receipt] = process.argv.slice(1);
                process.env.PATH=helpers;
                const plan=JSON.parse(fs.readFileSync(path,'utf8'));
                plan.loopbackHosts=['127.0.0.1'];
                plan.command=process.execPath;
                plan.args=['-e', "require('node:fs').writeFileSync(process.argv[1],String(process.pid));setTimeout(()=>{},30000)",launched+'-child'];
                fs.writeFileSync(path,JSON.stringify(plan));
                if(observation==='not-replaced') fs.mkdirSync(plan.pidFile);
                else {
                  const sync=fs.fsyncSync;
                  fs.fsyncSync=fd=>{
                    if(fs.fstatSync(fd).isDirectory()) throw new Error('private sync failure');
                    sync(fd);
                  };
                  syncBuiltinESMExports();
                }
                if (receipt !== 'complete') {
                  const write=fs.writeSync;
                  fs.writeSync=(fd, text, ...args)=>{
                    if(fd!==1) return write(fd,text,...args);
                    fs.writeFileSync(launched+'.receipt',receipt);
                    if(receipt==='failed') throw new Error('private receipt failure');
                    return write(fd,text.slice(0,-1));
                  };
                  syncBuiltinESMExports();
                }
                process.argv.splice(1,0,'launcher');
                await import('./dist/fake-coinbase/namespace-daemon-program.js');
              `,
                      planPath,
                      evidence,
                      observation,
                      launched,
                      failure.receipt,
                    ],
                  }
                : {
                    command:
                      status === 'missing'
                        ? join(evidence, 'private-launcher-argument')
                        : process.execPath,
                    args: [
                      '--input-type=module',
                      '-e',
                      `
          import { spawn } from 'node:child_process';
          import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
          const plan = JSON.parse(readFileSync(process.argv[1], 'utf8'));
          const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
          child.unref();
          writeFileSync(process.argv[2] + '-' + process.pid, String(child.pid));
          if (process.argv[3] === 'true') writeFileSync(plan.pidFile, String(child.pid) + '\\n');
          const incomplete = {
            truncated: String(process.pid),
            padded: ' ' + process.pid + '\\n',
            decimal: process.pid + '.0\\n',
            'leading zero': '0' + process.pid + '\\n',
            'extra newline': process.pid + '\\n\\n',
          }[process.argv[6]];
          if (incomplete !== undefined) writeFileSync(plan.pidFile, incomplete);
          if (process.argv[6] === 'invalid') writeFileSync(plan.pidFile, 'private bad pid');
          if (process.argv[6] === 'directory') mkdirSync(plan.pidFile);
          if (process.argv[6] === 'numeric diagnostic') process.stdout.write(String(child.pid)+'\\n');
          if(process.argv[6].includes('held ')){
            const held=spawn('sleep',['12'],{detached:true,stdio:process.argv[6]==='held stdout'?['ignore','inherit','ignore']:['ignore','ignore','inherit']});
            held.unref();
            writeFileSync(process.argv[2]+'.holder',String(held.pid));
            if(process.argv[6]==='conflict held stderr') writeFileSync(plan.pidFile,String(held.pid)+'\\n');
            process.stdout.write('stendar-namespace-pid='+child.pid+(process.argv[7]==='full'?'\\n':''));
          }
          if (process.argv[6] === 'receipt and overflow' || process.argv[6] === 'absent and overflow') {
            const timer=setTimeout(()=>process.exit(1),5000);
            process.once('SIGTERM',()=>clearTimeout(timer));
            if(process.argv[6] === 'receipt and overflow') process.stdout.write('stendar-namespace-pid='+child.pid+'\\n');
            process.stderr.write('x'.repeat(1048577));
          }
          if (process.argv[6] === 'blocked socket cleanup') {
            unlinkSync(plan.admission.socketPath);
            mkdirSync(plan.admission.socketPath);
          }
          process.stderr.write('private launcher output ' + plan.hostsFile + ' ' + process.argv[5]);
          if (process.argv[4] === 'null') process.kill(process.pid, 'SIGTERM');
          else process.exitCode = Number(process.argv[4]);
        `,
                      planPath,
                      launched,
                      String(recorded),
                      String(status),
                      'private-launcher-argument',
                      observation,
                      failure.receipt,
                    ],
                  },
          },
        );
      const { result, rejected } = ['unreadable', 'missing stat', 'unreadable entry'].includes(
        observation,
      )
        ? await withFailedLivenessRead(
            recordedPid,
            verify,
            observation === 'missing stat' ? 'missing' : 'denied',
            observation === 'unreadable entry' ? 'cmdline' : 'stat',
          )
        : { result: await verify(), rejected: undefined };
      if (publication) {
        const child = await waitForPid(launched + '-child');
        remember(child);
        if (failure.receipt !== 'complete')
          expect(readFileSync(launched + '.receipt', 'utf8')).toBe(failure.receipt);
        const record = join(scratch, 'first', 'coinbase', 'daemon.pid');
        if (observation === 'not-replaced') expect(statSync(record).isDirectory()).toBe(true);
        else expect(readFileSync(record, 'utf8')).toBe(String(child) + '\n');
      }
      const pids = readdirSync(evidence)
        .filter((name) => name.startsWith('launched-'))
        .map((name) => readPid(join(evidence, name)));
      pids.forEach(remember);
      expect(pids).toHaveLength(status === 'missing' ? 0 : 1);
      expect(opened).toEqual([join(scratch, 'first', 'coinbase')]);
      const pid = pids[0]!;
      expect(result.exitCode).toBe(1);
      if (['unreadable', 'missing stat', 'unreadable entry'].includes(observation))
        expect(rejected).toBe(pid);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('completed')]);
      expect(result.summary.cleanup).toBe(
        publishedPid ||
          observation === 'receipt and overflow' ||
          observation === 'present' ||
          observation === 'unproved start' ||
          observation === 'missing stat'
          ? 'refused-signal'
          : 'unresolved-launch',
      );
      const held = heldPipe ? readPid(launched + '.holder') : undefined;
      remember(held);
      if (held !== undefined) expect(processRunning(held)).toBe(true);
      const accounted =
        recorded ||
        observation === 'receipt and overflow' ||
        (observation.endsWith('held stderr') && failure.receipt === 'full');
      const refused = [...(conflict ? [held] : []), ...(accounted ? [pid] : [])];
      expect(result.refusedSignals).toEqual(refused);
      if (status !== 'missing') expect(processRunning(pid)).toBe(true);
      const summary = readJsonRecord(join(evidence, 'summary.json'));
      const manifest = readJsonRecord(join(evidence, 'manifest.json'));
      const first = readJsonRecord(join(evidence, 'first.result.json'));
      for (const report of [summary, manifest, first]) {
        const text = JSON.stringify(report);
        expect(text).not.toContain('private time failure');
        expect(text).not.toContain('private sync failure');
        expect(text).not.toContain('private receipt failure');
        expect(text).not.toContain('private launcher output');
        expect(text).not.toContain('private-launcher-argument');
        expect(text).not.toContain('private bad pid');
        expect(text).not.toContain('cannot observe launched process');
        expect(text).not.toContain('EISDIR');
        expect(text).not.toContain('ENOENT');
        expect(text).not.toContain('first.daemon.launcher.log');
        expect(text).not.toContain(join(scratch, 'first', 'coinbase', 'daemon.pid'));
        expect(text).not.toContain(join(scratch, 'first', 'coinbase', 'hosts'));
      }
      for (const report of [summary, manifest]) {
        expect(report.refusedSignals).toEqual(refused);
        expect(report.cleanup).toBe(result.summary.cleanup);
      }
      const failed = result.summary.scenarios[1]?.invariants[0];
      expect(failed).toMatchObject({ id: 'first', status: 'failed' });
      expect(failed?.detail).toContain(reason);
      if (publication)
        expect(readFileSync(join(evidence, 'first.daemon.launcher.log'), 'utf8')).not.toContain(
          'private receipt failure',
        );
      if (observation === 'receipt and overflow' || observation === 'absent and overflow') {
        expect(failed?.detail).toContain('product command output exceeded the byte limit');
        expect(failed?.detail).not.toContain('xxxx');
      }
      if (heldPipe) {
        expect(failed?.detail).toContain('command cleanup could not be confirmed');
        if (conflict && failure.receipt === 'full')
          expect(failed?.detail).toContain('invalid daemon pid');
        expect(result.summary.leftRunning).toEqual([]);
      }
      if (observation === 'truncated') expect(failed?.detail).toContain('invalid daemon pid');
      if (failure.log === 'blocked')
        expect(failed?.detail).toContain('could not record the launcher log');
      else expect(failed?.detail).not.toContain('could not record the launcher log');
      if (observation === 'blocked socket cleanup')
        expect(failed?.detail).toContain('could not remove the admission socket');
      if (typeof status === 'number') expect(failed?.detail).toContain(`exited ${String(status)}`);
      if (observation.startsWith('unreadable'))
        expect(failed?.detail).toContain('could not confirm daemon cleanup');
      if (observation === 'unreadable')
        expect(failed?.detail).toContain('could not observe the daemon process');
      if (observation === 'unreadable start')
        expect(failed?.detail).toContain('could not read the daemon start time');
      if (observation === 'unproved start')
        expect(failed?.detail).toContain('Daemon start time was not proved');
      if (observation === 'unreadable entry')
        expect(failed?.detail).toContain('could not read the daemon command line');
      if (['present', 'missing stat', 'receipt and overflow'].includes(observation) || publishedPid)
        expect(failed?.detail).toContain('does not run the expected entry');
      expect(summary.scenarios).toContainEqual({ name: 'first', invariants: [failed] });
      expect(summary.scenarios).toContainEqual({ name: 'peer', invariants: [passed('completed')] });
      expect(manifest.invariants).toContainEqual(failed);
      expect(manifest.invariants).toContainEqual(passed('completed'));
      expect(first.invariants).toEqual([failed]);
      expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain(
        'incomplete daemon cleanup',
      );
      expect(existsSync(join(scratch, 'second'))).toBe(false);
    },
  );

  it.each(['missing artifact', 'cancellation'])(
    'retains completed evidence and acquired runtimes on %s',
    async (failure) => {
      const evidence = temporaryDirectory();
      const controller = new AbortController();
      const declined = { id: 'refused', status: 'failed' as const, detail: 'peer refused' };
      const peers: number[] = [];
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, temporaryDirectory()),
        signal: controller.signal,
        scenarios: [
          verificationScenario('one', ['ready'], async ({ daemonPid }) => {
            peers.push(daemonPid);
            return [passed('ready')];
          }),
          verificationScenario('two', ['refused'], async ({ daemonPid }) => {
            peers.push(daemonPid);
            return [declined];
          }),
          {
            ...verificationScenario('three', ['finished'], async ({ daemonPid }) => {
              peers.push(daemonPid);
              if (failure === 'cancellation') controller.abort();
              return [passed('finished')];
            }),
            artifacts: ['required.json'],
          },
        ],
      });
      expect(result.exitCode).toBe(1);
      expect(result.summary.scenarios.slice(0, 2)).toEqual([
        { name: 'one', invariants: [passed('ready')] },
        { name: 'two', invariants: [declined] },
      ]);
      expect(result.summary.scenarios[2]?.invariants[0]?.status).toBe('failed');
      if (failure === 'missing artifact')
        expect(result.summary.scenarios[2]?.invariants[0]?.detail).toBe(
          'missing evidence artifact required.json',
        );
      expect(peers).toHaveLength(3);
      expect(result.summary.verificationRuntimes?.map(({ daemonPid }) => daemonPid)).toEqual(peers);
      expect(readJsonRecord(join(evidence, 'manifest.json'))).toMatchObject({
        result: 'failed',
        invariants: result.summary.scenarios.flatMap(({ invariants }) => invariants),
        verificationRuntimes: result.summary.verificationRuntimes,
      });
      for (const entry of result.summary.scenarios)
        expect(readJsonRecord(join(evidence, entry.name + '.result.json'))).toEqual(entry);
    },
  );

  it.each(['refused-signal', 'left-running'])(
    'blocks private mounts when cleanup failed with %s',
    async (cleanup) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const control = join(evidence, 'control');
      const pidFile = join(evidence, 'daemon.pid');
      const result = await runVerifier({
        ...groupInput(packageRoot, evidence, scratch),
        requiredEndStates: [],
        shutdownTimeoutMs: 150,
        daemonEnvironment: {
          STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
          STENDAR_VERIFY_DAEMON_CONTROL: control,
          STENDAR_VERIFY_IGNORE_SIGTERM: cleanup === 'left-running' ? '1' : '0',
        },
        scenarios: [
          verificationScenario('one', ['one-ready'], async () => {
            if (cleanup === 'refused-signal') writeFileSync(control, 'mismatch');
            return [passed('one-ready')];
          }),
          {
            ...scenario('private', ['private-ready'], async () => [passed('private-ready')]),
            daemon: {
              kind: 'production-entry-fake-coinbase',
              coinbaseConfiguration: coinbaseConfiguration(),
            },
          },
        ],
      });
      const pid = readPid(pidFile);
      remember(pid);
      expect(result.exitCode).toBe(1);
      expect(result.summary.cleanup).toBe(cleanup);
      expect(processRunning(pid)).toBe(true);
      expect(result.summary.scenarios[1]?.invariants[0]).toMatchObject({
        status: 'failed',
        detail: matching.stringContaining(String(pid)),
      });
      expect(existsSync(join(scratch, 'private'))).toBe(false);
    },
  );

  it('confirms release after an inconclusive first process observation during shutdown', async () => {
    const evidence = temporaryDirectory();
    const signals = join(evidence, 'signals');
    let target: number | undefined;
    const { result, rejected } = await withFailedLivenessRead(
      () => target,
      () =>
        runVerifier({
          ...groupInput(packageRoot, evidence, temporaryDirectory()),
          daemonEnvironment: { STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals },
          scenarios: [
            scenario('shutdown', ['ready'], async ({ daemonPid }) => {
              remember(daemonPid);
              target = daemonPid;
              return [passed('ready')];
            }),
          ],
        }),
      'malformed',
    );
    expect(rejected).toBeDefined();
    expect(rejected).toBe(target);
    expect(result.summary.cleanup).toBe('released');
    expect(processRunning(Number(target))).toBe(false);
    expect(readFileSync(signals, 'utf8').trim()).toBe('SIGTERM ' + String(target));
  });

  it.each([
    { fault: 'stale record', error: 'stendar daemon start exited 4' },
    { fault: 'command overflow', error: 'product command output exceeded the byte limit' },
    { fault: 'log append', error: 'stendar daemon start exited 0', blockedLog: true },
    { fault: 'exit and log append', error: 'stendar daemon start exited 4', blockedLog: true },
    { fault: 'startup timeout', error: 'daemon start timed out' },
    { fault: 'late success', error: 'Stendar daemon start timed out', blockedLog: true },
    { fault: 'failed but live', error: 'stendar daemon start exited 4', observation: 'missing' },
    {
      fault: 'error after start',
      error: 'stendar daemon start exited 4',
      observation: 'malformed',
    },
  ] as const)(
    'accounts for a detached replacement after a production restart fails by $fault',
    async (failure) => {
      const { fault, error } = failure;
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const launches = join(evidence, 'launches');
      const signals = join(evidence, 'signals');
      const state = join(scratch, 'state');
      let before: ReturnType<typeof readDaemonRunRecord> | undefined;
      let afterStop = false;
      try {
        const input: RunVerifierInput = {
          ...groupInput(packageRoot, evidence, scratch),
          ...(fault === 'startup timeout' || fault === 'late success'
            ? { startupTimeoutMs: 1_500, signal: AbortSignal.timeout(5_000) }
            : {}),
          requiredEndStates: [],
          daemonEnvironment: {
            STENDAR_VERIFY_DAEMON_ENV_LOG: launches,
            STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals,
            STENDAR_VERIFY_FAKE_RESTART_FAILURE:
              fault === 'exit and log append' ? 'error after start' : fault,
          },
          scenarios: [
            {
              ...scenario('restart', ['stopped'], async () => []),
              phases: {
                mutation: async (context) => {
                  before = readDaemonRunRecord(state);
                  if ('blockedLog' in failure) {
                    const log = join(evidence, 'daemon.stdout.log');
                    fs.renameSync(log, join(evidence, 'setup.log'));
                    mkdirSync(log);
                  }
                  await context.restartDaemon();
                  return [];
                },
                afterStop: async () => {
                  afterStop = true;
                  return [passed('stopped')];
                },
              },
            },
            ...['one', 'two', 'three', 'queued'].map((name) =>
              verificationScenario(name, [name], async () => [passed(name)]),
            ),
          ],
        };
        const verify = () => runVerifier(input);
        const replacementPid = () => {
          if (before?.kind !== 'present' || !('pid' in before.record)) return undefined;
          const now = readDaemonRunRecord(state);
          if (now.kind !== 'present' || !('pid' in now.record)) return undefined;
          return now.record.pid === before.record.pid ? undefined : now.record.pid;
        };
        const { result, rejected } =
          'observation' in failure
            ? await withFailedLivenessRead(replacementPid, verify, failure.observation)
            : { result: await verify(), rejected: undefined };
        const production = () => readEnvironmentLog(launches).filter((row) => !row.config);
        await expect.poll(() => production().length, { timeout: 5_000 }).toBe(2);
        const [initial, replacement] = production().map((row) => row.pid);
        expect(before).toMatchObject({ kind: 'present', record: { pid: initial } });
        if ('observation' in failure) expect(rejected).toBe(replacement);
        const stale = fault === 'stale record';
        if (stale) {
          expect(readDaemonRunRecord(state)).toEqual(before);
          const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
          expect(detail).toContain('no new readable record');
          expectLaunchReports(evidence, 'restart', 'stopped', detail, [scratch, evidence]);
        } else
          expect(readDaemonRunRecord(state)).toMatchObject({
            kind: 'present',
            record: { pid: replacement },
          });
        const launched = readEnvironmentLog(launches);
        expect(launched.filter((row) => processRunning(row.pid)).map((row) => row.pid)).toEqual([
          replacement,
        ]);
        expect(readFileSync(signals, 'utf8').trim().split('\n').sort()).toEqual(
          launched
            .filter((row) => row.pid !== replacement)
            .map((row) => 'SIGTERM ' + String(row.pid))
            .sort(),
        );
        expect(result.exitCode).toBe(1);
        expect(result.summary.scenarios[0]?.invariants[0]?.detail).toContain(error);
        const manifest = readJsonRecord(join(evidence, 'manifest.json'));
        if (fault === 'command overflow') {
          expectLaunchReports(
            evidence,
            'restart',
            'stopped',
            'stendar daemon start exited 0. product command output exceeded the byte limit',
            ['xxxx', 'could not run'],
          );
        }
        if ('blockedLog' in failure) {
          const invariant = result.summary.scenarios[0]?.invariants[0];
          if (fault === 'late success')
            expect(invariant?.detail).toContain('stendar daemon start exited 0');
          expect(invariant?.detail).toContain('could not record the launcher log');
          expect(invariant?.detail).not.toContain('EISDIR');
          expect(invariant?.detail).not.toContain(evidence);
          expect(manifest.invariants).toContainEqual(invariant);
          expect(readJsonRecord(join(evidence, 'restart.result.json')).invariants).toEqual([
            invariant,
          ]);
        }
        expect({
          afterStop,
          launches: launched.length,
          cleanup: manifest.cleanup,
          refused: manifest.refusedSignals,
        }).toEqual({
          afterStop: false,
          launches: 2,
          cleanup: stale || fault === 'failed but live' ? 'unresolved-launch' : 'refused-signal',
          refused: stale ? [] : [replacement],
        });
        expect(result.summary.scenarios.map((row) => row.invariants[0]?.status)).toEqual([
          'failed',
          'failed',
          'failed',
          'failed',
          'failed',
        ]);
        expect(result.summary.scenarios[4]?.invariants[0]?.detail).toContain(
          'incomplete daemon cleanup',
        );
        for (const row of result.summary.scenarios.slice(1)) {
          expect(row.invariants[0]?.detail).toContain('incomplete daemon cleanup');
          expect(readJsonRecord(join(evidence, row.name + '.result.json'))).toEqual(row);
        }
      } finally {
        for (const row of readEnvironmentLog(launches)) remember(row.pid);
      }
    },
  );

  it.each(['late success', 'wrong nonce'])(
    'rejects shared work on an unready restart after %s',
    async (fault) => {
      const late = fault === 'late success';
      const detail =
        'stendar daemon start exited 0. ' +
        (late
          ? 'Stendar daemon start timed out'
          : 'replacement daemon did not reach nonce-bound liveness');
      const entered: string[] = [];
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const launches = join(evidence, 'launches');
      const signals = join(evidence, 'signals');
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, scratch),
          startupTimeoutMs: 1_500,
          signal: AbortSignal.timeout(5_000),
          requiredEndStates: [],
          daemonEnvironment: {
            STENDAR_VERIFY_DAEMON_ENV_LOG: launches,
            STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals,
            STENDAR_VERIFY_FAKE_RESTART_FAILURE: fault,
          },
          scenarios: [
            scenario('restart', ['ready'], async (context) => {
              await context.restartDaemon();
              return [passed('ready')];
            }),
            verificationScenario('peer', ['peer-ready'], async () => [passed('peer-ready')]),
            scenario('shared', ['shared'], async () => {
              entered.push('shared');
              return [passed('shared')];
            }),
          ],
        });
        const launched = readEnvironmentLog(launches);
        const production = launched.filter((row) => !row.config);
        expect(production).toHaveLength(2);
        expect(entered).toEqual([]);
        expectLaunchReports(
          evidence,
          'shared',
          'shared',
          'the daemon is unavailable after a failed restart',
          [scratch],
        );
        expectLaunchReports(evidence, 'restart', 'ready', detail, [
          'closing successfully after SIGTERM',
        ]);
        if (late)
          expect(readFileSync(join(evidence, 'daemon.stdout.log'), 'utf8')).toContain(
            'closing successfully after SIGTERM',
          );
        expect(readDaemonRunRecord(join(scratch, 'state'))).toMatchObject({
          kind: 'present',
          record: { pid: production[1]?.pid, end: { kind: 'started' } },
        });
        expect(result.summary.scenarios[0]?.invariants).toEqual([
          {
            id: 'ready',
            status: 'failed',
            detail,
          },
        ]);
        expect(result.exitCode).toBe(1);
        if (!late) {
          expect(result.summary.refusedSignals).toEqual([production[1]?.pid]);
          expect(result.summary.cleanup).toBe('refused-signal');
          expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain(
            'incomplete daemon cleanup',
          );
          expect(launched).toHaveLength(2);
          return;
        }
        expect(result.summary.scenarios[1]?.invariants).toEqual([passed('peer-ready')]);
        expect(readJsonRecord(join(evidence, 'peer.result.json'))).toEqual({
          name: 'peer',
          invariants: [passed('peer-ready')],
        });
        expect(readJsonRecord(join(evidence, 'manifest.json'))).toMatchObject({
          cleanup: 'released',
          refusedSignals: [],
        });
        expect(launched.filter((row) => processRunning(row.pid))).toEqual([]);
        expect(readFileSync(signals, 'utf8').trim().split('\n').sort()).toEqual(
          launched.map((row) => 'SIGTERM ' + String(row.pid)).sort(),
        );
      } finally {
        for (const row of readEnvironmentLog(launches)) remember(row.pid);
      }
    },
  );

  it.each(['failed and exited', 'failed but live'])(
    'distinguishes a failed restart with a fresh PID that %s before scheduling the next group',
    async (fault) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const launches = join(evidence, 'launches');
      const signals = join(evidence, 'signals');
      const exited = fault === 'failed and exited';
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, scratch),
          daemonEnvironment: {
            STENDAR_VERIFY_DAEMON_ENV_LOG: launches,
            STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals,
            STENDAR_VERIFY_FAKE_RESTART_FAILURE: fault,
          },
          scenarios: [
            scenario('restart', ['ready'], async (context) => {
              await context.restartDaemon();
              return [passed('ready')];
            }),
            verificationScenario('next', ['next-ready'], async () => [passed('next-ready')]),
          ],
        });
        const production = () => readEnvironmentLog(launches).filter((row) => !row.config);
        await expect.poll(() => production().length, { timeout: 5_000 }).toBe(2);
        const [original, replacement] = production().map((row) => row.pid);
        expect(readDaemonRunRecord(join(scratch, 'state'))).toMatchObject({
          kind: 'present',
          record: { pid: replacement, end: { kind: 'failed_to_start' } },
        });
        expect(production().map((row) => processRunning(row.pid))).toEqual([false, !exited]);
        const sent = readFileSync(signals, 'utf8').trim().split('\n');
        expect(sent).toContain('SIGTERM ' + String(original));
        expect(sent).not.toContain('SIGTERM ' + String(replacement));
        expect(result.exitCode).toBe(1);
        expect(result.summary.scenarios[0]?.invariants).toEqual([
          { id: 'ready', status: 'failed', detail: 'stendar daemon start exited 4' },
        ]);
        expect(readJsonRecord(join(evidence, 'manifest.json'))).toMatchObject({
          cleanup: exited ? 'released' : 'unresolved-launch',
          refusedSignals: exited ? [] : [replacement],
        });
        expect(readEnvironmentLog(launches)).toHaveLength(exited ? 3 : 2);
        if (exited) expect(result.summary.scenarios[1]?.invariants).toEqual([passed('next-ready')]);
        else
          expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain(
            'incomplete daemon cleanup',
          );
      } finally {
        for (const row of readEnvironmentLog(launches)) remember(row.pid);
      }
    },
  );

  it.each([
    { fault: 'denied', reason: 'The verifier could not read the daemon start time' },
    { fault: 'missing', reason: 'Daemon start time was not proved' },
    { fault: 'mismatch', reason: 'The daemon start time did not match its record' },
    { fault: 'denied entry', reason: 'The verifier could not read the daemon command line' },
    { fault: 'wrong entry', reason: 'The daemon does not run the expected entry' },
  ])(
    'keeps CLI setup exit zero and refuses the PID on $fault identity',
    async ({ fault, reason }) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const launches = join(evidence, 'launches');
      const signals = join(evidence, 'signals');
      const other = join(evidence, 'other.mjs');
      writeFileSync(other, `await import(${JSON.stringify(fakeDaemon)});`);
      let observed: number | undefined;
      try {
        const verify = () =>
          runVerifier({
            ...groupInput(packageRoot, evidence, scratch),
            requiredEndStates: [],
            daemonEnvironment: {
              STENDAR_VERIFY_DAEMON_ENV_LOG: launches,
              STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals,
              STENDAR_VERIFY_FAKE_DAEMON_ENTRY: fault === 'wrong entry' ? other : fakeDaemon,
            },
            readProcessStartTime: (pid) => {
              if (pid === process.pid) return recordProcess(pid)?.startTime;
              observed = pid;
              if (fault === 'denied') throw new Error('private identity lookup ' + scratch);
              if (fault === 'missing') return undefined;
              if (fault === 'mismatch') return 'other start';
              return recordProcess(pid)?.startTime;
            },
            scenarios: [
              scenario('setup', ['started'], async () => [passed('started')]),
              verificationScenario('queued', ['next'], async () => [passed('next')]),
            ],
          });
        const result =
          fault === 'denied entry'
            ? (await withFailedLivenessRead(() => observed, verify, 'denied', 'cmdline')).result
            : await verify();
        expect(observed).toBeDefined();
        await expect
          .poll(() => readEnvironmentLog(launches).map(({ pid }) => pid))
          .toEqual([observed]);
        expect(processRunning(Number(observed))).toBe(true);
        expect(existsSync(signals)).toBe(false);
        expect(result.exitCode).toBe(1);
        expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain(
          'incomplete daemon cleanup',
        );
        expectLaunchReports(evidence, 'setup', 'started', 'stendar setup exited 0. ' + reason, [
          'private identity lookup',
          'cannot observe launched process',
          scratch,
          other,
        ]);
        for (const file of ['summary.json', 'manifest.json']) {
          expect(readJsonRecord(join(evidence, file))).toMatchObject({
            cleanup: 'refused-signal',
            refusedSignals: [observed],
          });
        }
      } finally {
        remember(observed);
        for (const row of readEnvironmentLog(launches)) remember(row.pid);
      }
    },
  );

  it.each(['setup', 'restart'])(
    'retains a rejected %s with both an unreadable record and a blocked launcher log',
    async (mode) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const launches = join(evidence, 'launches');
      const signals = join(evidence, 'signals');
      const log = join(evidence, 'daemon.stdout.log');
      const setup = mode === 'setup';
      if (setup) mkdirSync(log);
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, scratch),
          requiredEndStates: [],
          daemonEnvironment: {
            STENDAR_VERIFY_DAEMON_ENV_LOG: launches,
            STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals,
            STENDAR_VERIFY_FAKE_RECORD_FAILURE: mode,
          },
          scenarios: [
            scenario('first', ['ready'], async (context) => {
              fs.renameSync(log, join(evidence, 'setup.log'));
              mkdirSync(log);
              await context.restartDaemon();
              return [passed('ready')];
            }),
            verificationScenario('next', ['next'], async () => [passed('next')]),
          ],
        });
        await expect.poll(() => readEnvironmentLog(launches).length).toBe(setup ? 1 : 2);
        const launched = readEnvironmentLog(launches);
        expect(launched.every((row) => !row.config)).toBe(true);
        expect(processRunning(Number(launched.at(-1)?.pid))).toBe(true);
        if (setup) expect(existsSync(signals)).toBe(false);
        else
          expect(readFileSync(signals, 'utf8').trim()).toBe('SIGTERM ' + String(launched[0]?.pid));
        expect(readDaemonRunRecord(join(scratch, 'state')).kind).toBe('unreadable');
        expect(result.exitCode).toBe(1);
        expect(result.summary.cleanup).toBe('unresolved-launch');
        expect(result.summary.scenarios[1]?.invariants[0]?.detail).toContain(
          'incomplete daemon cleanup',
        );
        const detail = result.summary.scenarios[0]?.invariants[0]?.detail ?? '';
        expect(detail).toContain(
          setup ? 'stendar setup exited 4' : 'stendar daemon start exited 4',
        );
        expect(detail).toContain('could not record the launcher log');
        expect(detail).toContain('daemon record is unreadable');
        expectLaunchReports(evidence, 'first', 'ready', detail, [
          scratch,
          evidence,
          'private invalid record',
          'EISDIR',
        ]);
      } finally {
        for (const { pid } of readEnvironmentLog(launches)) remember(pid);
      }
    },
  );

  it('retains the failed setup PID and blocks all queued work when liveness is uncertain', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const launches = join(evidence, 'launches');
    const signals = join(evidence, 'signals');
    const recordedPid = () => {
      const record = readDaemonRunRecord(join(scratch, 'state'));
      return record.kind === 'present' && 'pid' in record.record ? record.record.pid : undefined;
    };
    try {
      const { result, rejected } = await withFailedLivenessRead(recordedPid, () =>
        runVerifier({
          ...groupInput(packageRoot, evidence, scratch),
          requiredEndStates: [],
          daemonEnvironment: {
            STENDAR_VERIFY_DAEMON_ENV_LOG: launches,
            STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals,
            STENDAR_VERIFY_FAKE_CLI_EXIT: '4',
          },
          scenarios: [
            scenario('setup', ['started'], async () => [passed('started')]),
            ...['one', 'two', 'three', 'queued'].map((name) =>
              verificationScenario(name, [name], async () => [passed(name)]),
            ),
          ],
        }),
      );
      expect(rejected).toBeDefined();
      await expect
        .poll(() => readEnvironmentLog(launches).map((row) => row.pid))
        .toContain(rejected);
      const launched = readEnvironmentLog(launches);
      expect(launched.find((row) => !row.config)?.pid).toBe(rejected);
      expect(launched.filter((row) => processRunning(row.pid)).map((row) => row.pid)).toEqual([
        rejected,
      ]);
      expect(existsSync(signals)).toBe(false);
      expect(launched).toHaveLength(1);
      const detail = 'stendar setup exited 4. The verifier could not observe the daemon process';
      expect(result.summary.scenarios[0]?.invariants[0]?.detail).toBe(detail);
      expectLaunchReports(evidence, 'setup', 'started', detail, [
        scratch,
        'cannot observe launched process',
      ]);
      expect(result.summary.runtime.daemonPid).toBeNull();
      expect(result.exitCode).toBe(1);
      expect(result.refusedSignals).toEqual([rejected]);
      expect(result.summary.scenarios.map((row) => row.invariants[0]?.status)).toEqual([
        'failed',
        'failed',
        'failed',
        'failed',
        'failed',
      ]);
      expect(readJsonRecord(join(evidence, 'manifest.json'))).toMatchObject({
        cleanup: 'refused-signal',
        refusedSignals: [rejected],
      });
    } finally {
      remember(recordedPid());
      for (const row of readEnvironmentLog(launches)) remember(row.pid);
    }
  });

  it('retains peer results, runtimes and cleanup identities when verification readiness fails', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const launches = join(evidence, 'launches');
    const entry = join(evidence, 'wrong-nonce.mjs');
    writeFileSync(
      entry,
      `if(process.env.STENDAR_VERIFICATION_VENUE_CONFIG.endsWith('/setup/venue.json')) process.env.STENDAR_VERIFY_HEALTH_NONCE='wrong'; await import(${JSON.stringify(fakeDaemon)});`,
    );
    const rejected = { id: 'declined', status: 'failed' as const, detail: 'rejected' };
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      requiredEndStates: [],
      shutdownTimeoutMs: 150,
      startupTimeoutMs: 1500,
      verificationDaemonEntry: entry,
      scenarios: [
        verificationScenario('setup', ['created'], async () => [passed('created')]),
        verificationScenario('one', ['ok'], async () => [passed('ok')]),
        verificationScenario('two', ['declined'], async () => [rejected]),
      ],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_ENV_LOG: launches,
        STENDAR_VERIFY_IGNORE_SIGTERM: '1',
      },
    });
    await expect.poll(() => readEnvironmentLog(launches).length, { timeout: 5_000 }).toBe(3);
    const launched = readEnvironmentLog(launches);
    for (const { pid } of launched) remember(pid);
    const setup = launched.find(({ config }) => config === join(scratch, 'setup', 'venue.json'));
    expect(launched).toHaveLength(3);
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios).toEqual([
      {
        name: 'setup',
        invariants: [
          {
            id: 'created',
            status: 'failed',
            detail: 'verification daemon did not reach nonce-bound liveness',
          },
        ],
      },
      { name: 'one', invariants: [passed('ok')] },
      { name: 'two', invariants: [rejected] },
    ]);
    expect(result.refusedSignals).toEqual([setup?.pid]);
    const peers = ['one', 'two'].map((name) => ({
      scenario: name,
      daemonPid: launched.find(({ config }) => config === join(scratch, name, 'venue.json'))?.pid,
    }));
    const runtimes = [{ scenario: 'setup', daemonPid: setup?.pid }, ...peers];
    expect(result.summary.verificationRuntimes).toMatchObject(runtimes);
    expect(result.summary).toMatchObject({
      cleanup: 'left-running',
      leftRunning: matching.arrayContaining(peers.map((peer) => peer.daemonPid)),
    });
    expect(readJsonRecord(join(evidence, 'manifest.json'))).toMatchObject({
      result: 'failed',
      invariants: result.summary.scenarios.flatMap((entry) => entry.invariants),
      verificationRuntimes: runtimes,
      refusedSignals: [setup?.pid],
      leftRunning: matching.arrayContaining(peers.map((peer) => peer.daemonPid)),
    });
    for (const entry of result.summary.scenarios)
      expect(readJsonRecord(join(evidence, entry.name + '.result.json'))).toEqual(entry);
  });

  it('launches no production daemon when only a verification scenario is selected', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const environmentLog = join(evidence, 'environment.log');
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarioNames: ['venue'],
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')]),
        verificationScenario('venue', ['venue-ready'], async () => [passed('venue-ready')]),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: environmentLog },
    });
    const launched = readEnvironmentLog(environmentLog);
    for (const entry of launched) remember(entry.pid);
    expect(result.exitCode).toBe(0);
    expect(launched).toHaveLength(1);
    expect(result.summary.runtime.daemonPid).toBeNull();
    expect(result.summary.scenarios.map((entry) => entry.name)).toEqual(['venue']);
  });

  it('hands each verification daemon a private copy of its declared venue configuration', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const environmentLog = join(evidence, 'environment.log');
    const secondConfiguration = { ...venueConfiguration, feePerFill: '0.25' };
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        verificationScenario('venue-one', ['venue-one-ready'], async () => [
          passed('venue-one-ready'),
        ]),
        verificationScenario(
          'venue-two',
          ['venue-two-ready'],
          async () => [passed('venue-two-ready')],
          secondConfiguration,
        ),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: environmentLog },
    });
    const launched = readEnvironmentLog(environmentLog);
    for (const entry of launched) remember(entry.pid);
    expect(result.exitCode).toBe(0);
    expect(launched.map((entry) => entry.config)).toEqual([
      join(scratch, 'venue-one', 'venue.json'),
      join(scratch, 'venue-two', 'venue.json'),
    ]);
    expect(JSON.parse(readFileSync(join(scratch, 'venue-one', 'venue.json'), 'utf8'))).toEqual(
      venueConfiguration,
    );
    expect(JSON.parse(readFileSync(join(scratch, 'venue-two', 'venue.json'), 'utf8'))).toEqual(
      secondConfiguration,
    );
    expect(statSync(join(scratch, 'venue-one', 'venue.json')).mode & 0o777).toBe(0o600);
    expect(statSync(join(scratch, 'venue-one')).mode & 0o777).toBe(0o700);
  });

  it('restarts a verification daemon with the same venue configuration and releases both', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const environmentLog = join(evidence, 'environment.log');
    const pids: number[] = [];
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        verificationScenario('venue', ['venue-restarted'], async (context) => {
          pids.push(context.daemonPid);
          await context.restartDaemon();
          return [passed('venue-restarted')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: environmentLog },
    });
    const launched = readEnvironmentLog(environmentLog);
    for (const entry of launched) remember(entry.pid);
    expect(result.exitCode).toBe(0);
    expect(launched).toHaveLength(2);
    expect(launched[0]?.pid).toBe(pids[0]);
    expect(launched[1]?.pid).not.toBe(launched[0]?.pid);
    expect(launched.map((entry) => entry.config)).toEqual([
      join(scratch, 'venue', 'venue.json'),
      join(scratch, 'venue', 'venue.json'),
    ]);
    expect(launched.map((entry) => processRunning(entry.pid))).toEqual([false, false]);
  });

  it('fails only the verification scenarios whose daemon never proves its nonce', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      verificationDaemonEntry: join(evidence, 'missing-verification-entry.mjs'),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')]),
        verificationScenario('venue-one', ['venue-one-ready'], async () => [
          passed('venue-one-ready'),
        ]),
        verificationScenario('venue-two', ['venue-two-ready'], async () => [
          passed('venue-two-ready'),
        ]),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios).toEqual([
      { name: 'alpha', invariants: [{ id: 'alpha-ready', status: 'passed' }] },
      {
        name: 'venue-one',
        invariants: [
          {
            id: 'venue-one-ready',
            status: 'failed',
            detail: 'verification daemon did not reach nonce-bound liveness',
          },
        ],
      },
      {
        name: 'venue-two',
        invariants: [
          {
            id: 'venue-two-ready',
            status: 'failed',
            detail: 'verification daemon did not reach nonce-bound liveness',
          },
        ],
      },
    ]);
  });

  it('reads the venue record from the verification scenario state and offers no reader to production scenarios', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const openedAt = '2026-10-13T00:00:00.000Z';
    let productionReader = 'unset';
    let venueOpens: readonly string[] = [];
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async (context) => {
          productionReader = typeof context.readVenueRecord;
          return [passed('alpha-ready')];
        }),
        verificationScenario('venue', ['venue-record'], async (context) => {
          const store = await Effect.runPromise(
            openVenueStore({
              stateDirectory: join(context.scratchRoot, 'state'),
              configuration: venueConfiguration,
              clock: () => new Date(openedAt),
            }),
          );
          await Effect.runPromise(store.close());
          const reader = context.readVenueRecord;
          if (!reader) return [{ id: 'venue-record', status: 'failed', detail: 'no reader' }];
          venueOpens = (await reader()).opens.map((open) => open.openedAt);
          return [passed('venue-record')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.summary.scenarios.flatMap((entry) => entry.invariants)).toEqual([
      passed('alpha-ready'),
      passed('venue-record'),
    ]);
    expect(productionReader).toBe('undefined');
    expect(venueOpens).toEqual([openedAt]);
  });

  it('records the last daemon of each verification scenario in the summary and manifest', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const environmentLog = join(evidence, 'environment.log');
    const observed: { scenario: string; daemonPid: number; startupNonce: string }[] = [];
    const observe = async (
      name: string,
      context: Parameters<NonNullable<ScenarioModule['phases']['mutation']>>[0],
    ) => {
      const response = await fetch(`${context.baseUrl}/local/health`);
      const health = healthSchema.parse(await response.json());
      const launched = readEnvironmentLog(environmentLog).filter((entry) =>
        entry.config.startsWith(join(scratch, name)),
      );
      observed.push({
        scenario: name,
        daemonPid: launched.at(-1)?.pid ?? 0,
        startupNonce: health.startupNonce ?? '',
      });
    };
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')]),
        verificationScenario('venue-one', ['venue-one-ready'], async (context) => {
          await context.restartDaemon();
          await observe('venue-one', context);
          return [passed('venue-one-ready')];
        }),
        verificationScenario('venue-two', ['venue-two-ready'], async (context) => {
          await observe('venue-two', context);
          return [passed('venue-two-ready')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: environmentLog },
    });
    for (const entry of readEnvironmentLog(environmentLog)) remember(entry.pid);
    expect(result.exitCode).toBe(0);
    expect(observed.every((entry) => entry.daemonPid > 0 && entry.startupNonce !== '')).toBe(true);
    expect(result.summary.verificationRuntimes).toEqual(observed);
    const manifest: unknown = JSON.parse(readFileSync(join(evidence, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ verificationRuntimes: observed });
  });

  it('fails the run when a verification runtime log contains a generated secret', async () => {
    const evidence = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    let scenarioScratch = '';
    const result = await runVerifier({
      root: packageRoot,
      evidenceRoot: evidence,
      daemonEntry: fakeDaemon,
      cliEntry: fakeCli,
      verificationDaemonEntry: fakeDaemon,
      startupIntervalMs: 20,
      suppressMarker: true,
      os: 'linux',
      context: 'local',
      scenarios: [
        verificationScenario('venue', ['venue-ready'], async (context) => {
          scenarioScratch = context.scratchRoot;
          writeFileSync(join(context.scratchRoot, 'state', 'runtime.log'), context.daemonToken);
          return [passed('venue-ready')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios[0]?.invariants[0]).toMatchObject({
      status: 'failed',
      detail: 'generated secret remained in evidence',
    });
    expect(scenarioScratch).not.toBe('');
    expect(existsSync(scenarioScratch)).toBe(false);
  });

  it('applies a workspace-only scenario to workspace builds locally and on linux ci', () => {
    const venue = verificationScenario('venue', ['venue-ready'], async () => [
      passed('venue-ready'),
    ]);
    expect(scenarioApplies(venue, 'local', 'linux', 'workspace')).toBe(true);
    expect(scenarioApplies(venue, 'ci', 'linux', 'workspace')).toBe(true);
    expect(scenarioApplies(venue, 'local', 'linux', 'installed')).toBe(false);
    expect(scenarioApplies(venue, 'ci', 'linux', 'installed')).toBe(false);
  });
});

const coinbaseConfiguration = (): CoinbaseFixtureConfigurationInput => ({
  keys: [
    {
      keyName: 'organizations/runner-test/apiKeys/runner-test',
      publicKeyPem: generateKeyPairSync('ec', { namedCurve: 'P-256' })
        .publicKey.export({ format: 'pem', type: 'spki' })
        .toString(),
    },
  ],
  portfolio: { uuid: '3c9f1a52-7d4e-4b8a-9e61-2f0d8c4b7a13', type: 'DEFAULT' },
  permissions: { canView: true, canTrade: true, canTransfer: false },
  balances: [[{ currency: 'USD', available: '10', hold: '0' }]],
});

function coinbaseScenario(
  name: string,
  invariantIds: readonly string[],
  phases: ScenarioModule['phases'],
  configuration: CoinbaseFixtureConfigurationInput | undefined = coinbaseConfiguration(),
): ScenarioModule {
  const base = verificationScenario(name, invariantIds, async () => []);
  return {
    ...base,
    daemon: {
      kind: 'verification-entry',
      venueConfiguration,
      ...(configuration === undefined ? {} : { coinbaseConfiguration: configuration }),
    },
    phases,
  };
}

describe('verify-stendar Coinbase fixture handoff', () => {
  it('hands a verification daemon a private coinbase.json copy of its declared Coinbase fixture configuration and names it in STENDAR_VERIFICATION_COINBASE_CONFIG, and names none for a scenario that declares none', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const environmentLog = join(evidence, 'environment.log');
    const declared = coinbaseConfiguration();
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        coinbaseScenario(
          'with-fixture',
          ['with-fixture-ready'],
          { mutation: async () => [passed('with-fixture-ready')] },
          declared,
        ),
        verificationScenario('without-fixture', ['without-fixture-ready'], async () => [
          passed('without-fixture-ready'),
        ]),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: environmentLog },
    });
    const launched = readEnvironmentLog(environmentLog);
    for (const entry of launched) remember(entry.pid);
    const copy = join(scratch, 'with-fixture', 'coinbase.json');
    expect(result.exitCode).toBe(0);
    expect(launched.map((entry) => entry.coinbaseConfig)).toEqual([copy, '']);
    expect(JSON.parse(readFileSync(copy, 'utf8'))).toEqual(declared);
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    expect(existsSync(join(scratch, 'without-fixture', 'coinbase.json'))).toBe(false);
  });

  it('reads the Coinbase fixture record from the scenario state only for a scenario that declares the fixture', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const declared = coinbaseConfiguration();
    let readerWithoutFixture = 'unset';
    let counters: unknown;
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        verificationScenario('venue', ['venue-ready'], async (context) => {
          readerWithoutFixture = typeof context.readCoinbaseRecord;
          return [passed('venue-ready')];
        }),
        coinbaseScenario(
          'coinbase',
          ['coinbase-record'],
          {
            mutation: async (context) => {
              const fixture = await Effect.runPromise(
                openCoinbaseFixture({
                  stateDirectory: join(context.scratchRoot, 'state'),
                  configuration: CoinbaseFixtureConfigurationSchema.parse(declared),
                  clock: () => new Date(),
                }),
              );
              await Effect.runPromise(fixture.close());
              const reader = context.readCoinbaseRecord;
              if (!reader)
                return [{ id: 'coinbase-record', status: 'failed', detail: 'no reader' }];
              counters = (await reader()).counters;
              return [passed('coinbase-record')];
            },
          },
          declared,
        ),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.summary.scenarios.flatMap((entry) => entry.invariants)).toEqual([
      passed('venue-ready'),
      passed('coinbase-record'),
    ]);
    expect(readerWithoutFixture).toBe('undefined');
    expect(counters).toEqual({ keyPermissions: 0, accounts: 0, snapshotsStarted: 0 });
  });
});

describe('a verification scenario that reads the Coinbase fixture without declaring it', () => {
  it('fails every invariant with the missing-fixture prerequisite message and releases its daemon', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const fixture = coinbaseFixtureReader('venue');
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        verificationScenario('venue', ['venue-ready', 'venue-observed'], async (context) => {
          fixture.requireFixture(context);
          return [passed('venue-ready'), passed('venue-observed')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    const pid = readPid(pidFile);
    remember(pid);
    expect(result.exitCode).toBe(1);
    expect(result.summary.cleanup).toBe('released');
    expect(processRunning(pid)).toBe(false);
    expect(result.summary.scenarios).toEqual([
      {
        name: 'venue',
        invariants: ['venue-ready', 'venue-observed'].map((id) => ({
          id,
          status: 'failed',
          detail: 'venue needs the Coinbase fixture: its daemon declares no coinbaseConfiguration',
        })),
      },
    ]);
  });
});

describe('verify-stendar afterStop phase', () => {
  it.each([
    {
      kind: 'production',
      make: (phases: ScenarioModule['phases']) => ({
        ...scenario('owned', ['owned-stopped'], async () => []),
        phases,
      }),
    },
    {
      kind: 'verification',
      make: (phases: ScenarioModule['phases']) => ({
        ...verificationScenario('owned', ['owned-stopped'], async () => []),
        phases,
      }),
    },
  ])(
    'runs afterStop on a $kind scenario only after every daemon it launched, the restarted one included, has exited, while its scratch state still exists, and records its result',
    async ({ make }) => {
      const evidence = temporaryDirectory();
      const environmentLog = join(evidence, 'environment.log');
      const launchedDuringMutation: number[] = [];
      let observed: { readonly alive: readonly boolean[]; readonly scratch: boolean } | undefined;
      let scratchRoot = '';
      const result = await runVerifier({
        root: packageRoot,
        evidenceRoot: evidence,
        daemonEntry: fakeDaemon,
        cliEntry: fakeCli,
        verificationDaemonEntry: fakeDaemon,
        startupIntervalMs: 20,
        suppressMarker: true,
        os: 'linux',
        context: 'local',
        scenarios: [
          make({
            mutation: async (context) => {
              await context.restartDaemon();
              launchedDuringMutation.push(
                ...readEnvironmentLog(environmentLog).map((entry) => entry.pid),
              );
              return [];
            },
            afterStop: async (context) => {
              scratchRoot = context.scratchRoot;
              observed = {
                alive: readEnvironmentLog(environmentLog).map((entry) => processRunning(entry.pid)),
                scratch: existsSync(join(context.scratchRoot, 'state')),
              };
              return [passed('owned-stopped')];
            },
          }),
        ],
        daemonEnvironment: { STENDAR_VERIFY_DAEMON_ENV_LOG: environmentLog },
      });
      for (const entry of readEnvironmentLog(environmentLog)) remember(entry.pid);
      expect(launchedDuringMutation).toHaveLength(2);
      expect(observed).toEqual({ alive: [false, false], scratch: true });
      expect(result.summary.scenarios).toEqual([
        { name: 'owned', invariants: [passed('owned-stopped')] },
      ]);
      expect(result.exitCode).toBe(0);
      expect(existsSync(scratchRoot)).toBe(false);
    },
  );

  it.each(['production', 'verification'])(
    'skips afterStop when a live %s replacement could not be identified',
    async (kind) => {
      const evidence = temporaryDirectory();
      const launches = join(evidence, 'launches');
      const signals = join(evidence, 'signals');
      let initial: number | undefined;
      let replacement: number | undefined;
      let afterStop = false;
      const make = kind === 'production' ? scenario : verificationScenario;
      try {
        const result = await runVerifier({
          ...groupInput(packageRoot, evidence, temporaryDirectory()),
          daemonEnvironment: {
            STENDAR_VERIFY_DAEMON_ENV_LOG: launches,
            STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals,
          },
          readProcessStartTime: (pid) => {
            if (initial !== undefined && pid !== initial && pid !== process.pid) {
              replacement = pid;
              throw new Error('replacement identity unavailable');
            }
            return recordProcess(pid)?.startTime;
          },
          scenarios: [
            {
              ...make('owned', ['before', 'stopped'], async () => []),
              phases: {
                beforeMutation: async () => [passed('before')],
                mutation: async (context) => {
                  initial = context.daemonPid;
                  await context.restartDaemon();
                  return [];
                },
                afterStop: async () => {
                  afterStop = true;
                  return [passed('stopped')];
                },
              },
            },
          ],
        });
        expect(replacement).toBeDefined();
        await expect
          .poll(() => readEnvironmentLog(launches).map((row) => row.pid))
          .toEqual([initial, replacement]);
        expect(readEnvironmentLog(launches).map((row) => processRunning(row.pid))).toEqual([
          false,
          true,
        ]);
        expect(readFileSync(signals, 'utf8').trim()).toBe('SIGTERM ' + String(initial));
        expect(afterStop).toBe(false);
        expect(result.exitCode).toBe(1);
        expect(result.refusedSignals).toEqual([replacement]);
        const detail =
          kind === 'production'
            ? 'stendar daemon start exited 0. The verifier could not read the daemon start time'
            : 'Verification daemon launch failed. The verifier could not read the daemon start time';
        expectLaunchReports(evidence, 'owned', 'stopped', detail, [
          'replacement identity unavailable',
        ]);
        expect(readJsonRecord(join(evidence, 'owned.result.json')).invariants).toEqual([
          passed('before'),
          { id: 'stopped', status: 'failed', detail },
        ]);
      } finally {
        remember(replacement);
        for (const row of readEnvironmentLog(launches)) remember(row.pid);
      }
    },
  );

  it('allows offline commands in afterStop once release is confirmed', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    let read: string | undefined;
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        {
          ...verificationScenario('owned', ['before', 'after'], async () => []),
          phases: {
            mutation: async (context) => {
              writeFileSync(join(context.scratchRoot, 'snapshot'), 'completed');
              return [passed('before')];
            },
            afterStop: async (context) => {
              const result = await context.runProduct(process.execPath, [
                '-e',
                "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))",
                join(context.scratchRoot, 'snapshot'),
              ]);
              read = result.stdout;
              return [passed('after')];
            },
          },
        },
      ],
    });
    expect(read).toBe('completed');
    expect(result.exitCode).toBe(0);
    expect(result.summary.cleanup).toBe('released');
    expect(readJsonRecord(join(evidence, 'owned.result.json')).invariants).toEqual([
      passed('before'),
      passed('after'),
    ]);
  });

  it('does not run afterStop while the daemon ignores SIGTERM, and fails the invariants afterStop would have proved', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    let ran = false;
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      shutdownTimeoutMs: 200,
      scenarios: [
        {
          ...verificationScenario('owned', ['owned-mutated', 'owned-stopped'], async () => []),
          artifacts: ['mutation.json', 'custody.json'],
          phases: {
            mutation: async (context) => {
              context.writeEvidence('mutation.json', '{}');
              return [passed('owned-mutated')];
            },
            afterStop: async () => {
              ran = true;
              return [passed('owned-stopped')];
            },
          },
        },
      ],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_IGNORE_SIGTERM: '1',
      },
    });
    remember(readPid(pidFile));
    expect(ran).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.summary.cleanup).toBe('left-running');
    const detail =
      'the scenario daemon was still running when afterStop was due. missing evidence artifact custody.json';
    expectLaunchReports(evidence, 'owned', 'owned-stopped', detail, [scratch]);
    expect(readJsonRecord(join(evidence, 'manifest.json')).invariants).toContainEqual(
      passed('owned-mutated'),
    );
    expect(existsSync(join(evidence, 'mutation.json'))).toBe(true);
    expect(existsSync(join(evidence, 'custody.json'))).toBe(false);
    expect(result.summary.scenarios).toEqual([
      {
        name: 'owned',
        invariants: [
          passed('owned-mutated'),
          {
            id: 'owned-stopped',
            status: 'failed',
            detail,
          },
        ],
      },
    ]);
  });

  it('fails the unrecorded invariants with the afterStop error when afterStop throws, and keeps the earlier mutation results', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        {
          ...verificationScenario('owned', ['owned-mutated', 'owned-stopped'], async () => []),
          phases: {
            mutation: async () => [passed('owned-mutated')],
            afterStop: async () => {
              throw new Error('custody could not be listed');
            },
          },
        },
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(result.summary.cleanup).toBe('released');
    expect(result.summary.scenarios).toEqual([
      {
        name: 'owned',
        invariants: [
          passed('owned-mutated'),
          { id: 'owned-stopped', status: 'failed', detail: 'scenario failed' },
        ],
      },
    ]);
  });

  it('keeps an invariant failed by an earlier phase failed even when afterStop reports it passed', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...groupInput(packageRoot, evidence, scratch),
      scenarios: [
        {
          ...verificationScenario('owned', ['owned-mutated', 'owned-stopped'], async () => []),
          phases: {
            mutation: async () => {
              throw new Error('the fixture configuration is missing');
            },
            afterStop: async () => [passed('owned-stopped')],
          },
        },
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios[0]?.invariants).toEqual([
      { id: 'owned-mutated', status: 'failed', detail: 'scenario failed' },
      { id: 'owned-stopped', status: 'failed', detail: 'scenario failed' },
    ]);
  });
});

const scriptAvailable =
  process.platform === 'linux' && utilLinuxScriptAvailable(defaultScriptCommand);
const scriptReason = 'util-linux script drives the pseudo-terminal on linux';
const typedSecret = 'typed verifier passphrase value';
const echoPassphrase = `
process.stderr.write('Passphrase: ');
process.stdin.setEncoding('utf8');
let value = '';
process.stdin.on('data', (chunk) => {
  value += chunk;
  if (!value.includes('\\n')) return;
  process.stdout.write('accepted ' + value.trim() + '\\n');
  process.exit(0);
});
`;

function terminalScenario(
  name: string,
  mutation: NonNullable<ScenarioModule['phases']['mutation']>,
): ScenarioModule {
  return {
    ...scenario(name, [`${name}-typed`], mutation),
    applicability: {
      local: true,
      ci: ['ubuntu'],
      build: 'any',
      platforms: ['linux'],
      terminal: 'pseudo-terminal',
    },
  };
}

function evidenceText(evidence: string): string {
  return readdirSync(evidence)
    .map((name) => readFileSync(join(evidence, name), 'utf8'))
    .join('\n');
}

describe('verify-stendar terminal scenarios', () => {
  it.for(['mutation', 'afterStop', 'uncaught'] as const)(
    'retains %s failures and blocks later work when a terminal group cannot be confirmed stopped',
    { timeout: 20000 },
    async (mode, test) => {
      requireLane(test, {
        lane: 'ubuntu-latest',
        condition: scriptAvailable,
        reason: scriptReason,
      });
      const scratch = temporaryDirectory();
      const evidence = temporaryDirectory();
      const leader = join(scratch, 'terminal-leader');
      const holder = join(scratch, 'terminal-holder');
      const phase: NonNullable<ScenarioModule['phases']['mutation']> = async (context) => {
        try {
          await context.runTerminal({
            command: '/bin/sh',
            args: [
              '-c',
              'trap "" HUP; sleep 0.25; sleep 14 & echo $! > "$2"; echo $$ > "$1"; exit 7',
              'sh',
              leader,
              holder,
            ],
            steps: [],
            exitTimeoutMs: 1500,
          });
          return [passed('interaction'), passed('observation')];
        } catch (cause) {
          if (mode === 'uncaught') throw cause;
          return [
            { id: 'interaction', status: 'failed', detail: 'Terminal interaction was rejected' },
            { id: 'observation', status: 'failed', detail: 'Terminal output was incomplete' },
          ];
        }
      };
      const { result, rejected } = await withFailedLivenessRead(
        () => positivePidIn(leader),
        () =>
          runVerifier({
            ...groupInput(packageRoot, evidence, scratch),
            requiredEndStates: [],
            scenarios: [
              scenario('peer', ['peer'], async () => [passed('peer')]),
              {
                ...terminalScenario('terminal', phase),
                invariantIds: ['interaction', 'observation'],
                phases: mode === 'afterStop' ? { afterStop: phase } : { mutation: phase },
              },
              verificationScenario('next', ['next'], async () => [passed('next')]),
            ],
          }),
      );
      const pid = readPid(leader);
      const descendant = readPid(holder);
      remember(descendant);
      expect(rejected).toBe(pid);
      expect(processRunning(pid)).toBe(false);
      expect(processRunning(descendant)).toBe(true);
      expect(result.exitCode).toBe(1);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
      expect(result.summary.cleanup).toBe('unresolved-launch');
      expect(result.summary.scenarios[2]?.invariants[0]?.detail).toContain('installation blocked');
      for (const file of ['summary.json', 'manifest.json']) {
        const report = readJsonRecord(join(evidence, file));
        expect(report.leftRunning).not.toContain(pid);
        expect(report.cleanup).toBe('unresolved-launch');
      }
      for (const [id, reason] of [
        ['interaction', 'Terminal interaction was rejected'],
        ['observation', 'Terminal output was incomplete'],
      ] as const) {
        const detail =
          result.summary.scenarios[1]?.invariants.find((row) => row.id === id)?.detail ?? '';
        expect(detail).toContain(
          mode === 'uncaught'
            ? 'Terminal command exited 7. The terminal interaction failed'
            : reason,
        );
        expect(detail).toContain('could not confirm scenario child cleanup');
        expectLaunchReports(evidence, 'terminal', id, detail, [
          scratch,
          'cannot observe launched process',
        ]);
      }
    },
  );

  it('keeps failed pairing diagnostics private when the terminal closes before login', async (test) => {
    requireLane(test, { lane: 'ubuntu-latest', condition: scriptAvailable, reason: scriptReason });
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const scenario = productionScenarios.find((item) => item.name === 'paired-phone');
    const mutation = scenario?.phases.mutation;
    if (!scenario || !mutation) throw new Error('expected paired-phone');
    let url: string | undefined;
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        {
          ...scenario,
          prerequisites: [],
          phases: {
            mutation: (context) =>
              mutation({
                ...context,
                cli: {
                  command: process.execPath,
                  args: [
                    '-e',
                    "process.stderr.write('private-phone '+process.cwd());process.stdout.write('private-login');process.exitCode=7",
                  ],
                },
                runCliResult: async (args) => {
                  const action = args[1];
                  if (action === 'enable') url = args[3];
                  const endpoint = { kind: 'user-operated', url };
                  const relay = url
                    ? {
                        state: 'enabled',
                        endpoint,
                        connection: 'listening',
                        admission: 'none',
                        lastRefusal: null,
                      }
                    : { state: 'disabled' };
                  const payload =
                    action === 'enable'
                      ? { kind: 'enabled', relay: endpoint }
                      : action === 'pair'
                        ? { kind: 'command-failed', code: 'CONFIRMATION_REQUIRED' }
                        : { kind: 'status', relay, phones: [] };
                  return {
                    status: action === 'pair' ? 2 : 0,
                    stdout: JSON.stringify(payload),
                    stderr: '',
                  };
                },
              }),
          },
        },
      ],
    });
    const id = 'paired-phone-paired-at-terminal';
    const detail =
      result.summary.scenarios[0]?.invariants.find((row) => row.id === id)?.detail ?? '';
    const record = readFileSync(join(evidence, 'paired-phone-05-pair-at-terminal.json'), 'utf8');
    expect(detail).toContain('Terminal command exited 7');
    expect(record).toContain('Terminal command exited 7');
    const hidden = ['private-phone', 'private-login', packageRoot];
    for (const marker of hidden) expect(record).not.toContain(marker);
    expectLaunchReports(evidence, scenario.name, id, detail, hidden);
  });

  it('drives a short command through the pseudo-terminal and keeps the typed secret out of the evidence', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        terminalScenario('typed', async (scenarioContext) => {
          const terminal = await scenarioContext.runTerminal({
            command: process.execPath,
            args: ['-e', echoPassphrase],
            steps: [{ prompt: 'Passphrase: ', input: typedSecret, secret: true }],
          });
          scenarioContext.writeEvidence('typed-terminal.txt', terminal.transcript);
          return [passed('typed-typed')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(evidence, 'typed-terminal.txt'), 'utf8')).toContain(
      'Passphrase: [redacted]',
    );
    expect(evidenceText(evidence)).not.toContain(typedSecret);
  });

  it('fails the run and redacts the evidence when a command repeats the typed secret on stdout', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      scenarios: [
        terminalScenario('typed', async (scenarioContext) => {
          const terminal = await scenarioContext.runTerminal({
            command: process.execPath,
            args: ['-e', echoPassphrase],
            steps: [{ prompt: 'Passphrase: ', input: typedSecret, secret: true }],
          });
          scenarioContext.writeEvidence('typed-stdout.txt', terminal.stdout);
          return [passed('typed-typed')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(result.summary.scenarios[0]?.invariants[0]).toMatchObject({
      status: 'failed',
      detail: 'generated secret remained in evidence',
    });
    expect(readFileSync(join(evidence, 'typed-stdout.txt'), 'utf8')).toBe('accepted [redacted]\n');
    expect(evidenceText(evidence)).not.toContain(typedSecret);
  });
});

describe('verify-stendar pseudo-terminal availability', () => {
  it('fails a pseudo-terminal scenario on a ci linux run when util-linux script is missing and runs the others', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    let typedRan = false;
    const result = await runVerifier({
      ...baseInput(packageRoot, evidence, scratch),
      context: 'ci',
      scriptCommand: join(scratch, 'missing-script'),
      scenarios: [
        scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')]),
        terminalScenario('typed', async () => {
          typedRan = true;
          return [passed('typed-typed')];
        }),
      ],
      daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
    });
    remember(readPid(pidFile));
    expect(result.exitCode).toBe(1);
    expect(typedRan).toBe(false);
    expect(result.summary.skipped).toEqual([]);
    expect(result.summary.scenarios).toEqual([
      { name: 'alpha', invariants: [{ id: 'alpha-ready', status: 'passed' }] },
      {
        name: 'typed',
        invariants: [
          {
            id: 'typed-typed',
            status: 'failed',
            detail: 'util-linux script is not available for the pseudo-terminal',
          },
        ],
      },
    ]);
  });
});

const detachedHarnessResultSchema = Schema.Struct({
  runner: Schema.String,
  command: Schema.String,
  daemonTerminal: Schema.Number,
  mcp: Schema.Struct({ terminal: Schema.String, environment: Schema.Array(Schema.String) }),
  mcpEnvironmentGiven: Schema.Array(Schema.String),
});

function runDetachedHarness(): {
  readonly runner: string;
  readonly command: string;
  readonly daemonTerminal: number;
  readonly mcp: { readonly terminal: string; readonly environment: readonly string[] };
  readonly mcpEnvironmentGiven: readonly string[];
} {
  const evidence = temporaryDirectory();
  const scratch = temporaryDirectory();
  const pidFile = join(evidence, 'daemon.pid');
  const resultPath = join(scratch, 'harness-result.json');
  const harness = spawnSync(
    'script',
    [
      '-q',
      '-e',
      '-c',
      `exec '${process.execPath}' '${join(packageRoot, 'tests', 'terminal-harness.ts')}'`,
      '/dev/null',
    ],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 25_000,
      env: {
        ...inheritedProcessEnvironment(),
        TERM: 'xterm',
        CLAUDECODE: '1',
        AI_AGENT: 'verify-stendar-harness',
        STENDAR_VERIFY_HARNESS_RESULT: resultPath,
        STENDAR_VERIFY_HARNESS_INPUT: JSON.stringify({
          ...baseInput(packageRoot, evidence, scratch),
          daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
        }),
      },
    },
  );
  remember(readPid(pidFile));
  expect(harness.status, harness.stdout + harness.stderr).toBe(0);
  return Schema.decodeUnknownSync(detachedHarnessResultSchema)(
    JSON.parse(readFileSync(resultPath, 'utf8')),
  );
}

describe('verify-stendar detached product processes', () => {
  it(
    'starts the daemon, a product command, and the MCP stdio child without the runner terminal',
    { timeout: 30_000 },
    (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: scriptAvailable,
        reason: scriptReason,
      });
      const probed = runDetachedHarness();
      expect(probed.runner).toBe('opened');
      expect(probed.command).toBe('ENXIO');
      expect(probed.daemonTerminal).toBe(0);
      expect(probed.mcp.terminal).toBe('ENXIO');
    },
  );

  it(
    'starts the MCP stdio child with exactly the allowlisted environment it was given and no client marker',
    { timeout: 30_000 },
    (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: scriptAvailable,
        reason: scriptReason,
      });
      const probed = runDetachedHarness();
      expect(probed.mcp.environment).toEqual(probed.mcpEnvironmentGiven);
      expect(probed.mcp.environment).toContain('STENDAR_VERIFY_MCP_BINDING');
      expect(probed.mcp.environment).not.toContain('CLAUDECODE');
      expect(probed.mcp.environment).not.toContain('AI_AGENT');
      expect(probed.mcp.environment).not.toContain('TERM');
    },
  );
});

describe('verify-stendar runner process release', () => {
  it('keeps an unclassified mount close failure private and blocks the next mount', async () => {
    const evidence = temporaryDirectory();
    let opens = 0;
    const result = await runVerifier(
      {
        ...groupInput(packageRoot, evidence, temporaryDirectory()),
        requiredEndStates: [],
        scenarios: [
          verificationScenario('peer', ['peer'], async () => [passed('peer')]),
          ...['first', 'second'].map(
            (name): ScenarioModule => ({
              ...scenario(name, [name], async () => [passed(name)]),
              daemon: {
                kind: 'production-entry-fake-coinbase',
                coinbaseConfiguration: coinbaseConfiguration(),
              },
            }),
          ),
        ],
      },
      {
        capability: () => ({ kind: 'available', elevate: [] }),
        open: async ({ directory }) => {
          opens++;
          return {
            port: 443,
            loopbackAddress: '127.0.0.1',
            loopbackHosts: ['exchange.invalid'],
            caCertificatePath: join(directory, 'ca'),
            hostsFile: join(directory, 'hosts'),
            stateDirectory: directory,
            close: async () => {
              throw new Error('private close output ' + evidence);
            },
          };
        },
        launch: () => ({ command: process.execPath, args: ['-e', 'process.exit(71)'] }),
      },
    );
    expect(opens).toBe(1);
    expect(result.exitCode).toBe(1);
    expect(result.summary.cleanup).toBe('unresolved-launch');
    expect(result.summary.cleanupDetail).toContain(
      'the fake Coinbase exchange could not be stopped',
    );
    expect(result.summary.scenarios[0]?.invariants).toEqual([passed('peer')]);
    expect(result.summary.scenarios[2]?.invariants[0]?.status).toBe('failed');
    for (const file of [
      'summary.json',
      'manifest.json',
      'peer.result.json',
      'first.result.json',
      'second.result.json',
    ]) {
      const text = readFileSync(join(evidence, file), 'utf8');
      expect(text).not.toContain('private close output');
      expect(text).not.toContain(evidence);
    }
  });

  it.each(['timeout', 'cancel'])('bounds missing namespace admission on %s', async (mode) => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const controller = new AbortController();
    const pidFile = join(scratch, 'first', 'coinbase', 'daemon.pid');
    const socket = join(scratch, 'first', 'coinbase', 'admit.sock');
    const opens: string[] = [];
    const running = runVerifier(
      {
        ...groupInput(packageRoot, evidence, scratch),
        requiredEndStates: [],
        signal: controller.signal,
        startupTimeoutMs: mode === 'timeout' ? 1500 : 12000,
        scenarios: [
          verificationScenario('peer', ['completed'], async () => [passed('completed')]),
          ...['first', 'second'].map(
            (name): ScenarioModule => ({
              ...scenario(name, [name], async () => [passed(name)]),
              daemon: {
                kind: 'production-entry-fake-coinbase',
                coinbaseConfiguration: coinbaseConfiguration(),
              },
            }),
          ),
        ],
      },
      {
        capability: () => ({ kind: 'available', elevate: [] }),
        open: async ({ directory }) => {
          opens.push(directory);
          return {
            port: 443,
            loopbackAddress: '127.0.0.1',
            loopbackHosts: ['exchange.invalid'],
            caCertificatePath: join(directory, 'ca'),
            hostsFile: join(directory, 'hosts'),
            stateDirectory: directory,
            close: async () => {},
          };
        },
        launch: ({ planPath }) => ({
          command: process.execPath,
          args: [
            '--input-type=module',
            '-e',
            `
            import { spawn } from 'node:child_process';
            import { readFileSync,writeFileSync } from 'node:fs';
            const plan=JSON.parse(readFileSync(process.argv[1]));
            const child=spawn(plan.command, plan.args, {env:{...plan.environment,STENDAR_VERIFY_HEALTH_NONCE:'wrong'},detached:true,stdio:'ignore'});
            child.unref();
            writeFileSync(plan.pidFile, String(child.pid)+'\\n');
          `,
            planPath,
          ],
        }),
      },
    );
    const pid = await waitForPid(pidFile);
    remember(pid);
    await wait(350);
    if (mode === 'cancel') controller.abort();
    const started = performance.now();
    const fallback = setTimeout(() => {
      connect(socket)
        .on('error', () => undefined)
        .end();
    }, 5000);
    try {
      const result = await running;
      expect(performance.now() - started).toBeLessThan(4200);
      expect(opens).toHaveLength(1);
      expect(result.exitCode).toBe(1);
      expect(result.summary.refusedSignals).toEqual([pid]);
      expect(result.summary.scenarios[0]?.invariants).toEqual([passed('completed')]);
      expect(existsSync(socket)).toBe(false);
      expectLaunchReports(
        evidence,
        'first',
        'first',
        'the fake Coinbase namespace launcher exited 0. The namespace launcher did not deliver the admission connection. The verifier could not confirm daemon cleanup',
        [scratch],
      );
    } finally {
      clearTimeout(fallback);
    }
  });

  it.each(['failed stop', 'exited wrapper', 'stop pipe', 'front exited'])(
    'reports a failed exchange stop without losing completed checks or exposing command output on %s',
    async (failure) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const front = join(evidence, 'front.mjs');
      const pidFile = join(evidence, 'front.pid');
      const elevate = join(evidence, 'elevate.sh');
      const holder = join(evidence, 'holder');
      const exited = failure === 'front exited';
      const finish = join(scratch, 'finish');
      writeFileSync(
        elevate,
        'if [ "$1" = kill ]; then ' +
          (exited ? 'touch ' + JSON.stringify(finish) + '; sleep 0.4; ' : '') +
          (failure === 'stop pipe' ? 'sleep 8 & echo $! > ' + JSON.stringify(holder) + '; ' : '') +
          'echo "private stop command output" >&2; exit 1; fi\n' +
          (failure === 'exited wrapper' ? '"$@" </dev/null &\nread line\nexit 0\n' : 'exec "$@"\n'),
      );
      writeFileSync(
        front,
        `
      import { readFileSync, writeFileSync, existsSync } from 'node:fs';
      import { createServer } from 'node:tls';
      const config = JSON.parse(readFileSync(process.argv.at(-1)));
      const server = createServer({
        key: readFileSync(config.privateKeyPath),
        cert: readFileSync(config.certificatePath),
      }, socket => socket.end());
      server.listen(0, config.bindAddress, () => {
        writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        console.log(JSON.stringify({ kind: 'listening', port: server.address().port, pid: process.pid }));
      });
      setInterval(()=>{if(existsSync(${JSON.stringify(finish)}))process.exit(0)},10);
      setTimeout(() => process.exit(1), 15000);
    `,
      );
      const result = await runVerifier(
        {
          ...groupInput(packageRoot, evidence, scratch),
          requiredEndStates: [],
          scenarios: [
            verificationScenario('peer', ['completed'], async () => [passed('completed')]),
            ...['first', 'second'].map(
              (name): ScenarioModule => ({
                ...scenario(name, [name], async () => [passed(name)]),
                daemon: {
                  kind: 'production-entry-fake-coinbase',
                  coinbaseConfiguration: coinbaseConfiguration(),
                },
              }),
            ),
          ],
        },
        {
          capability: () => ({ kind: 'available', elevate: ['/bin/sh', elevate] }),
          open: async (input) => {
            const world = await openFakeCoinbaseWorld({
              ...input,
              programPath: front,
              port: 0,
              stopDeadlineMilliseconds: exited ? 1200 : 200,
            });
            remember(readPid(pidFile));
            return world;
          },
          launch: ({ planPath }) => ({
            command: process.execPath,
            args: [
              '--input-type=module',
              '-e',
              `
            import { spawn } from 'node:child_process';
            import { readFileSync, writeFileSync } from 'node:fs';
            import { connect } from 'node:net';
            const plan = JSON.parse(readFileSync(process.argv[1]));
            if (plan.admission) connect(plan.admission.socketPath).end();
            const child = spawn(plan.command, plan.args, { env: plan.environment, detached: true, stdio: 'ignore' });
            child.unref();
            writeFileSync(plan.pidFile, String(child.pid) + '\\n');
          `,
              planPath,
            ],
          }),
        },
      );
      if (failure === 'stop pipe') {
        remember(readPid(holder));
        expect(processRunning(readPid(holder))).toBe(true);
      }
      const pid = readPid(pidFile);
      expect(result.exitCode).toBe(1);
      expect(processRunning(pid)).toBe(!exited);
      expect(existsSync(join(scratch, 'second'))).toBe(false);
      const summary = readJsonRecord(join(evidence, 'summary.json'));
      const manifest = readJsonRecord(join(evidence, 'manifest.json'));
      expect(manifest.secrets).toEqual({ includedInEvidence: null });
      for (const report of [summary, manifest]) {
        expect(report).toMatchObject({
          result: 'failed',
          cleanup: 'unresolved-launch',
          leftRunning: exited ? [] : [pid],
        });
        if (exited) expect(report.cleanupDetail).not.toContain('End that process');
        expect(report.cleanupDetail).toEqual(
          matching.stringContaining(
            failure === 'exited wrapper'
              ? 'could not confirm exchange process exit'
              : 'stop command failed with exit code 1',
          ),
        );
        expect(JSON.stringify(report)).not.toContain('private stop command output');
      }
      for (const [name, id] of [
        ['peer', 'completed'],
        ['first', 'first'],
      ] as const) {
        expect(summary.scenarios).toContainEqual({ name, invariants: [passed(id)] });
        expect(manifest.invariants).toContainEqual(passed(id));
        expect(readJsonRecord(join(evidence, name + '.result.json')).invariants).toEqual([
          passed(id),
        ]);
      }
    },
  );

  it.each([
    {
      phase: 'stalled mount opening',
      helper: undefined,
      exits: false,
      reason: 'the run stopped before the fake Coinbase exchange listened',
    },
    {
      phase: 'stalled certificate helper',
      helper: 'openssl',
      exits: false,
      reason: 'certificate preparation was cancelled',
    },
    {
      phase: 'exiting certificate helper',
      helper: 'openssl',
      exits: true,
      reason: 'certificate preparation was cancelled',
    },
    { phase: 'stalled stop helper', helper: 'kill', exits: false, reason: 'refused a handshake' },
    ...[true, false].map((exits) => ({
      phase: `interrupted handshake with ${exits ? 'cooperative' : 'stalled'} shutdown`,
      helper: 'handshake',
      exits,
      reason: 'the run stopped during the fake Coinbase exchange handshake',
    })),
  ])(
    'records $phase and completed peer before termination',
    { timeout: 35_000 },
    async ({ helper, exits, reason }) => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const ready = join(evidence, 'ready.pid');
      const front = join(evidence, 'stalled.mjs');
      const frontPid = join(evidence, 'front.pid');
      const stopped = join(evidence, 'terminated');
      const helpers = temporaryDirectory();
      if (helper === 'kill') {
        writeFileSync(
          front,
          [
            "import { readFileSync, writeFileSync } from 'node:fs';",
            "import { createServer } from 'node:net';",
            `writeFileSync(${JSON.stringify(frontPid)}, String(process.pid));`,
            'const config = JSON.parse(readFileSync(process.argv.at(-1)));',
            'const server = createServer(socket => socket.destroy());',
            "server.listen(0, config.bindAddress, () => console.log(JSON.stringify({ kind: 'listening', port: server.address().port, pid: process.pid }))).unref();",
            'setTimeout(() => undefined, 40000);',
          ].join('\n'),
        );
      }
      if (helper === 'handshake') {
        writeFileSync(
          front,
          `
          import { readFileSync, writeFileSync } from 'node:fs';
          import { createServer } from 'node:net';
          const config = JSON.parse(readFileSync(process.argv.at(-1)));
          const server = createServer(socket => {
            socket.once('data', () => writeFileSync(${JSON.stringify(ready)}, String(process.pid)));
          });
          process.stdin.resume().once('end', () => {
            writeFileSync(${JSON.stringify(stopped)}, String(process.pid));
            ${exits ? 'server.close();' : ''}
          });
          server.listen(0, config.bindAddress, () => {
            console.log(JSON.stringify({ kind: 'listening', port: server.address().port, pid: process.pid }));
          });
          setTimeout(() => process.exit(1), 40000).unref();
        `,
        );
      } else
        writeFileSync(
          helper === undefined ? front : join(helpers, helper),
          [
            '#!/usr/bin/env node',
            "import { writeFileSync } from 'node:fs';",
            "process.on('SIGTERM', () => {",
            `  writeFileSync(${JSON.stringify(stopped)}, String(process.pid));`,
            exits ? '  setTimeout(() => process.exit(0), 250);' : '',
            '});',
            `writeFileSync(${JSON.stringify(ready)},String(process.pid));`,
            'setTimeout(()=>undefined, 40000);',
          ].join('\n'),
          { mode: 0o700 },
        );
      const harness = spawnLifetimeHarness({
        evidence,
        scratch,
        ready,
        front,
        helpers: helper === undefined ? undefined : helpers,
        daemonEnvironment: {},
      });
      remember(harness.child.pid);
      const fronts = helper === 'kill' ? [await waitForPid(frontPid, harness.child)] : [];
      for (const pid of fronts) remember(pid);
      const pid = await waitForPid(ready, harness.child);
      remember(pid);
      const ended = new Promise<number | null>((resolve) => {
        harness.child.once('exit', resolve);
      });
      const start = performance.now();
      harness.child.kill('SIGTERM');
      expect(await ended).toBe(1);
      expect(performance.now() - start).toBeLessThan(19_000);
      expect(processRunning(pid)).toBe(!exits);
      expect(await waitForPid(stopped)).toBe(pid);
      const peer = passed('hold-steady');
      const summary = readJsonRecord(join(evidence, 'summary.json'));
      const manifest = readJsonRecord(join(evidence, 'manifest.json'));
      for (const report of [summary, manifest]) {
        expect(report.result).toBe('failed');
        if (exits) {
          expect(report.cleanup).toBe('released');
          expect(report.cleanupDetail).toBeUndefined();
          expect(report.leftRunning).toBeUndefined();
        } else {
          expect(report.leftRunning).toEqual([...fronts, pid]);
          expect(report.cleanup).toBe('unresolved-launch');
          expect(report.cleanupDetail).toEqual(matching.stringContaining(reason));
          if (helper === 'kill') expect(report.cleanupDetail).toContain('stop command');
          if (helper === undefined || helper === 'handshake')
            expect(report.cleanupDetail).toContain('cleanup deadline');
          else
            expect(report.cleanupDetail).toContain(
              `could not confirm exit of fake Coinbase helper process ${String(pid)}`,
            );
        }
      }
      const diagnostic = matching.objectContaining({
        status: 'failed',
        detail: matching.stringContaining(reason),
      });
      expect(manifest.invariants).toContainEqual(diagnostic);
      expect(summary.scenarios).toContainEqual(
        matching.objectContaining({ invariants: matching.arrayContaining([diagnostic]) }),
      );
      expect(summary.scenarios).toContainEqual({ name: 'hold', invariants: [peer] });
      expect(manifest.invariants).toContainEqual(peer);
      expect(readJsonRecord(join(evidence, 'hold.result.json')).invariants).toEqual([peer]);
      const mounts = productionScenarios.filter(
        ({ daemon }) => daemon.kind === 'production-entry-fake-coinbase',
      );
      expect(mounts.length).toBeGreaterThan(1);
      expect(mounts.filter(({ name }) => existsSync(join(scratch, name)))).toEqual(
        mounts.slice(0, 1),
      );
    },
  );

  it(
    'persists an unresolved restart before the termination deadline',
    { timeout: 35_000 },
    async () => {
      const evidence = temporaryDirectory();
      const ready = join(evidence, 'ready');
      const signals = join(evidence, 'signals');
      const harness = spawnLifetimeHarness({
        evidence,
        scratch: temporaryDirectory(),
        ready,
        restart: true,
        daemonEnvironment: {
          STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signals,
          STENDAR_VERIFY_IGNORE_SIGTERM: '1',
        },
      });
      remember(harness.child.pid);
      const pid = await waitForPid(ready, harness.child);
      remember(pid);
      await expect.poll(() => existsSync(signals), { timeout: 5000 }).toBe(true);
      const ended = new Promise<number | null>((resolve) => {
        harness.child.once('exit', resolve);
      });
      const start = performance.now();
      harness.child.kill('SIGTERM');
      expect(await ended).not.toBeNull();
      expect(performance.now() - start).toBeLessThan(19_000);
      expect(readFileSync(signals, 'utf8').trim().split('\n')).toEqual(['SIGTERM ' + String(pid)]);
      for (const file of ['summary.json', 'manifest.json']) {
        expect(readJsonRecord(join(evidence, file))).toMatchObject({
          result: 'failed',
          cleanup: 'left-running',
          leftRunning: [pid],
          runtime: { daemonPid: pid },
        });
      }
      expect(processRunning(pid)).toBe(true);
    },
  );

  it.for(['terminal', 'mcp'] as const)(
    'waits for the detached %s during cancellation',
    { timeout: 30_000 },
    async (driver, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: driver !== 'terminal' || scriptAvailable,
        reason: scriptReason,
      });
      const scratch = temporaryDirectory();
      const evidence = temporaryDirectory();
      const ready = join(scratch, 'child');
      const pidFile = join(scratch, 'daemon.pid');
      const harness = spawnLifetimeHarness({
        evidence,
        scratch,
        ready,
        driver,
        daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: pidFile },
      });
      remember(harness.child.pid);
      await waitForHarnessSteadyState(harness, ready);
      const pids = [readPid(ready), readPid(ready + '.parent'), readPid(pidFile)];
      for (const pid of pids) remember(pid);
      const exit = new Promise<number | null>((resolve) => {
        harness.child.once('exit', resolve);
      });
      harness.child.kill('SIGTERM');
      expect(await exit).not.toBeNull();
      expect(pids.filter((pid) => processRunning(pid))).toEqual([]);
      for (const name of ['summary', 'manifest'])
        expect(readJsonRecord(join(evidence, name + '.json')).cleanup).toBe('released');
      const settled = evidenceText(evidence);
      await wait(100);
      expect(evidenceText(evidence)).toBe(settled);
    },
  );

  it('releases the daemon when the runner receives SIGTERM', { timeout: 30_000 }, async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const signalLog = join(evidence, 'signals.log');
    const ready = join(evidence, 'ready');
    const harness = spawnLifetimeHarness({
      evidence,
      scratch,
      ready,
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
      },
    });
    remember(harness.child.pid);
    await waitForHarnessSteadyState(harness, ready);
    const daemonPid = readPid(pidFile);
    remember(daemonPid);
    harness.child.kill('SIGTERM');
    const termExit = await new Promise<number | null>((resolve) => {
      harness.child.once('exit', resolve);
    });
    expect(termExit).not.toBeNull();
    expect(readFileSync(signalLog, 'utf8')).toContain(`SIGTERM ${daemonPid}`);
    expect(processRunning(daemonPid)).toBe(false);
  });

  it(
    'waits past the default cleanup limit for a daemon that takes longer to stop after the runner receives SIGTERM',
    { timeout: 40_000 },
    async () => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const pidFile = join(evidence, 'daemon.pid');
      const signalLog = join(evidence, 'signals.log');
      const ready = join(evidence, 'ready');
      const harness = spawnLifetimeHarness({
        evidence,
        scratch,
        ready,
        daemonEnvironment: {
          STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
          STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
          STENDAR_VERIFY_SIGTERM_EXIT_DELAY_MS: String(slowDaemonStopMs),
        },
      });
      remember(harness.child.pid);
      await waitForHarnessSteadyState(harness, ready);
      const daemonPid = readPid(pidFile);
      remember(daemonPid);
      harness.child.kill('SIGTERM');
      const termExit = await new Promise<number | null>((resolve) => {
        harness.child.once('exit', resolve);
      });

      expect({
        daemonAlive: processRunning(daemonPid),
        signalled: readFileSync(signalLog, 'utf8').includes(`SIGTERM ${daemonPid}`),
        exited: termExit !== null,
      }).toEqual({ daemonAlive: false, signalled: true, exited: true });
    },
  );

  it(
    'releases the detached daemon when the runner terminal hangs up',
    { timeout: 30_000 },
    async () => {
      const evidence = temporaryDirectory();
      const scratch = temporaryDirectory();
      const pidFile = join(evidence, 'daemon.pid');
      const signalLog = join(evidence, 'signals.log');
      const ready = join(evidence, 'ready');
      const harness = spawnLifetimeHarness({
        evidence,
        scratch,
        ready,
        daemonEnvironment: {
          STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
          STENDAR_VERIFY_DAEMON_SIGNAL_LOG: signalLog,
        },
      });
      remember(harness.child.pid);
      await waitForHarnessSteadyState(harness, ready);
      const daemonPid = readPid(pidFile);
      remember(daemonPid);
      harness.child.kill('SIGHUP');
      const hangupExit = await new Promise<number | null>((resolve) => {
        harness.child.once('exit', resolve);
      });
      expect(hangupExit).not.toBeNull();
      expect(existsSync(signalLog) ? readFileSync(signalLog, 'utf8') : '').toContain(
        `SIGTERM ${daemonPid}`,
      );
      expect(processRunning(daemonPid)).toBe(false);
    },
  );

  it('reaches runner steady state when daemon listen is delayed', { timeout: 30_000 }, async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const ready = join(evidence, 'ready');
    const listenFile = join(evidence, 'listen');
    writeFileSync(listenFile, '1');
    const harness = spawnLifetimeHarness({
      evidence,
      scratch,
      ready,
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_LISTEN_FILE: listenFile,
        STENDAR_VERIFY_LISTEN_DELAY_MS: String(delayedListenMs),
      },
    });
    remember(harness.child.pid);
    await waitForHarnessSteadyState(harness, ready);
    const daemonPid = readPid(pidFile);
    remember(daemonPid);
    expect(existsSync(ready)).toBe(true);
    expect(processRunning(daemonPid)).toBe(true);
  });

  it(
    'does not signal a daemon after the runner is stopped with SIGKILL',
    { timeout: 30_000 },
    async () => {
      const killedEvidence = temporaryDirectory();
      const killedScratch = temporaryDirectory();
      const killedPid = join(killedEvidence, 'daemon.pid');
      const killedLog = join(killedEvidence, 'signals.log');
      const killedReady = join(killedEvidence, 'ready');
      const killed = spawnLifetimeHarness({
        evidence: killedEvidence,
        scratch: killedScratch,
        ready: killedReady,
        daemonEnvironment: {
          STENDAR_VERIFY_DAEMON_PID_FILE: killedPid,
          STENDAR_VERIFY_DAEMON_SIGNAL_LOG: killedLog,
        },
      });
      remember(killed.child.pid);
      await waitForHarnessSteadyState(killed, killedReady);
      const orphanPid = readPid(killedPid);
      remember(orphanPid);
      killed.child.kill('SIGKILL');
      await new Promise((resolve) => {
        killed.child.once('exit', resolve);
      });
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      expect(existsSync(killedLog)).toBe(false);
      expect(processRunning(orphanPid)).toBe(true);
      const followUp = temporaryDirectory();
      const followScratch = temporaryDirectory();
      const followPid = join(followUp, 'daemon.pid');
      const follow = await runVerifier({
        ...baseInput(packageRoot, followUp, followScratch),
        scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
        daemonEnvironment: { STENDAR_VERIFY_DAEMON_PID_FILE: followPid },
      });
      remember(readPid(followPid));
      expect(follow.exitCode).toBe(0);
      expect(follow.summary.runtime.daemonPid).not.toBe(orphanPid);
      expect(existsSync(killedLog)).toBe(false);
      expect(processRunning(orphanPid)).toBe(true);
    },
  );
});

describe('verify-stendar runner process exit', () => {
  async function exitCodeFor(
    input: ReturnType<typeof baseInput> & Record<string, unknown>,
  ): Promise<number | null> {
    const child = spawn(process.execPath, [join(packageRoot, 'tests', 'exit-harness.ts')], {
      cwd: packageRoot,
      env: {
        ...inheritedProcessEnvironment(),
        STENDAR_VERIFY_HARNESS_INPUT: JSON.stringify(input),
      },
    });
    remember(child.pid);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(null);
      }, 8_000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  it('exits while a daemon with a mismatched startup nonce is still running', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const code = await exitCodeFor({
      ...baseInput(packageRoot, evidence, scratch),
      startupTimeoutMs: neverMatchedStartupTimeoutMs,
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_HEALTH_NONCE: 'wrong-nonce',
      },
    });
    const daemonPid = readPid(pidFile);
    remember(daemonPid);
    expect(code).toBe(1);
    expect(processRunning(daemonPid)).toBe(true);
  });

  it('exits while a daemon that ignores SIGTERM is still running', async () => {
    const evidence = temporaryDirectory();
    const scratch = temporaryDirectory();
    const pidFile = join(evidence, 'daemon.pid');
    const code = await exitCodeFor({
      ...baseInput(packageRoot, evidence, scratch),
      shutdownTimeoutMs: 200,
      scenarios: [scenario('alpha', ['alpha-ready'], async () => [passed('alpha-ready')])],
      daemonEnvironment: {
        STENDAR_VERIFY_DAEMON_PID_FILE: pidFile,
        STENDAR_VERIFY_IGNORE_SIGTERM: '1',
      },
    });
    const daemonPid = readPid(pidFile);
    remember(daemonPid);
    expect(code).toBe(1);
    expect(processRunning(daemonPid)).toBe(true);
  });
});

describe('verify-stendar shell preparation', () => {
  it('keeps the helper executable', () => {
    const helper = join(
      packageRoot,
      '../../.agents/skills/verify-stendar/helpers/verify-stendar.sh',
    );
    const stat = spawnSync('test', ['-x', helper]);
    expect(stat.status).toBe(0);
  });
});
