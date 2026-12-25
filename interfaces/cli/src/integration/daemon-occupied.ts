import { dirname } from 'node:path';
import { posixWord } from '@stendar/control/contracts/shell-words';
import { SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';
import {
  foundInTheWay,
  type ClosedDirectory,
  type InstallationInTheWay,
  type SocketInTheWay,
  type LockInTheWay,
  type LostLock,
} from '@stendar/client-protocol/installation';
import type {
  ChangesMade,
  DataMove,
  Occupied,
  OccupiedInstallation,
  RecordedChange,
  ServiceLockInTheWay,
  ServiceSocketInTheWay,
} from '@stendar/client-protocol/no-daemon';

export type UnitInTheWay =
  | { readonly kind: 'service-runs'; readonly state: string }
  | { readonly kind: 'service-unsettled'; readonly state: string };

export type OccupiedService = UnitInTheWay | ServiceLockInTheWay | ServiceSocketInTheWay | LostLock;

export const isUnitInTheWay = (occupied: OccupiedService): occupied is UnitInTheWay =>
  occupied.kind === 'service-runs' || occupied.kind === 'service-unsettled';

export type OccupiedDaemon = OccupiedInstallation | OccupiedService;

interface OccupiedExplanation {
  readonly found: string;
  readonly step: string;
  readonly endsDaemon: boolean;
}

const removeForeignLock = (path: string): string =>
  `Remove ${posixWord(path)}, which is not a lock file that Stendar made`;

const endOrRemove =
  'If it shows a stendar daemon, end it. If it shows no process, remove that file';

const retryAtDirectory = (path: string): string =>
  `Check that the owner of ${posixWord(dirname(path))} can write there and that the disk has space`;

const completeProgramFiles =
  'Leave that file in place. Check that the Stendar program files are complete, or unpack the release again';

const holderOf = (path: string, platform: NodeJS.Platform, as: '' | 'sudo ' = ''): string =>
  `\`${as}${platform === 'darwin' ? 'lsof' : 'fuser'} ${posixWord(path)}\``;

export const closedDirectoryStep = ({ directory, owner }: ClosedDirectory): string =>
  owner === 'another-account'
    ? `Switch to the account that owns ${posixWord(directory)}`
    : `Repair ${posixWord(directory)}, so that Stendar can read what it holds`;

const readablePath = ({ path, closed }: UnreadableLock): string =>
  closedDirectoryStep(closed ?? { directory: dirname(path), owner: 'this-account' });

const realDirectoryAt = (path: string): string =>
  `Put the real directory at ${posixWord(dirname(path))}, with no link in its place`;

type UnreadableLock = Extract<LockInTheWay, { readonly kind: 'lock-unreadable' }>;

const steadyLock =
  'Find the program that removes or replaces that file, or that ends stendar commands, and stop it';

const unreadableLockStep = (lock: UnreadableLock, platform: NodeJS.Platform): string => {
  const { path } = lock;
  switch (lock.fault) {
    case 'not-a-directory':
      return realDirectoryAt(path);
    case 'not-a-file':
      return removeForeignLock(path);
    case 'wrong-account':
      return closedDirectoryStep({ directory: dirname(path), owner: 'another-account' });
    case 'other-account':
      return `Check with ${holderOf(path, platform, 'sudo ')}. ${endOrRemove}`;
    case 'unreachable':
      return readablePath(lock);
    case 'unanswered':
      return retryAtDirectory(path);
    case 'not-asked':
      return completeProgramFiles;
    case 'unusable':
      return `Let this account read and write that file, on a disk that supports file locks. If it is damaged, check with ${holderOf(path, platform)} that no process has it open, then remove it`;
  }
};

const socketStep = (
  { kind, path }: SocketInTheWay,
  platform: NodeJS.Platform,
  as: '' | 'sudo ' = '',
): string =>
  kind === 'socket-answers'
    ? `Find the program that listens there with ${holderOf(path, platform, as)} and stop it`
    : `Check with ${holderOf(path, platform, as)} whether a program listens there. If one does, stop it. If none does, remove the socket file`;

const inTheWayStep = (found: InstallationInTheWay, platform: NodeJS.Platform): string => {
  switch (found.kind) {
    case 'lock-held':
      return `Find that process with ${holderOf(found.path, platform)}. If no other stendar command runs, end it. If that shows no process, restart this computer`;
    case 'lock-unreadable':
      return unreadableLockStep(found, platform);
    case 'lock-lost':
      return steadyLock;
    case 'socket-answers':
    case 'socket-unsettled':
      return socketStep(found, platform);
  }
};

const serviceLockStep = (lock: ServiceLockInTheWay['lock']): string => {
  const holder = `\`sudo fuser ${posixWord(lock.path)}\``;
  if (lock.kind === 'lock-held') {
    return `Find that process with ${holder}. If no other stendar command runs, end it`;
  }
  switch (lock.fault) {
    case 'not-a-directory':
      return realDirectoryAt(lock.path);
    case 'not-a-file':
      return removeForeignLock(lock.path);
    case 'not-asked':
      return completeProgramFiles;
    case 'unreachable':
      return readablePath(lock);
    case 'unanswered':
      return retryAtDirectory(lock.path);
    case 'wrong-account':
    case 'other-account':
    case 'unusable':
      return `Check with ${holder}. ${endOrRemove}`;
  }
};

const mayHaveDaemon = (found: InstallationInTheWay): boolean => {
  switch (found.kind) {
    case 'lock-held':
    case 'socket-answers':
    case 'socket-unsettled':
      return true;
    case 'lock-unreadable':
      return found.fault === 'other-account';
    case 'lock-lost':
      return false;
  }
};

const explainOccupied = (
  occupied: OccupiedDaemon,
  platform: NodeJS.Platform,
): OccupiedExplanation => {
  switch (occupied.kind) {
    case 'runs':
      return {
        found: `daemon process ${String(occupied.run.pid)} runs`,
        step: 'Run `stendar daemon stop`',
        endsDaemon: true,
      };
    case 'lock-held':
    case 'lock-unreadable':
    case 'lock-lost':
    case 'socket-answers':
    case 'socket-unsettled':
      return {
        found: foundInTheWay(occupied),
        step: inTheWayStep(occupied, platform),
        endsDaemon: mayHaveDaemon(occupied),
      };
    case 'service-runs':
      return {
        found: `systemd reports the Stendar service as ${occupied.state}`,
        step: 'Run `sudo stendar daemon stop`',
        endsDaemon: true,
      };
    case 'service-unsettled':
      return occupied.state === 'unknown'
        ? {
            found: 'systemd gave no state that Stendar knows for its service',
            step: `Run \`sudo stendar daemon stop\`. If the state stays unclear, repair what \`systemctl status ${SYSTEM_INSTALLATION.unitName}\` shows or restart this computer`,
            endsDaemon: true,
          }
        : {
            found: `systemd reports the Stendar service as ${occupied.state}`,
            step: 'Run `sudo stendar daemon stop`',
            endsDaemon: true,
          };
    case 'service-lock': {
      const { lock } = occupied;
      return {
        found:
          lock.kind === 'lock-held'
            ? `a process outside the service holds the daemon lock ${lock.path}`
            : foundInTheWay(lock),
        step: serviceLockStep(lock),
        endsDaemon: mayHaveDaemon(lock),
      };
    }
    case 'service-socket': {
      const { socket } = occupied;
      return {
        found: foundInTheWay(socket),
        step: socketStep(socket, platform, 'sudo '),
        endsDaemon: true,
      };
    }
  }
};

export const capitalized = (text: string): string =>
  text.startsWith('systemd ') ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

export const inTheWaySentence = (occupied: OccupiedDaemon, platform: NodeJS.Platform): string => {
  const { found, step } = explainOccupied(occupied, platform);
  return `${capitalized(found)}. ${step}.`;
};

export const mayStillRun = (occupied: OccupiedDaemon, platform: NodeJS.Platform): string => {
  const { found, step } = explainOccupied(occupied, platform);
  return `A daemon may still run: ${found}. ${step}.`;
};

export class OccupiedDetail {
  readonly #found: string;

  constructor(occupied: OccupiedDaemon, platform: NodeJS.Platform) {
    this.#found = explainOccupied(occupied, platform).found;
  }

  toJSON(): string {
    return this.#found;
  }
}

const listed = (items: readonly string[]): string =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;

const isDone = ({ outcome }: RecordedChange): boolean => outcome !== 'unfinished';

const daemonStopOf = (made: ChangesMade) =>
  made.entries.flatMap(({ change, outcome }) =>
    change.kind === 'daemon-stop' ? [{ pid: change.pid, sent: outcome === 'done' }] : [],
  )[0];

const startsMade = (made: ChangesMade): string => {
  if (made.outcomeOf('service-start') !== undefined) {
    return 'Stendar asked systemd to start the service.';
  }
  const daemons = made.entries.flatMap(({ change, outcome }) =>
    change.kind === 'daemon-start' ? [outcome] : [],
  );
  if (daemons.length === 0) return 'Stendar started nothing.';
  if (daemons.includes('done')) return 'Stendar started a daemon.';
  return daemons.includes('ended')
    ? 'The daemon that Stendar started has ended.'
    : 'Stendar tried to start a daemon.';
};

const stopsMade = (made: ChangesMade): string => {
  if (made.outcomeOf('service-stop') !== undefined) {
    return 'Stendar asked systemd to stop the service.';
  }
  const daemon = daemonStopOf(made);
  if (daemon === undefined) return 'Stendar sent no signal.';
  return daemon.sent
    ? `Stendar sent the stop signal to daemon process ${String(daemon.pid)}.`
    : `Daemon process ${String(daemon.pid)} had ended before Stendar sent it the stop signal.`;
};

const stopAttempts = (made: ChangesMade): string =>
  made.outcomeOf('service-stop') === undefined
    ? stopsMade(made)
    : 'Stendar asked systemd to stop the service, but it may still run.';

const unlocksMade = (made: ChangesMade): string =>
  made.entries.length === 0 ? 'Nothing was unlocked.' : `${stopsMade(made)} ${startsMade(made)}`;

export const serviceTurnedOn = (made: ChangesMade): string => {
  if (made.outcomeOf('service-start') !== undefined) {
    return 'Setup asked systemd to start the service.';
  }
  switch (made.outcomeOf('service-enable')) {
    case undefined:
      return 'Setup did not enable or start the service.';
    case 'done':
      return 'Setup enabled the service but did not start it, so systemd starts it when this computer restarts.';
    case 'unfinished':
    case 'ended':
      return `Setup asked systemd to enable the service and did not start it. Check with \`systemctl is-enabled ${SYSTEM_INSTALLATION.unitName}\` whether systemd starts it when this computer restarts.`;
  }
};

const commandReports = {
  start: startsMade,
  stop: stopAttempts,
  unlock: unlocksMade,
  setup: startsMade,
  'setup --system': serviceTurnedOn,
} as const;

const isUnitState = ({ kind }: OccupiedDaemon): boolean =>
  kind === 'service-runs' || kind === 'service-unsettled';

const afterStop = (occupied: OccupiedDaemon, step: string): string =>
  isUnitState(occupied)
    ? `Read the reason with \`systemctl status ${SYSTEM_INSTALLATION.unitName}\`, or restart this computer`
    : step;

export const occupiedCommandMessage = (input: {
  readonly answer: Occupied<OccupiedDaemon>;
  readonly command: keyof typeof commandReports;
  readonly again: string;
  readonly platform: NodeJS.Platform;
}): string => {
  const { answer, command, again, platform } = input;
  const { occupied, made } = answer;
  const { found, step } = explainOccupied(occupied, platform);
  const next = command === 'stop' ? afterStop(occupied, step) : step;
  return `${capitalized(found)}. ${commandReports[command](made)} ${next}, then ${again}.`;
};

export const nextAfterUnlock = (
  { occupied, made }: Occupied<OccupiedDaemon>,
  platform: NodeJS.Platform,
): 'daemon unlock' | 'daemon start' =>
  daemonStopOf(made) !== undefined || explainOccupied(occupied, platform).endsDaemon
    ? 'daemon start'
    : 'daemon unlock';

export const stillInTheWay = (occupied: OccupiedDaemon, platform: NodeJS.Platform): string => {
  const { found, step } = explainOccupied(occupied, platform);
  return `${capitalized(found)}. ${afterStop(occupied, step)}.`;
};

export const failedUnlockMessage = (input: {
  readonly unit: 'daemon' | 'service';
  readonly unlock: string;
  readonly relock: string | undefined;
  readonly made: ChangesMade;
  readonly now: 'locked' | { readonly said: string };
  readonly next: string;
}): string => {
  const { unit, unlock, relock, made, now, next } = input;
  const failed = `${unlock}\nStendar did not unlock the ${unit}`;
  if (now === 'locked') return `${failed}. It runs locked. ${next}`;
  const relocking = relock === undefined ? '.' : `, and did not see it run locked again: ${relock}`;
  return `${failed}${relocking}\n${unlocksMade(made)} ${now.said} ${next}`;
};

export const dataSetAside = (made: ChangesMade): readonly DataMove[] => {
  const movesOf = (kind: 'moved-aside' | 'moved-back') =>
    made.entries.filter(isDone).flatMap(({ change }) => (change.kind === kind ? [change] : []));
  const back = movesOf('moved-back');
  return movesOf('moved-aside')
    .filter(({ from }) => !back.some((move) => move.from === from))
    .map(({ directory, from, to }) => ({ directory, from, to }));
};

export type FileCommand = 'install' | 'install --set-aside-old-data' | 'uninstall';

const nothingChanged: Readonly<Record<FileCommand, string>> = {
  install: 'changed nothing',
  'install --set-aside-old-data': 'moved nothing',
  uninstall: 'removed nothing',
};

const beganChanges = (made: ChangesMade): boolean =>
  made.entries.some(({ change }) => change.kind !== 'service-stop');

export const filesMade = (made: ChangesMade, command: FileCommand): string => {
  const pathsOf = (kind: 'placed' | 'removed', done: boolean) =>
    made.entries.flatMap((entry) =>
      entry.change.kind === kind && isDone(entry) === done ? [posixWord(entry.change.path)] : [],
    );
  const phrase = (words: string, paths: readonly string[], after = ''): readonly string[] =>
    paths.length === 0 ? [] : [`${words} ${listed(paths)}${after}`];
  const programFiles = [
    ...phrase('put', pathsOf('placed', true), ' in place'),
    ...phrase('began to put', pathsOf('placed', false), ' in place'),
    ...phrase('removed', pathsOf('removed', true)),
    ...phrase('began to remove', pathsOf('removed', false)),
  ];
  return listed([
    ...(made.outcomeOf('service-stop') === undefined ? [] : ['asked systemd to stop the service']),
    ...dataSetAside(made).map(
      ({ directory, from, to }) =>
        `moved the old ${directory} from ${posixWord(from)} to ${posixWord(to)}`,
    ),
    ...made.entries.flatMap(({ change, outcome }) =>
      change.kind === 'account' && outcome === 'done'
        ? [
            `created the ${change.name === SYSTEM_INSTALLATION.clientGroup ? 'group' : 'account'} ${change.name}`,
          ]
        : [],
    ),
    ...(made.outcomeOf('service-disable') === undefined
      ? []
      : ['asked systemd not to start the service any more']),
    ...programFiles,
    ...(programFiles.length > 0
      ? []
      : [beganChanges(made) ? 'changed no program file' : nothingChanged[command]]),
  ]);
};

export const occupiedFilesMessage = (input: {
  readonly occupied: OccupiedDaemon;
  readonly made: ChangesMade;
  readonly command: FileCommand;
  readonly state: string;
  readonly again: string;
  readonly platform: NodeJS.Platform;
}): string => {
  const { occupied, made, command, state, again } = input;
  const { found, step } = explainOccupied(occupied, input.platform);
  const changed = filesMade(made, command);
  if (changed === nothingChanged[command]) {
    return `A daemon may still use the state in ${state}, so Stendar ${changed}: ${found}. ${step}, then ${again}.`;
  }
  return beganChanges(made)
    ? `${capitalized(found)}. Stendar ${changed}, and may not have finished. ${step}, then ${again}.`
    : `A daemon may still use the state in ${state}: ${found}. Stendar ${changed}. ${step}, then ${again}.`;
};
