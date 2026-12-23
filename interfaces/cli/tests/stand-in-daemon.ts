import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { Effect } from 'effect';
import { onTestFinished } from 'vitest';
import {
  daemonStartedFrame,
  daemonStartupFailureFrame,
  type DaemonStartupFailureReason,
} from '@stendar/client-protocol/installation';
import { listeningToStartup, type SpawnedDaemon } from '../src/integration/daemon-launch.js';

export interface StandIn {
  readonly takesLock?: boolean;
  readonly recordsItself?: boolean;
  readonly says?: 'ready' | 'locked' | DaemonStartupFailureReason | Buffer | undefined;
  readonly exits?: 'after-saying' | 'on-sigterm' | 'on-sigkill';
  readonly marker?: string | undefined;
  readonly admission?: string | undefined;
}

export interface StandInDaemon {
  readonly spawnDaemon: (input: {
    readonly stateDirectory: string;
    readonly unlockPassphrase?: Buffer;
  }) => Effect.Effect<SpawnedDaemon>;
  readonly children: ChildProcess[];
  readonly passphrases: string[];
}

const program = `
const fs = require('node:fs');
const path = require('node:path');
const input = JSON.parse(process.argv[1]);
const lock = path.join(input.stateDirectory, 'occupancy.sqlite');
if (input.exits === 'on-sigkill') process.on('SIGTERM', () => undefined);
if (input.takesLock) {
  const { DatabaseSync } = require('node:sqlite');
  globalThis.database = new DatabaseSync(lock);
  database.exec('PRAGMA busy_timeout = 2000');
  database.exec('BEGIN EXCLUSIVE');
}
if (input.recordsItself) {
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  const identityOf = (entry) => {
    const facts = fs.lstatSync(entry, { throwIfNoEntry: false });
    return facts === undefined ? '1:1' : facts.dev + ':' + facts.ino;
  };
  fs.writeFileSync(
    path.join(input.stateDirectory, 'daemon-process.json'),
    JSON.stringify({
      version: 'daemon-process.v2',
      boot: { kind: 'known', id: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() },
      pid: process.pid,
      startTimeTicks: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19],
      startedAt: new Date().toISOString(),
      end: { kind: 'started' },
      place: { directory: identityOf(input.stateDirectory), lockFile: identityOf(lock) },
    }) + '\\n',
    { mode: 0o600 },
  );
}
if (input.marker) fs.writeFileSync(input.marker, '', { mode: 0o600 });
const alive = setInterval(() => undefined, 1000);
const say = () => {
  if (input.frame) fs.writeSync(5, Buffer.from(input.frame, 'base64'));
  if (input.exits === 'after-saying') {
    process.exitCode = 1;
    clearInterval(alive);
    return;
  }
  if (input.frame) fs.closeSync(5);
};
if (input.admission !== undefined) {
  const admission = new (require('node:net').Socket)({ fd: 3, readable: true, writable: true });
  admission.on('error', () => undefined);
  admission.once('data', () => admission.end(input.admission && input.admission + '\\n', say));
} else say();
`;

const frameOf = (says: StandIn['says']): Buffer | undefined => {
  if (says === undefined || Buffer.isBuffer(says)) return says;
  return says === 'ready' || says === 'locked'
    ? daemonStartedFrame(says)
    : daemonStartupFailureFrame(says);
};

const endOf = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
};

export const standInDaemon = (behaviour: StandIn = {}): StandInDaemon => {
  const children: ChildProcess[] = [];
  const passphrases: string[] = [];
  onTestFinished(async () => {
    await Promise.all(children.map(endOf));
  });
  return {
    children,
    passphrases,
    spawnDaemon: ({ stateDirectory, unlockPassphrase }) =>
      Effect.sync(() => {
        if (unlockPassphrase !== undefined) passphrases.push(unlockPassphrase.toString('utf8'));
        const { says = 'ready', takesLock = true, recordsItself = true } = behaviour;
        const child = spawn(
          process.execPath,
          [
            '-e',
            program,
            JSON.stringify({
              stateDirectory,
              takesLock,
              recordsItself,
              exits: behaviour.exits ?? 'on-sigterm',
              marker: behaviour.marker,
              admission: behaviour.admission,
              frame: ('says' in behaviour ? frameOf(behaviour.says) : frameOf(says))?.toString(
                'base64',
              ),
            }),
          ],
          { stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe', 'pipe'] },
        );
        children.push(child);
        return listeningToStartup(child);
      }),
  };
};
