import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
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
import cliPackage from '../package.json' with { type: 'json' };
import { prepareDaemonAdmission } from '../src/integration/daemon-launch.js';
import { defaultHostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { giveToAnotherAccount, requireFuser, writeRunRecord } from './daemon-fixtures.js';
import { holdDaemonLock } from './daemon-lock-holder.js';
import { refusedWithoutAPrompt } from './settled-refusals.js';
import { releaseSourceAt, unpackedReleaseTree } from './unpacked-release.js';

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.close();
    await once(server, 'close');
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

const userInstallation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-answers-'));
  roots.push(root);
  const env = {
    HOME: path.join(root, 'home'),
    TMPDIR: path.join(root, 'tmp'),
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(root, 'config'),
    STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(root, 'state'),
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

    it.each([
      {
        given: 'the lock file and its directory',
        directoryToo: true,
        step: () => 'Run the command as the account that owns that file',
      },
      {
        given: 'the lock file alone',
        directoryToo: false,
        step: (lock: string) =>
          `Check with \`sudo fuser ${lock}\`. If it shows a stendar daemon, end it. If it shows no process, remove that file`,
      },
    ])(
      'gives the step that fits when $given belong to another account',
      async ({ directoryToo, step }) => {
        const installed = userInstallation();
        await holdDaemonLock(installed.state);
        giveToAnotherAccount(installed.lock);
        if (directoryToo) giveToAnotherAccount(installed.state);

        const status = await run(['daemon', 'status'], installed);
        const stop = await run(['daemon', 'stop'], installed);

        expect(status.code).toBe(3);
        expect(status.err).toContain(`${step(installed.lock)}.`);
        expect(stop.code).toBe(3);
        expect(stop.err).toContain(`${step(installed.lock)}, then run`);
        if (directoryToo) expect(status.err + stop.err).not.toContain('emove');
      },
    );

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
