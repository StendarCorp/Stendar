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
import { DaemonHold, UserInstallation } from '@stendar/client-protocol/no-daemon';
import { Effect } from 'effect';
import { describe, expect, it, onTestFinished } from 'vitest';
import cliPackage from '../package.json' with { type: 'json' };
import { interruptedBefore, type StepSource } from '../../../tests/between-steps.js';
import {
  prepareDaemonAdmission,
  startRecordedDaemon,
  stopLaunchedDaemon,
  stopRecordedDaemon,
  unlockRecordedDaemon,
} from '../src/integration/daemon-launch.js';
import { explainOccupied, type OccupiedDaemon } from '../src/integration/daemon-occupied.js';
import { defaultHostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import {
  fixturePassphrase,
  installedSystem,
  lockedSystem,
  run as runOnSystem,
  setUpSystem,
  startCalls,
  unpackedRelease,
  type FakeSystem,
} from './fake-system.js';
import { codesOf, diagnosticCodes } from './diagnostic-codes.js';
import { compileDiagnostics } from './type-probe.js';
import { standInDaemon, type StandIn } from './stand-in-daemon.js';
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

const replaceLock = (stateDirectory: string): void => {
  const file = daemonLockPath(stateDirectory);
  if (!existsSync(stateDirectory)) return;
  writeFileSync(`${file}.new`, '', { mode: 0o600 });
  renameSync(`${file}.new`, file);
};

type Ending = 'works' | 'lost' | { readonly unexpected: unknown };

interface Attempt {
  readonly stateDirectory: string;
  readonly steps: readonly StepSource[];
  readonly loses?: () => boolean;
  readonly work: () => Promise<Ending>;
  readonly launched: () => number;
}

type Prepare = (patience: number) => Promise<Attempt>;

const ofResult = (result: { readonly kind: string }, works: readonly string[]): Ending => {
  if (works.includes(result.kind)) return 'works';
  if (!('occupied' in result)) return { unexpected: result };
  const { occupied } = result as { readonly occupied: OccupiedDaemon };
  return occupied.kind === 'lock-lost' && explainOccupied(occupied, 'linux').step === steadyLock
    ? 'lost'
    : { unexpected: result };
};

const ofCommand = (outcome: {
  readonly code: number;
  readonly result?: Record<string, unknown> | undefined;
  readonly stderr: string;
}): Ending => {
  if (outcome.code === 0) return 'works';
  return outcome.stderr.includes('Stendar could not rely on the daemon lock ') &&
    outcome.stderr.includes(steadyLock) &&
    !/^\s+at /mu.test(outcome.stderr)
    ? 'lost'
    : { unexpected: outcome };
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
    const { stateDirectory, place } = userInstallation();
    const child = await running(stateDirectory);
    if (alreadyEnded) {
      const ended = once(child, 'exit');
      child.kill('SIGKILL');
      await ended;
    }
    return {
      stateDirectory,
      steps: ownSteps,
      loses: () => hasEnded(child),
      launched: () => 0,
      work: async () =>
        ofResult(
          await Effect.runPromise(
            stopLaunchedDaemon({
              stateDirectory,
              child,
              hold: DaemonHold.onInstallation({ installation: place, host: defaultHostFacts }),
              recordsStop: true,
              waitMilliseconds,
            }),
          ),
          ['stopped', 'not-running'],
        ),
    };
  };

const userCommands: Readonly<Record<string, Prepare>> = {
  'daemon start': async () => {
    const { stateDirectory, env } = userInstallation();
    const daemon = standInDaemon();
    return {
      stateDirectory,
      steps: ownSteps,
      launched: () => daemon.children.length,
      work: async () =>
        ofResult(
          await Effect.runPromise(
            startRecordedDaemon({
              platform: 'linux',
              env,
              host: defaultHostFacts,
              readUnlockPassphrase: passphrase,
              dependencies: { spawnDaemon: daemon.spawnDaemon },
            }),
          ),
          ['started'],
        ),
    };
  },
  'daemon stop': async (waitMilliseconds) => {
    const { stateDirectory, place } = userInstallation();
    const daemon = await running(stateDirectory);
    return {
      stateDirectory,
      steps: ownSteps,
      loses: () => hasEnded(daemon),
      launched: () => 0,
      work: async () =>
        ofResult(
          await Effect.runPromise(
            stopRecordedDaemon({
              installation: place,
              host: defaultHostFacts,
              waitMilliseconds,
            }),
          ),
          ['stopped'],
        ),
    };
  },
  'daemon unlock': async () => {
    const { stateDirectory, env, marker } = userInstallation();
    const locked = await running(stateDirectory, { says: 'locked', marker });
    const daemon = standInDaemon();
    return {
      stateDirectory,
      steps: ownSteps,
      loses: () => hasEnded(locked),
      launched: () => daemon.passphrases.length,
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
        return ofResult(unlocked.kind === 'unlock-failed' ? unlocked.failed : unlocked, [
          'unlocked',
        ]);
      },
    };
  },
  setup: async () => {
    const { stateDirectory, env } = userInstallation();
    const daemon = standInDaemon({ admission });
    return {
      stateDirectory,
      steps: ownSteps,
      launched: () => daemon.children.length,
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
        return ofResult(prepared.admission, ['admitted']);
      },
    };
  },
  'the stop of the daemon that setup started': stopOfSetupDaemon(false),
  'the stop of a daemon that setup started and that already ended': stopOfSetupDaemon(true),
  install: async () => {
    const installed = userInstallation();
    const release = unpackedRelease(installed.root, 1);
    return {
      stateDirectory: installed.stateDirectory,
      steps: ownSteps,
      launched: () => 0,
      work: async () => ofCommand(await userCommand(installed, ['install'], release)),
    };
  },
  uninstall: async () => {
    const installed = userInstallation();
    const release = unpackedRelease(installed.root, 1);
    expect(await userCommand(installed, ['install'], release)).toMatchObject({ code: 0 });
    return {
      stateDirectory: installed.stateDirectory,
      steps: ownSteps,
      launched: () => 0,
      work: async () => ofCommand(await userCommand(installed, ['uninstall'])),
    };
  },
};

const onService = (system: FakeSystem, work: () => Promise<Ending>): Attempt => ({
  stateDirectory: system.paths.stateDirectory,
  steps: [changes],
  work,
  launched: () => startCalls(system).length,
});

const serviceCommands: Readonly<Record<string, Prepare>> = {
  'sudo daemon start': async () => {
    const system = installedSystem();
    return onService(system, async () =>
      ofCommand(await runOnSystem(['daemon', 'start'], { system })),
    );
  },
  'sudo daemon stop': async (settleMilliseconds) => {
    const system = installedSystem();
    const patient = { ...system, host: { ...system.host, settleMilliseconds } };
    return onService(system, async () =>
      ofCommand(await runOnSystem(['daemon', 'stop'], { system: patient })),
    );
  },
  'sudo daemon unlock': async () => {
    const system = await lockedSystem();
    system.starts = (credential) => (credential === undefined ? 'locked' : 'ready');
    return {
      ...onService(system, async () =>
        ofCommand(await runOnSystem(['daemon', 'unlock'], { system, typed: [fixturePassphrase] })),
      ),
      loses: () => system.service !== 'active',
      launched: () =>
        system.credentialsAtStart.filter((credential) => credential !== undefined).length,
    };
  },
  'sudo setup --system': async (exitWaitMs) => {
    const system = installedSystem();
    return onService(system, async () => {
      const setup = setUpSystem(system, { exitWaitMs });
      const code = await setup.finished;
      return ofCommand({ code, stderr: setup.stderr() });
    });
  },
};

const atEveryStep = async (prepare: Prepare) => {
  const seen: { step: string; ending: Ending; launched: number }[] = [];
  for (let step = 1; ; step += 1) {
    const attempt = await prepare(10_000);
    let lost = false;
    const { step: reached, outcome } = await interruptedBefore({
      step,
      sources: attempt.steps,
      interrupt: () => {
        lost = attempt.loses?.() ?? true;
        if (lost) replaceLock(attempt.stateDirectory);
      },
      work: attempt.work,
    });
    if (reached === undefined) return seen;
    seen.push({ step: reached, ending: outcome, launched: attempt.launched() });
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
    'works or gives the one answer of a lost lock when the lock file is replaced before any step',
    { timeout: 180_000 },
    async () => {
      const seen = await atEveryStep(prepare);
      const lost = seen.filter(({ ending }) => ending === 'lost');

      expect(seen.filter(({ ending }) => typeof ending !== 'string')).toEqual([]);
      expect(lost.length > 0).toBe(!waitsOut.has(name));
      expect(lost.filter(({ launched }) => launched > 0)).toEqual([]);
    },
  );

  it('gives that answer and launches nothing when the lock file is replaced before each step', async () => {
    const attempt = await prepare(500);

    const { outcome } = await interruptedBefore({
      step: 'each',
      sources: attempt.steps,
      interrupt: () => {
        if (attempt.loses?.() ?? true) replaceLock(attempt.stateDirectory);
      },
      work: attempt.work,
    });

    expect(outcome).toBe('lost');
    expect(attempt.launched()).toBe(0);
  }, 30_000);
});

const lockUses = compileDiagnostics(
  `import {
  DaemonHold, NoDaemon, UserInstallation,
  type DaemonPlace, type OccupiedInstallation, type WhileNoDaemonRuns,
} from '@stendar/client-protocol/no-daemon';
declare const answer: WhileNoDaemonRuns<OccupiedInstallation, string>;
declare const place: DaemonPlace;
declare const ownLock: { readonly release: () => Promise<void> };`,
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
    ownHold: `export const held = new NoDaemon(place, ownLock);`,
    ownQuestion: `export const hold = new DaemonHold(async () => ({ kind: 'free' }));`,
    rawLayout: `export const installation: UserInstallation = place;`,
    rawLock: `import { takeDaemonLock } from '@stendar/client-protocol/no-daemon';
export const lock = takeDaemonLock('/state');`,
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

  it('does not compile when it takes the lock, makes a hold or names an installation by itself', () => {
    expect(codesOf(lockUses.ownHold)).toStrictEqual([diagnosticCodes.argumentNotAssignable]);
    expect(codesOf(lockUses.ownQuestion)).toStrictEqual([diagnosticCodes.privateConstructor]);
    expect(codesOf(lockUses.rawLayout)).toStrictEqual([diagnosticCodes.propertyMissing]);
    expect(codesOf(lockUses.rawLock)).toStrictEqual([diagnosticCodes.unexportedMember]);
    expect(codesOf(lockUses.lossException)).toStrictEqual([diagnosticCodes.unexportedMember]);
  });
});
