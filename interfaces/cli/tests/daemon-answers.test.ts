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
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import { resolveRunningInstallationLayout } from '@stendar/client-protocol/installation';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import cliPackage from '../package.json' with { type: 'json' };
import { prepareDaemonAdmission } from '../src/integration/daemon-launch.js';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { refusedWithoutAPrompt } from './settled-refusals.js';
import { releaseSourceAt, unpackedReleaseTree } from './unpacked-release.js';

const roots: string[] = [];
const databases: DatabaseSync[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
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
    lock: path.join(layout.stateDirectory, 'occupancy.sqlite'),
    record: path.join(layout.stateDirectory, 'daemon-process.json'),
    socket: layout.socketPath,
    current: path.join(env.HOME, '.local', 'share', 'stendar', 'current'),
  };
};

type UserInstallation = ReturnType<typeof userInstallation>;

const version = '0.1.0-beta.1';

const run = async (
  argv: readonly string[],
  installed: UserInstallation,
  host: HostFacts = defaultHostFacts,
) => {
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
    host,
    nodeEngineRange: cliPackage.engines.node,
    release: releaseSourceAt({
      root: unpackedReleaseTree({ root: path.join(installed.root, 'unpacked'), version }),
      stamp: { kind: 'release', version, commit: '0123456789abcdef0123456789abcdef01234567' },
    }),
  });
  return { code, out, err };
};

const setupDaemonStep = async (installed: UserInstallation, host: HostFacts) => {
  const prepared = await Effect.runPromise(
    prepareDaemonAdmission({
      platform: 'linux',
      env: installed.env,
      host,
      readUnlockPassphrase: Effect.succeed(refusedWithoutAPrompt('setup asked for it')),
      publicKey: new Uint8Array(32),
    }),
  );
  return prepared.admission.kind;
};

const locks = {
  free: () => undefined,
  held: ({ lock }: UserInstallation) => {
    const database = new DatabaseSync(lock);
    databases.push(database);
    database.exec('BEGIN EXCLUSIVE');
  },
  'cannot be read': ({ lock }: UserInstallation) => {
    writeFileSync(lock, 'not a database '.repeat(900));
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

const namesThisProcess = ({ record }: UserInstallation) => {
  writeFileSync(
    record,
    JSON.stringify({
      version: 'daemon-process.v1',
      boot: defaultHostFacts.bootIdentity(),
      pid: process.pid,
      startTimeTicks: '1',
      startedAt: '2026-11-15T06:00:00.000Z',
      end: { kind: 'started' },
    }),
  );
};

const records = {
  absent: () => undefined,
  'names a process with another start time': namesThisProcess,
  'names a process that the process table hides': namesThisProcess,
  'cannot be read': ({ record }: UserInstallation) => {
    writeFileSync(record, '{');
  },
};

const keysOf = <Name extends string>(cases: Readonly<Record<Name, unknown>>) =>
  Object.keys(cases) as Name[];

const combinations = keysOf(locks).flatMap((lock) =>
  keysOf(sockets).flatMap((socket) => keysOf(records).map((record) => ({ lock, socket, record }))),
);

const startAdvice = /stendar (?:daemon start|setup)/u;

describe('every combination of what Stendar can learn about a user installation', () => {
  const changed = new Set<string>();

  it.each(combinations)(
    'lock $lock, socket $socket, run record $record',
    async ({ lock, socket, record }) => {
      const installed = userInstallation();
      records[record](installed);
      await sockets[socket](installed);
      locks[lock](installed);
      const clear = lock === 'free' && socket === 'absent';
      const host =
        record === 'names a process that the process table hides'
          ? { ...defaultHostFacts, processStartTime: () => undefined }
          : defaultHostFacts;

      const status = await run(['daemon', 'status'], installed, host);
      const stop = await run(['daemon', 'stop'], installed, host);
      const unlock = await run(['daemon', 'unlock'], installed, host);
      const start = await run(['daemon', 'start', '--locked'], installed, host);
      const setup = await setupDaemonStep(installed, host);
      const install = await run(['install'], installed, host);
      mkdirSync(path.dirname(installed.current), { recursive: true });
      if (!clear) symlinkSync('releases/other', installed.current);
      const uninstall = await run(['uninstall'], installed, host);

      expect(status.out.includes('"runState":"unknown"')).toBe(!clear);
      expect([stop.code, unlock.code]).toEqual(clear ? [0, 2] : [3, 3]);
      expect(stop.out.includes('"not-running"')).toBe(clear);
      expect(startAdvice.test(unlock.err)).toBe(clear);
      expect(start.code).toBe(clear ? 2 : 3);
      expect(setup).toBe(clear ? 'unlock-refused' : 'unavailable');
      expect([install.code, uninstall.code]).toEqual(clear ? [0, 0] : [2, 2]);
      expect(existsSync(installed.current)).toBe(false);
      if (clear) return;
      expect(readlinkSync(installed.current)).toBe('releases/other');
      const told = [status, stop, unlock, install, uninstall].map(({ err }) => err).join('');
      expect(told).not.toMatch(startAdvice);
      expect(told + start.err).not.toMatch(/nothing runs|not running/iu);
      const readable = record !== 'cannot be read';
      const mainWentOn = {
        install: readable && socket !== 'answers',
        uninstall: readable && socket !== 'answers',
        start: readable && socket !== 'answers',
        stop: readable,
      };
      for (const command of keysOf(mainWentOn)) {
        if (mainWentOn[command]) changed.add(`${command}: lock ${lock}, socket ${socket}`);
      }
    },
  );

  it('stops where main went on only in the cases that are listed as changed', () => {
    const changedWithSocket = (socket: keyof typeof sockets, commands: readonly string[]) =>
      keysOf(locks)
        .filter((lock) => lock !== 'free' || socket !== 'absent')
        .flatMap((lock) => commands.map((command) => `${command}: lock ${lock}, socket ${socket}`));
    expect([...changed].toSorted()).toEqual(
      [
        ...changedWithSocket('absent', ['install', 'uninstall', 'start', 'stop']),
        ...changedWithSocket('cannot be told', ['install', 'uninstall', 'start', 'stop']),
        ...changedWithSocket('answers', ['stop']),
      ].toSorted(),
    );
  });

  it('goes on after the step it names for a socket that cannot be told', async () => {
    const installed = userInstallation();
    await sockets['cannot be told'](installed);
    const refused = await run(['install'], installed);
    expect(refused.err).toContain('Remove the socket file, then run stendar install again');
    rmSync(installed.socket);

    expect((await run(['install'], installed)).code).toBe(0);
  });
});
