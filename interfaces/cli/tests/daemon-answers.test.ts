import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { resolveRunningInstallationLayout } from '@stendar/client-protocol/installation';
import { recordProcess, signalProcess } from '@stendar/control/resources/process-signal';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import cliPackage from '../package.json' with { type: 'json' };
import { prepareDaemonAdmission } from '../src/integration/daemon-launch.js';
import { defaultHostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import {
  asOrdinaryAccount,
  elevation,
  giveToAnotherAccount,
  giveToOrdinaryAccount,
  requireFuser,
  takeBackFromOtherAccounts,
  writeRunRecord,
} from './daemon-fixtures.js';
import { holdDaemonLock } from './daemon-lock-holder.js';
import { refusedWithoutAPrompt } from './settled-refusals.js';
import { releaseSourceAt, unpackedReleaseTree } from './unpacked-release.js';

const roots: string[] = [];
const servers: Server[] = [];
const closedDirectories: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.close();
    await once(server, 'close');
  }
  takeBackFromOtherAccounts();
  for (const directory of closedDirectories.splice(0)) chmodSync(directory, 0o700);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

const userInstallation = (state = 'state') => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-answers-'));
  roots.push(root);
  const env = {
    HOME: path.join(root, 'home'),
    TMPDIR: path.join(root, 'tmp'),
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(root, 'config'),
    STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(root, state),
    PATH: process.env.PATH,
  };
  mkdirSync(env.HOME, { mode: 0o700 });
  mkdirSync(env.TMPDIR, { mode: 0o700 });
  const layout = resolveRunningInstallationLayout({
    platform: 'linux',
    env,
    systemInstallation: () => false,
  });
  if (layout.kind !== 'located') throw new Error(`the installation is ${layout.kind}`);
  mkdirSync(layout.stateDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(path.dirname(layout.socketPath), { recursive: true, mode: 0o700 });
  return {
    root,
    env,
    state: layout.stateDirectory,
    lock: path.join(layout.stateDirectory, 'occupancy.sqlite'),
    record: path.join(layout.stateDirectory, 'daemon-process.json'),
    socket: layout.socketPath,
    current: path.join(env.HOME, '.local', 'share', 'stendar', 'current'),
  };
};

type UserInstallation = ReturnType<typeof userInstallation>;

const version = '0.1.0-beta.1';

const run = async (argv: readonly string[], installed: UserInstallation) => {
  let out = '';
  let err = '';
  const sink = (append: (chunk: string) => void) =>
    new Writable({
      write(chunk, _encoding, callback) {
        append(String(chunk));
        callback();
      },
    });
  const code = await runIntegrationArgv(argv, {
    stdin: Readable.from([]) as SecretInputStream,
    stdout: sink((chunk) => {
      out += chunk;
    }),
    stderr: sink((chunk) => {
      err += chunk;
    }),
    env: installed.env,
    platform: 'linux',
    stdinIsTTY: false,
    host: defaultHostFacts,
    nodeEngineRange: cliPackage.engines.node,
    release: releaseSourceAt({
      root: unpackedReleaseTree({ root: path.join(installed.root, 'unpacked'), version }),
      stamp: { kind: 'release', version, commit: '0123456789abcdef0123456789abcdef01234567' },
    }),
  });
  return { code, out, err };
};

const setupDaemonStep = async (installed: UserInstallation) => {
  const prepared = await Effect.runPromise(
    prepareDaemonAdmission({
      platform: 'linux',
      env: installed.env,
      host: defaultHostFacts,
      readUnlockPassphrase: Effect.succeed(refusedWithoutAPrompt('setup asked for it')),
      recordRelease: () => undefined,
      publicKey: new Uint8Array(32),
    }),
  );
  return prepared.admission.kind;
};

const locks = {
  free: async () => undefined,
  held: async ({ state }: UserInstallation) => {
    await holdDaemonLock(state);
  },
  'cannot be read': async ({ lock }: UserInstallation) => {
    writeFileSync(lock, 'not a database '.repeat(900), { mode: 0o600 });
  },
};

const sockets = {
  absent: async () => undefined,
  answers: async ({ socket }: UserInstallation) => {
    const server = createServer((contact) => {
      contact.destroy();
    });
    servers.push(server);
    server.listen(socket);
    await once(server, 'listening');
  },
  'cannot be told': async ({ socket }: UserInstallation) => {
    symlinkSync(socket, socket);
  },
};

const thisProcess = (version: 'daemon-process.v1' | 'daemon-process.v2', startTime: string) => ({
  version,
  boot: defaultHostFacts.bootIdentity(),
  pid: process.pid,
  startTimeTicks: startTime,
  startedAt: '2026-11-15T06:00:00.000Z',
  end: { kind: 'started' as const },
});

const records = {
  absent: () => undefined,
  'names a live process in the version that a launcher wrote': ({ state }: UserInstallation) => {
    const startTime = defaultHostFacts.processStartTime(process.pid) ?? 'unknown';
    writeRunRecord(state, thisProcess('daemon-process.v1', startTime));
  },
  'names a process with another start time': ({ state }: UserInstallation) => {
    writeRunRecord(state, thisProcess('daemon-process.v2', '1'));
  },
  'cannot be read': ({ record }: UserInstallation) => {
    writeFileSync(record, '{', { mode: 0o600 });
  },
};

const keysOf = <Name extends string>(cases: Readonly<Record<Name, unknown>>) =>
  Object.keys(cases) as Name[];

const combinations = keysOf(locks).flatMap((lock) =>
  keysOf(sockets).flatMap((socket) => keysOf(records).map((record) => ({ lock, socket, record }))),
);

const startAdvice = /stendar (?:daemon start|setup)/u;

describe(
  'every combination of what Stendar can learn about a user installation',
  { timeout: 60_000 },
  () => {
    it.each(combinations)(
      'lock $lock, socket $socket, run record $record',
      async ({ lock, socket, record }) => {
        const installed = userInstallation();
        records[record](installed);
        await sockets[socket](installed);
        await locks[lock](installed);
        const clear = lock === 'free' && socket === 'absent';
        const endsTheDaemon = !clear && lock !== 'cannot be read';

        const status = await run(['daemon', 'status'], installed);
        const stop = await run(['daemon', 'stop'], installed);
        const unlock = await run(['daemon', 'unlock'], installed);
        const start = await run(['daemon', 'start', '--locked'], installed);
        const setup = await setupDaemonStep(installed);
        const install = await run(['install'], installed);
        mkdirSync(path.dirname(installed.current), { recursive: true });
        if (!clear) symlinkSync('releases/other', installed.current);
        const uninstall = await run(['uninstall'], installed);

        expect(status.out.includes('"runState":"unknown"')).toBe(!clear);
        expect([stop.code, unlock.code]).toEqual(clear ? [0, 2] : [3, 3]);
        expect(stop.out.includes('"not-running"')).toBe(clear);
        expect(startAdvice.test(unlock.err)).toBe(clear || endsTheDaemon);
        expect(start.code).toBe(clear ? 2 : 3);
        expect(setup).toBe(clear ? 'unlock-refused' : 'occupied');
        expect([install.code, uninstall.code]).toEqual(clear ? [0, 0] : [2, 2]);
        expect(existsSync(installed.current)).toBe(false);
        if (clear) return;
        expect(readlinkSync(installed.current)).toBe('releases/other');
        const told = [status, stop, install, uninstall].map(({ err }) => err).join('');
        expect(told).not.toMatch(startAdvice);
        expect(unlock.err.split('stendar daemon start')).toHaveLength(endsTheDaemon ? 2 : 1);
        expect(unlock.err).toMatch(
          endsTheDaemon
            ? /\. .+, then run `stendar daemon start`\.\n$/u
            : /\. .+, then run `stendar daemon unlock` again\.\n$/u,
        );
        expect(told + unlock.err + start.err).not.toMatch(/nothing runs|not running/iu);
      },
    );

    it('names the program that listens on the socket and says that nothing runs only once that program has ended', async (context) => {
      requireFuser(context);
      const installed = userInstallation();
      const listener = spawn(
        process.execPath,
        [
          '-e',
          "require('node:net').createServer((contact) => contact.destroy()).listen(process.argv[1], () => process.stdout.write('up'))",
          installed.socket,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const exited = once(listener, 'exit');
      onTestFinished(async () => {
        listener.kill('SIGKILL');
        await exited;
      });
      await once(listener.stdout, 'data');
      const step = `Find the program that listens there with \`fuser ${installed.socket}\` and stop it`;
      const found = `a program answers on the daemon socket ${installed.socket}, but nothing holds the daemon lock`;

      const refused = await run(['daemon', 'stop'], installed);
      const status = await run(['daemon', 'status'], installed);

      expect(refused).toMatchObject({
        code: 3,
        err: `A${found.slice(1)}. Stendar sent no signal. ${step}, then run \`stendar daemon stop\` again.\n`,
      });
      expect(status.code).toBe(3);
      expect(status.out).toContain('"runState":"unknown"');
      expect(status.err).toBe(`A daemon may still run: ${found}. ${step}.\n`);
      expect(refused.err).not.toMatch(/remove/iu);

      const command = /`(fuser [^`]+)`/u.exec(refused.err)?.[1] ?? 'the message names no command';
      const listed = execFileSync('/bin/sh', ['-c', command], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const listening = listed.trim().split(/\s+/u).map(Number);
      expect(listening).toEqual([listener.pid]);
      for (const pid of listening) {
        const program = recordProcess(pid);
        if (program !== undefined) signalProcess(program, 'SIGTERM');
      }
      await exited;

      const after = await run(['daemon', 'status'], installed);
      expect(after.code).toBe(0);
      expect(after.out).toContain('"runState":"never_started"');
      expect((await run(['daemon', 'stop'], installed)).out).toContain('"not-running"');
    });

    it('gives the step that fits when the lock file alone belongs to another account', async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: elevation !== undefined,
        reason: 'only root can give a file to another account',
      });
      const installed = userInstallation();
      await holdDaemonLock(installed.state);
      giveToAnotherAccount(installed.lock);
      const step = `Check with \`sudo fuser ${installed.lock}\`. If it shows a stendar daemon, end it. If it shows no process, remove that file`;

      const status = await run(['daemon', 'status'], installed);
      const stop = await run(['daemon', 'stop'], installed);

      expect(status.code).toBe(3);
      expect(status.err).toContain(`${step}.`);
      expect(stop.code).toBe(3);
      expect(stop.err).toContain(`${step}, then run`);
    });

    it('goes on after the step it names for a socket that cannot be told', async () => {
      const installed = userInstallation();
      await sockets['cannot be told'](installed);
      const refused = await run(['install'], installed);
      expect(refused.err).toContain(
        `Check with \`fuser ${installed.socket}\` whether a program listens there. If one does, stop it. If none does, remove the socket file, then run stendar install again`,
      );
      rmSync(installed.socket);

      expect((await run(['install'], installed)).code).toBe(0);
    });
  },
);

describe('a state directory that this account may not look into', () => {
  const setupWords = [
    ...['setup', '--automation', '--route', 'global'],
    ...['--recovery-codes', 'decline', '--unlock-secret-fd', '9'],
  ];
  const commands = [
    { argv: ['daemon', 'status'], end: '.' },
    { argv: ['daemon', 'start'], end: ', then run stendar daemon start again.' },
    {
      argv: ['daemon', 'start', '--locked'],
      end: ', then run stendar daemon start --locked again.',
    },
    { argv: ['daemon', 'stop'], end: ', then run stendar daemon stop again.' },
    { argv: ['daemon', 'unlock'], end: ', then run stendar daemon unlock again.' },
    { argv: ['install'], end: ', then run stendar install again.' },
    {
      argv: ['install', '--set-aside-old-data'],
      end: ', then run stendar install --set-aside-old-data again.',
    },
    { argv: ['uninstall'], end: ', then run stendar uninstall again.' },
    { argv: setupWords, end: '. Setup stopped before it started the daemon.' },
  ].map((row) => ({ ...row, command: row.argv.slice(0, 3).join(' ') }));
  type Closing = (installed: UserInstallation) => string;

  const answersTo = async (close: Closing, argv: readonly string[]) => {
    const installed = userInstallation(path.join('above', 'state'));
    unpackedReleaseTree({ root: path.join(installed.root, 'unpacked'), version });
    giveToOrdinaryAccount(installed.root);
    const directory = realpathSync(close(installed));
    closedDirectories.push(directory);
    const told = await asOrdinaryAccount(() => run([...argv], installed));
    return { ...told, directory };
  };

  const closings: readonly (readonly [
    string,
    { readonly step: 'Switch to' | 'Repair'; readonly uninstalls: 'refuses' | 'fails' },
    Closing,
  ])[] = [
    [
      'belongs to another account',
      { step: 'Switch to', uninstalls: 'refuses' },
      ({ state }) => {
        giveToAnotherAccount(state);
        return state;
      },
    ],
    [
      'is closed though this account owns it',
      { step: 'Repair', uninstalls: 'refuses' },
      ({ state }) => {
        chmodSync(state, 0o000);
        return state;
      },
    ],
    [
      'lies in a directory of another account',
      { step: 'Switch to', uninstalls: 'fails' },
      ({ state }) => {
        const above = path.dirname(state);
        giveToAnotherAccount(above);
        return above;
      },
    ],
    [
      'is a relative link, reached through a link, into a directory of another account',
      { step: 'Switch to', uninstalls: 'fails' },
      ({ root, state }) => {
        const above = path.dirname(state);
        const real = path.join(root, 'deep', 'real');
        const closed = path.join(root, 'deep', 'closed');
        mkdirSync(path.dirname(real));
        renameSync(above, real);
        symlinkSync(real, above);
        mkdirSync(closed, { mode: 0o700 });
        renameSync(path.join(real, 'state'), path.join(closed, 'state'));
        symlinkSync(path.join('..', 'closed', 'state'), path.join(real, 'state'));
        mkdirSync(path.join(root, 'closed', 'state'), { recursive: true });
        giveToAnotherAccount(closed);
        return closed;
      },
    ],
    [
      'is a link that only passes through a directory of another account',
      { step: 'Switch to', uninstalls: 'refuses' },
      ({ root, state }) => {
        const closed = path.join(root, 'closed');
        mkdirSync(closed, { mode: 0o700 });
        renameSync(state, path.join(root, 'open'));
        symlinkSync(`${closed}/../open`, state);
        giveToAnotherAccount(closed);
        return closed;
      },
    ],
    [
      'is a link into a directory of another account',
      { step: 'Switch to', uninstalls: 'fails' },
      ({ root, state }) => {
        const closed = path.join(root, 'closed');
        mkdirSync(closed, { mode: 0o700 });
        renameSync(state, path.join(closed, 'state'));
        symlinkSync(path.join(closed, 'state'), state);
        giveToAnotherAccount(closed);
        return closed;
      },
    ],
  ];

  describe.each(closings)('because it %s', (_, { step, uninstalls }, close) => {
    it.for(commands)('makes stendar $command say so', async ({ argv, end }, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: step === 'Repair' || elevation !== undefined,
        reason: 'only root can give a file to another account',
      });
      const told = await answersTo(close, argv);

      const steps = {
        'Switch to': `Switch to the account that owns ${told.directory}`,
        Repair: `Repair ${told.directory}, so that Stendar can read what it holds`,
      };
      expect(told.err).toContain(`${steps[step]}${end}`);
      expect(told.err).toContain('EACCES');
      expect(told.err.match(/\b(?:switch to|repair|readable|writable|move)\b/giu)).toHaveLength(1);
      expect(told.code).toBe(argv[0] === 'uninstall' && uninstalls === 'refuses' ? 2 : 3);
    });
  });

  const answersInVisibleDirectory = (
    argv: readonly string[],
    mode: number,
    fill: (installed: UserInstallation) => void = () => undefined,
  ) =>
    answersTo((installed) => {
      fill(installed);
      chmodSync(installed.state, mode);
      giveToAnotherAccount(installed.state);
      return installed.state;
    }, argv);

  it('is named by its owner also when this account may read but not write there', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: elevation !== undefined,
      reason: 'only root can give a file to another account',
    });
    const start = await answersInVisibleDirectory(['daemon', 'start'], 0o755);
    const setup = await answersInVisibleDirectory(setupWords, 0o755);
    const status = await answersInVisibleDirectory(['daemon', 'status'], 0o755, ({ lock }) => {
      writeFileSync(lock, '');
      giveToAnotherAccount(lock);
    });

    expect(start.err).toContain(
      `could not be taken (EACCES). Switch to the account that owns ${start.directory}, then run stendar daemon start again.`,
    );
    expect(setup.err).toContain(
      `could not be taken (EACCES). Switch to the account that owns ${setup.directory}, then run setup again.`,
    );
    expect(status.err).toContain(`Switch to the account that owns ${status.directory}.`);
  });

  it('is not blamed for a start lock that this account closed itself', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: elevation !== undefined,
      reason: 'only root can give a file to another account',
    });
    const told = await answersInVisibleDirectory(['daemon', 'start'], 0o777, ({ state }) => {
      const lock = path.join(state, 'composed-daemon-start.lock');
      writeFileSync(lock, '1\n', { mode: 0o000 });
      giveToOrdinaryAccount(lock);
    });

    expect(told.err).toContain('could not be taken (EACCES)');
    expect(told.err).not.toMatch(/switch to|repair/iu);
  });
});
