import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import {
  daemonLockPath,
  readProcessStartTime,
  writeEnrollmentClient,
} from '@stendar/client-protocol/installation';
import {
  DaemonHold,
  UserInstallation,
  type RecordedChange,
} from '@stendar/client-protocol/no-daemon';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliPackage from '../package.json' with { type: 'json' };
import { interruptedBefore, type StepSource } from '../../../tests/between-steps.js';
import {
  prepareDaemonAdmission,
  startRecordedDaemon,
  stopLaunchedDaemon,
  stopRecordedDaemon,
  unlockRecordedDaemon,
} from '../src/integration/daemon-launch.js';
import { nextAfterUnlock, occupiedCommandMessage } from '../src/integration/daemon-occupied.js';
import { reportedUnlockFailure } from '../src/integration/unlock-failure.js';
import { defaultHostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { failing } from './failing-call.js';
import {
  fakeSystem,
  fixturePassphrase,
  installedSystem,
  leaveLockMarker,
  leavesItsMarker,
  lockedSystem,
  run as runOnSystem,
  setUpSystem,
  systemctlFaults,
  unpackedRelease,
  type FakeSystem,
} from './fake-system.js';
import { codesOf, diagnosticCodes } from './diagnostic-codes.js';
import { compileDiagnostics } from './type-probe.js';
import { standInDaemon, type StandIn } from './stand-in-daemon.js';
import { expectRecordIsTrue, expectReportIsTrue, treeOf, type Computer } from './told-changes.js';
import { releaseSourceAt } from './unpacked-release.js';

const steadyLock =
  'Find the program that removes or replaces that file, or that ends stendar commands, and stop it';

const changes: StepSource = {
  owner: fs,
  methods: ['lstatSync', 'renameSync', 'mkdirSync', 'rmSync'],
};
const ownSteps: readonly StepSource[] = [
  changes,
  { owner: fs, methods: ['openSync'] },
  { owner: DatabaseSync.prototype, methods: ['exec', 'close'] },
];

const holds: DaemonHold<unknown>[] = [];

const watchHolds = (): void => {
  const { onInstallation, onService } = DaemonHold;
  vi.spyOn(DaemonHold, 'onInstallation').mockImplementation((question) => {
    const hold = onInstallation.call(DaemonHold, question);
    holds.push(hold);
    return hold;
  });
  vi.spyOn(DaemonHold, 'onService').mockImplementation((question) => {
    const hold = onService.call(DaemonHold, question);
    holds.push(hold);
    return hold;
  });
};

afterEach(() => {
  vi.restoreAllMocks();
});

const recorded = (): readonly RecordedChange[] => holds.flatMap(({ made }) => made.entries);

const lockDirectory = (stateDirectory: string): string | undefined => {
  const moved = recorded().flatMap(({ change }) =>
    change.kind === 'moved-aside' && change.from === stateDirectory ? [change.to] : [],
  );
  return [stateDirectory, ...moved].find((directory) => existsSync(directory));
};

const replaceLock = (stateDirectory: string): boolean => {
  const directory = lockDirectory(stateDirectory);
  if (directory === undefined) return false;
  const file = daemonLockPath(directory);
  writeFileSync(`${file}.new`, '', { mode: 0o600 });
  renameSync(`${file}.new`, file);
  return true;
};

interface Told {
  readonly works: boolean;
  readonly sentence: string;
  readonly relocked?: unknown;
}

interface Attempt extends Computer {
  readonly steps: readonly StepSource[];
  readonly loses?: () => boolean;
  readonly unlocksAfterTakingAgain?: () => number;
  readonly system?: FakeSystem;
  readonly work: () => Promise<Told>;
}

type Prepare = (patience: number) => Promise<Attempt>;

const works: Told = { works: true, sentence: '' };

const toldBy = (outcome: {
  readonly code: number;
  readonly stderr: string;
  readonly result?: Readonly<Record<string, unknown>> | undefined;
}): Told => ({
  works: outcome.code === 0,
  sentence: outcome.stderr,
  relocked: outcome.result?.relocked,
});

const expectRelockedIsTrue = ({ relocked }: Told, { service, launched }: Computer): void => {
  if (relocked === undefined) return;
  expect(relocked).toBe(service === undefined ? !launched().every(hasEnded) : service().locked);
};

const userInstallation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-lost-lock-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const stateDirectory = path.join(root, '.local', 'state', 'stendar');
  const configDirectory = path.join(root, '.config', 'stendar');
  const socketPath = path.join(stateDirectory, 'ipc', 'runtime.sock');
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const place = UserInstallation.of({
    profile: 'same-user',
    configDirectory,
    stateDirectory,
    socketPath,
  });
  if (place === undefined) throw new Error('the test installation belongs to this user');
  writeEnrollmentClient(configDirectory, {
    version: 'enrollment-client.v1',
    attemptId: 'enr_lost_lock',
    receipt: { kind: 'enrolled' },
  });
  return {
    root,
    stateDirectory,
    configDirectory,
    place,
    marker: path.join(stateDirectory, 'ipc', 'runtime-locked'),
    env: {
      HOME: root,
      PATH: '/usr/bin:/bin',
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
    } satisfies NodeJS.ProcessEnv,
  };
};

const passphrase = Effect.sync(() => ({
  kind: 'unlock' as const,
  bytes: Buffer.from('lost-lock-unlock-passphrase'),
}));

const running = async (stateDirectory: string, behaviour: StandIn = {}) => {
  const daemon = standInDaemon(behaviour);
  const { child, startup } = await Effect.runPromise(daemon.spawnDaemon({ stateDirectory }));
  expect(await Effect.runPromise(startup)).toEqual({ kind: 'started' });
  return child;
};

const hasEnded = ({ pid }: ChildProcess): boolean =>
  pid === undefined || readProcessStartTime(pid) === undefined;

const admission = JSON.stringify({
  version: 'enrollment-admission.v1',
  kind: 'admitted',
  attemptId: 'attempt-1',
});

const noCommands = (): readonly [] => [];

const userCommand = async (
  installed: ReturnType<typeof userInstallation>,
  argv: readonly string[],
  release?: ReturnType<typeof unpackedRelease>,
) => {
  let stderr = '';
  const code = await runIntegrationArgv(argv, {
    stdin: Readable.from([]) as SecretInputStream,
    stdout: new Writable({ write: (_chunk, _encoding, done) => done() }),
    stderr: new Writable({
      write: (chunk, _encoding, done) => {
        stderr += String(chunk);
        done();
      },
    }),
    env: installed.env,
    platform: 'linux',
    stdinIsTTY: false,
    host: defaultHostFacts,
    nodeEngineRange: cliPackage.engines.node,
    ...(release === undefined ? {} : { release: releaseSourceAt(release) }),
  });
  return { code, stderr };
};

const stopOfSetupDaemon =
  (alreadyEnded: boolean): Prepare =>
  async (waitMilliseconds) => {
    const { root, stateDirectory, configDirectory, place } = userInstallation();
    const child = await running(stateDirectory);
    if (alreadyEnded) {
      const ended = once(child, 'exit');
      child.kill('SIGKILL');
      await ended;
    }
    return {
      root,
      stateDirectory,
      configDirectory,
      target: child,
      targetHadEnded: alreadyEnded,
      steps: ownSteps,
      loses: () => hasEnded(child),
      launched: () => [],
      commands: noCommands,
      work: async () => {
        const stopped = await Effect.runPromise(
          stopLaunchedDaemon({
            stateDirectory,
            child,
            hold: DaemonHold.onInstallation({ installation: place, host: defaultHostFacts }),
            recordsStop: true,
            waitMilliseconds,
          }),
        );
        if (stopped.kind === 'stopped' || stopped.kind === 'not-running') return works;
        if (stopped.kind !== 'occupied') throw new Error(`the stop ended as ${stopped.kind}`);
        return {
          works: false,
          sentence: occupiedCommandMessage({
            answer: stopped,
            command: 'stop',
            again: 'stop it again',
            platform: 'linux',
          }),
        };
      },
    };
  };

const userCommands: Readonly<Record<string, Prepare>> = {
  'daemon start': async () => {
    const { root, stateDirectory, configDirectory, env } = userInstallation();
    const daemon = standInDaemon();
    return {
      root,
      stateDirectory,
      configDirectory,
      steps: ownSteps,
      launched: () => daemon.children,
      commands: noCommands,
      work: async () => {
        const started = await Effect.runPromise(
          startRecordedDaemon({
            platform: 'linux',
            env,
            host: defaultHostFacts,
            readUnlockPassphrase: passphrase,
            dependencies: { spawnDaemon: daemon.spawnDaemon },
          }),
        );
        if (started.kind === 'started') return works;
        if (started.kind !== 'occupied') throw new Error(`the start ended as ${started.kind}`);
        return {
          works: false,
          sentence: occupiedCommandMessage({
            answer: started,
            command: 'start',
            again: 'start it again',
            platform: 'linux',
          }),
        };
      },
    };
  },
  'daemon stop': async (waitMilliseconds) => {
    const { root, stateDirectory, configDirectory, place } = userInstallation();
    const target = await running(stateDirectory);
    return {
      root,
      stateDirectory,
      configDirectory,
      target,
      steps: ownSteps,
      loses: () => hasEnded(target),
      launched: () => [],
      commands: noCommands,
      work: async () => {
        const stopped = await Effect.runPromise(
          stopRecordedDaemon({ installation: place, host: defaultHostFacts, waitMilliseconds }),
        );
        if (stopped.kind === 'stopped') return works;
        if (stopped.kind !== 'occupied') throw new Error(`the stop ended as ${stopped.kind}`);
        return {
          works: false,
          sentence: occupiedCommandMessage({
            answer: stopped,
            command: 'stop',
            again: 'stop it again',
            platform: 'linux',
          }),
        };
      },
    };
  },
  'daemon unlock': async () => {
    const { root, stateDirectory, configDirectory, env, marker } = userInstallation();
    const target = await running(stateDirectory, { says: 'locked', marker });
    const daemon = standInDaemon();
    return {
      root,
      stateDirectory,
      configDirectory,
      target,
      steps: ownSteps,
      loses: () => hasEnded(target),
      unlocksAfterTakingAgain: () => daemon.passphrases.length,
      launched: () => daemon.children,
      commands: noCommands,
      work: async () => {
        const unlocked = await Effect.runPromise(
          unlockRecordedDaemon({
            platform: 'linux',
            env,
            host: defaultHostFacts,
            readUnlockPassphrase: passphrase,
            dependencies: {
              spawnDaemon: daemon.spawnDaemon,
              spawnLockedDaemon: daemon.spawnDaemon,
            },
          }),
        );
        if (unlocked.kind === 'unlocked') return works;
        if (unlocked.kind === 'unlock-failed') {
          const { message, result } = reportedUnlockFailure(unlocked, 'linux');
          return { works: false, sentence: message, relocked: result.relocked };
        }
        if (unlocked.kind !== 'occupied') throw new Error(`the unlock ended as ${unlocked.kind}`);
        return {
          works: false,
          sentence: occupiedCommandMessage({
            answer: unlocked,
            command: 'unlock',
            again: `run stendar ${nextAfterUnlock(unlocked, 'linux')}`,
            platform: 'linux',
          }),
        };
      },
    };
  },
  setup: async () => {
    const { root, stateDirectory, configDirectory, env } = userInstallation();
    const daemon = standInDaemon({ admission });
    return {
      root,
      stateDirectory,
      configDirectory,
      steps: ownSteps,
      launched: () => daemon.children,
      commands: noCommands,
      work: async () => {
        const prepared = await Effect.runPromise(
          prepareDaemonAdmission({
            platform: 'linux',
            env,
            host: defaultHostFacts,
            readUnlockPassphrase: passphrase,
            publicKey: new Uint8Array(32),
            recordRelease: () => undefined,
            dependencies: { spawnDaemon: daemon.spawnDaemon },
          }),
        );
        if (prepared.admission.kind === 'admitted') return works;
        if (prepared.admission.kind !== 'occupied') {
          throw new Error(`the setup ended as ${prepared.admission.kind}`);
        }
        return {
          works: false,
          sentence: occupiedCommandMessage({
            answer: prepared.admission,
            command: 'setup',
            again: 'run setup again',
            platform: 'linux',
          }),
        };
      },
    };
  },
  'the stop of the daemon that setup started': stopOfSetupDaemon(false),
  'the stop of a daemon that setup started and that already ended': stopOfSetupDaemon(true),
  ...Object.fromEntries(
    (
      [
        { argv: ['install'], installedBefore: false },
        { argv: ['install', '--set-aside-old-data'], installedBefore: false },
        { argv: ['uninstall'], installedBefore: true },
      ] as const
    ).map(({ argv, installedBefore }): readonly [string, Prepare] => [
      argv.join(' '),
      async () => {
        const installed = userInstallation();
        const release = unpackedRelease(installed.root, 1);
        if (installedBefore) {
          expect(await userCommand(installed, ['install'], release)).toMatchObject({ code: 0 });
        }
        return {
          root: installed.root,
          stateDirectory: installed.stateDirectory,
          configDirectory: installed.configDirectory,
          steps: ownSteps,
          launched: () => [],
          commands: noCommands,
          work: async () => toldBy(await userCommand(installed, argv, release)),
        };
      },
    ]),
  ),
};

const onService = (system: FakeSystem, work: () => Promise<Told>): Attempt => {
  const {
    stateDirectory,
    configDirectory,
    credentialDirectory,
    runtimeDirectory,
    programDirectory,
  } = system.paths;
  const earlier = system.commands.length;
  return {
    system,
    root: path.resolve(system.paths.programDirectory, '../..'),
    stateDirectory,
    configDirectory,
    credentialDirectory,
    runtimeDirectory,
    programDirectory,
    steps: [changes],
    work,
    launched: () => [],
    commands: () => system.commands.slice(earlier),
    service: () => ({
      state: system.service,
      locked: system.service === 'active' && existsSync(system.paths.lockMarkerPath),
    }),
  };
};

const startOfService =
  (systemOf: () => FakeSystem): Prepare =>
  async () => {
    const system = systemOf();
    return onService(system, async () =>
      toldBy(await runOnSystem(['daemon', 'start'], { system })),
    );
  };

const unlockOfService =
  (systemOf: () => Promise<FakeSystem>): Prepare =>
  async () => {
    const system = await systemOf();
    system.starts = (credential) => (credential === undefined ? 'locked' : 'ready later');
    return {
      ...onService(system, async () =>
        toldBy(await runOnSystem(['daemon', 'unlock'], { system, typed: [fixturePassphrase] })),
      ),
      loses: () => system.service !== 'active',
      unlocksAfterTakingAgain: () =>
        system.credentialsAtStart.filter((credential) => credential !== undefined).length,
    };
  };

const serviceCommands: Readonly<Record<string, Prepare>> = {
  'sudo daemon start': startOfService(installedSystem),
  'sudo daemon start, beside a leftover lock marker': startOfService(() => {
    const system = installedSystem();
    leaveLockMarker(system);
    return system;
  }),
  'sudo daemon stop': async (settleMilliseconds) => {
    const system = installedSystem();
    const patient = { ...system, host: { ...system.host, settleMilliseconds } };
    return onService(system, async () =>
      toldBy(await runOnSystem(['daemon', 'stop'], { system: patient })),
    );
  },
  'sudo daemon unlock': unlockOfService(lockedSystem),
  'sudo daemon unlock, beside a leftover lock marker': unlockOfService(async () =>
    leavesItsMarker(await lockedSystem()),
  ),
  'sudo setup --system': async (exitWaitMs) => {
    const system = installedSystem();
    const daemons: ChildProcess[] = [];
    return {
      ...onService(system, async () => {
        const setup = setUpSystem(system, {
          exitWaitMs,
          afterCeremony: (daemon) => daemons.push(daemon),
        });
        const code = await setup.finished;
        return toldBy({ code, stderr: setup.stderr() });
      }),
      launched: () => daemons,
    };
  },
  'sudo install --system': async () => {
    const system = fakeSystem();
    const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
    return onService(system, async () =>
      toldBy(await runOnSystem(['install', '--system'], { system, release })),
    );
  },
  'sudo uninstall --system': async () => {
    const system = fakeSystem();
    const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
    expect(await runOnSystem(['install', '--system'], { system, release })).toMatchObject({
      code: 0,
    });
    system.installed = true;
    return onService(system, async () =>
      toldBy(await runOnSystem(['uninstall', '--system'], { system })),
    );
  },
};

const isLoss = ({ works: finished, sentence }: Told): boolean =>
  !finished &&
  sentence.includes('Stendar could not rely on the daemon lock ') &&
  sentence.includes(steadyLock) &&
  !/^\s+at /mu.test(sentence);

const attempted = async (prepare: Prepare, step: number | 'each', patience: number) => {
  const attempt = await prepare(patience);
  holds.length = 0;
  watchHolds();
  const before = treeOf(attempt.root);
  let replaced = 0;
  let recordedAtLoss: readonly RecordedChange[] = [];
  const { step: reached, outcome } = await interruptedBefore({
    step,
    sources: attempt.steps,
    interrupt: () => {
      if (!(attempt.loses?.() ?? true) || !replaceLock(attempt.stateDirectory)) return;
      replaced += 1;
      recordedAtLoss = recorded();
    },
    work: attempt.work,
  });
  vi.restoreAllMocks();
  const facts = {
    computer: attempt,
    entries: recorded(),
    before,
    after: treeOf(attempt.root),
  };
  expectRecordIsTrue(facts);
  expectRelockedIsTrue(outcome, attempt);
  if (!outcome.works) {
    expectReportIsTrue({ ...facts, lost: replaced > 0, report: outcome.sentence });
    if (attempt.unlocksAfterTakingAgain === undefined) {
      expect(facts.entries.map(({ change }) => change)).toEqual(
        recordedAtLoss.map(({ change }) => change),
      );
    } else expect(attempt.unlocksAfterTakingAgain()).toBe(0);
  }
  return { reached, replaced, outcome, attempt };
};

const atEveryStep = async (prepare: Prepare) => {
  const seen: Omit<Awaited<ReturnType<typeof attempted>>, 'attempt'>[] = [];
  for (let step = 1; ; step += 1) {
    const { attempt: _attempt, ...result } = await attempted(prepare, step, 10_000);
    if (result.reached === undefined) return seen;
    seen.push(result);
  }
};

const waitsOut = new Set([
  'daemon stop',
  'the stop of the daemon that setup started',
  'the stop of a daemon that setup started and that already ended',
  'sudo daemon stop',
]);

describe.each(Object.entries({ ...userCommands, ...serviceCommands }))('%s', (name, prepare) => {
  it(
    'works or gives the one answer of a lost lock, and tells what the record and the files show, when the lock file is replaced before any step',
    { timeout: 300_000 },
    async () => {
      const seen = await atEveryStep(prepare);
      const lost = seen.filter(({ outcome }) => isLoss(outcome));

      expect(seen.filter(({ outcome }) => !outcome.works && !isLoss(outcome))).toEqual([]);
      expect(seen.some(({ replaced }) => replaced === 1)).toBe(true);
      expect(lost.every(({ replaced }) => replaced === 1)).toBe(true);
      expect(lost.length > 0).toBe(!waitsOut.has(name));
    },
  );

  it('gives that answer and launches nothing when the lock file is replaced before each step', async () => {
    const { outcome, attempt, replaced } = await attempted(prepare, 'each', 500);

    expect(replaced).toBeGreaterThan(0);
    expect(outcome).toSatisfy(isLoss);
    expect(attempt.launched()).toEqual([]);
    expect(attempt.commands().filter(({ line }) => line.startsWith('systemctl start '))).toEqual(
      [],
    );
  }, 30_000);
});

describe('daemon unlock, when a daemon does not start', () => {
  const broken = () => Effect.fail(new Error('the launch broke for this test'));

  it.each([
    { unlocked: 'refuses', locked: 'starts' },
    { unlocked: 'refuses', locked: 'refuses' },
    { unlocked: 'refuses', locked: 'breaks' },
    { unlocked: 'breaks', locked: 'starts' },
    { unlocked: 'breaks', locked: 'refuses' },
    { unlocked: 'breaks', locked: 'breaks' },
  ] as const)(
    'tells what the record and the processes show when the unlocked one $unlocked and the locked one $locked',
    async ({ unlocked, locked }) => {
      const { root, stateDirectory, configDirectory, env, marker } = userInstallation();
      const target = await running(stateDirectory, { says: 'locked', marker });
      const refusing = standInDaemon({
        says: 'unlock_passphrase_rejected',
        exits: 'after-saying',
      });
      const starting = standInDaemon({ says: 'locked', marker });
      let brokenLaunches = 0;
      const launchThat = {
        refuses: refusing.spawnDaemon,
        starts: starting.spawnDaemon,
        breaks: () =>
          Effect.suspend(() => {
            brokenLaunches += 1;
            return broken();
          }),
      };
      const computer: Computer = {
        root,
        stateDirectory,
        configDirectory,
        target,
        launched: () => [...refusing.children, ...starting.children],
        brokenLaunches: () => brokenLaunches,
        commands: noCommands,
      };
      holds.length = 0;
      watchHolds();
      const before = treeOf(root);

      const result = await Effect.runPromise(
        unlockRecordedDaemon({
          platform: 'linux',
          env,
          host: defaultHostFacts,
          readUnlockPassphrase: passphrase,
          dependencies: {
            spawnDaemon: launchThat[unlocked],
            spawnLockedDaemon: launchThat[locked],
          },
        }),
      );
      vi.restoreAllMocks();

      if (result.kind !== 'unlock-failed') throw new Error(`the unlock ended as ${result.kind}`);
      const told = { computer, entries: recorded(), before, after: treeOf(root) };
      expectRecordIsTrue(told);
      const { message, result: reported } = reportedUnlockFailure(result, 'linux');
      expectRelockedIsTrue(
        { works: false, sentence: message, relocked: reported.relocked },
        computer,
      );
      expectReportIsTrue({ ...told, lost: false, report: message });
      expect(message.includes('It runs locked.')).toBe(locked === 'starts');
    },
  );
});

const serviceShould: Readonly<Record<string, 'active' | 'inactive'>> = {
  'sudo daemon start': 'active',
  'sudo daemon start, beside a leftover lock marker': 'active',
  'sudo daemon stop': 'inactive',
  'sudo daemon unlock': 'active',
  'sudo daemon unlock, beside a leftover lock marker': 'active',
  'sudo setup --system': 'active',
  'sudo uninstall --system': 'inactive',
};

const serviceAttempt = async (
  name: string,
  prepare: Prepare,
  fault?: { readonly verb: string; readonly kind: (typeof systemctlFaults)[number] },
) => {
  const attempt = await prepare(500);
  const { system } = attempt;
  if (system === undefined) throw new Error('the command does not use the service');
  if (serviceShould[name] === 'inactive') await system.begin();
  if (fault !== undefined) {
    system.systemctl = (line) =>
      line.startsWith(`systemctl ${fault.verb}`) ? fault.kind : undefined;
  }
  holds.length = 0;
  watchHolds();
  const before = treeOf(attempt.root);
  const outcome = await attempt.work();
  vi.restoreAllMocks();
  const told = { computer: attempt, entries: recorded(), before, after: treeOf(attempt.root) };
  expectRecordIsTrue(told);
  expectRelockedIsTrue(outcome, attempt);
  if (!outcome.works) expectReportIsTrue({ ...told, lost: false, report: outcome.sentence });
  const { state, locked } = attempt.service?.() ?? { state: system.service, locked: false };
  return { attempt, outcome, state: locked ? 'locked' : state };
};

const verbsOf = ({ commands }: Attempt): readonly string[] => [
  ...new Set(
    commands().flatMap(({ line }) => {
      const verb = /^systemctl ([a-z][a-z-]+)/u.exec(line)?.[1];
      return verb === undefined || verb === 'is-active' ? [] : [verb];
    }),
  ),
];

describe.each(Object.entries(serviceCommands))('%s, when systemctl fails', (name, prepare) => {
  it.each(systemctlFaults)(
    'works or tells what the record and the service show, when any one call of it %s',
    { timeout: 300_000 },
    async (kind) => {
      const { attempt, outcome: untouched } = await serviceAttempt(name, prepare);
      const verbs = verbsOf(attempt);

      expect(untouched.works).toBe(true);
      expect(verbs.length).toBeGreaterThan(0);
      for (const verb of verbs) {
        const { outcome, state } = await serviceAttempt(name, prepare, { verb, kind });
        const reached = state === (serviceShould[name] ?? state);
        expect({ verb, works: outcome.works, said: outcome.sentence }).toEqual({
          verb,
          works: reached,
          said: outcome.sentence,
        });
      }
    },
  );
});

describe.each([
  { name: 'sudo daemon start', prepare: startOfService(installedSystem) },
  { name: 'sudo daemon unlock', prepare: unlockOfService(lockedSystem) },
])('$name, beside a lock marker that an earlier daemon left', ({ name, prepare }) => {
  const besideMarker =
    (then: (system: FakeSystem) => void): Prepare =>
    async (patience) => {
      const attempt = await prepare(patience);
      const { system } = attempt;
      if (system === undefined) throw new Error('the command does not use the service');
      leavesItsMarker(system);
      then(system);
      return attempt;
    };

  it('tells what the record and the marker show when the marker cannot be removed', async () => {
    const { outcome, attempt } = await serviceAttempt(name, async (patience) => ({
      ...(await besideMarker((system) => {
        system.starts = () => 'locked';
        failing('rmSync', 'EPERM', (entry) => entry === system.paths.lockMarkerPath);
      })(patience)),
      leftoverMarkerStays: true,
    }));

    expect(outcome.works).toBe(false);
    expect(outcome.sentence).toContain('Stendar cannot tell whether the service runs locked: ');
    expect(recorded().filter(({ change }) => change.kind === 'lock-marker')).toEqual([
      { change: { kind: 'lock-marker' }, outcome: 'unfinished' },
    ]);
    expect(attempt.commands().some(({ line }) => line.startsWith('systemctl start '))).toBe(true);
  });

  it('has a true record when it stops between the removal and the start', async () => {
    const attempt = await besideMarker((system) => {
      const { before } = system;
      system.before = async (line) => {
        await before(line);
        if (line.startsWith('systemctl start ')) throw new TypeError('the command stopped here');
      };
    })(500);
    holds.length = 0;
    watchHolds();
    const before = treeOf(attempt.root);

    await expect(attempt.work()).rejects.toThrow('the command stopped here');

    vi.restoreAllMocks();
    const entries = recorded();
    expect(entries.filter(({ change }) => change.kind === 'lock-marker')).toEqual([
      { change: { kind: 'lock-marker' }, outcome: 'done' },
    ]);
    expect(entries.at(-1)).toEqual({ change: { kind: 'service-start' }, outcome: 'unfinished' });
    expectRecordIsTrue({
      computer: attempt,
      entries: entries.slice(0, -1),
      before,
      after: treeOf(attempt.root),
    });
  });
});

const lockUses = compileDiagnostics(
  `import {
  DaemonHold, NoDaemon, UserInstallation,
  type DaemonPlace, type OccupiedInstallation, type WhileNoDaemonRuns,
} from '@stendar/client-protocol/no-daemon';
declare const answer: WhileNoDaemonRuns<OccupiedInstallation, string>;
declare const place: DaemonPlace;
declare const ownLock: { readonly release: () => Promise<void> };
declare const ownRecord: { readonly begin: () => void };`,
  {
    everyAnswer: `export const said = (): string => {
  if (answer.kind === 'done') return answer.value;
  switch (answer.occupied.kind) {
    case 'runs': return 'runs';
    case 'lock-held': case 'lock-unreadable': return 'lock';
    case 'socket-answers': case 'socket-unsettled': return 'socket';
    case 'lock-lost': return 'lost';
  }
};`,
    withoutTheLoss: `export const said = (): string => {
  if (answer.kind === 'done') return answer.value;
  switch (answer.occupied.kind) {
    case 'runs': return 'runs';
    case 'lock-held': case 'lock-unreadable': return 'lock';
    case 'socket-answers': case 'socket-unsettled': return 'socket';
  }
};`,
    withoutAnyAnswer: `export const value: string = answer.value;`,
    ownHold: `export const held = new NoDaemon(place, ownLock, ownRecord);`,
    ownQuestion: `export const hold = new DaemonHold(async () => ({ kind: 'free' }));`,
    rawLayout: `export const installation: UserInstallation = place;`,
    rawLock: `import { takeDaemonLock } from '@stendar/client-protocol/no-daemon';
export const lock = takeDaemonLock('/state');`,
    rawCommand: `import type { SystemHost } from './system-install.js';
declare const host: SystemHost;
void host.computer.run('systemctl', ['stop', 'stendar.service']);`,
    askedToChange: `import type { SystemHost } from './system-install.js';
declare const host: SystemHost;
void host.computer.ask(['systemctl', 'stop', 'stendar.service']);`,
    asked: `import type { SystemHost } from './system-install.js';
declare const host: SystemHost;
void host.computer.ask(['systemctl', 'is-active', 'stendar.service']);`,
    unspentTurn: `import { spawnDaemonProcess } from './installation-changes.js';
export const child = spawnDaemonProcess({ spend: () => undefined }, { command: 'a', args: [] }, {});`,
    lossException: `import { DaemonLockLost } from '@stendar/client-protocol/installation';
export const lost = DaemonLockLost;`,
  },
);

describe('a command that uses the daemon lock', () => {
  it('compiles when it reads the value of finished work and every answer of work that did not finish', () => {
    expect(lockUses.everyAnswer).toStrictEqual([]);
  });

  it('does not compile when it leaves out the lost lock, or reads the value without the answer', () => {
    expect(codesOf(lockUses.withoutTheLoss)).toStrictEqual([diagnosticCodes.missingReturn]);
    expect(codesOf(lockUses.withoutAnyAnswer)).toStrictEqual([diagnosticCodes.missingProperty]);
  });

  it('can ask the system, and does not compile when it runs a command or starts a daemon by itself', () => {
    expect(lockUses.asked).toStrictEqual([]);
    expect(codesOf(lockUses.rawCommand)).toStrictEqual([diagnosticCodes.missingProperty]);
    expect(codesOf(lockUses.askedToChange)).toStrictEqual([diagnosticCodes.typeNotAssignable]);
    expect(codesOf(lockUses.unspentTurn)).toStrictEqual([diagnosticCodes.argumentNotAssignable]);
  });

  it('does not compile when it takes the lock, makes a hold or names an installation by itself', () => {
    expect(codesOf(lockUses.ownHold)).toStrictEqual([diagnosticCodes.argumentNotAssignable]);
    expect(codesOf(lockUses.ownQuestion)).toStrictEqual([diagnosticCodes.privateConstructor]);
    expect(codesOf(lockUses.rawLayout)).toStrictEqual([diagnosticCodes.propertyMissing]);
    expect(codesOf(lockUses.rawLock)).toStrictEqual([diagnosticCodes.unexportedMember]);
    expect(codesOf(lockUses.lossException)).toStrictEqual([diagnosticCodes.unexportedMember]);
  });
});
