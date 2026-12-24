import { dirname } from 'node:path';
import { posixWord } from '@stendar/control/contracts/shell-words';
import { SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';
import {
  foundInTheWay,
  type InstallationInTheWay,
  type SocketInTheWay,
  type LockInTheWay,
  type LostLock,
} from '@stendar/client-protocol/installation';
import type {
  OccupiedInstallation,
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

export interface OccupiedExplanation {
  readonly found: string;
  readonly step: string;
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

const realDirectoryAt = (path: string): string =>
  `Put the real directory at ${posixWord(dirname(path))}, with no link in its place`;

const steadyLock =
  'Find the program that removes or replaces that file, or that ends stendar commands, and stop it';

const unreadableLockStep = (
  { path, fault }: Extract<LockInTheWay, { readonly kind: 'lock-unreadable' }>,
  platform: NodeJS.Platform,
): string => {
  switch (fault) {
    case 'not-a-directory':
      return realDirectoryAt(path);
    case 'not-a-file':
      return removeForeignLock(path);
    case 'wrong-account':
      return 'Run the command as the account that owns that file';
    case 'other-account':
      return `Check with ${holderOf(path, platform, 'sudo ')}. ${endOrRemove}`;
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
    case 'unanswered':
      return retryAtDirectory(lock.path);
    case 'wrong-account':
    case 'other-account':
    case 'unusable':
      return `Check with ${holder}. ${endOrRemove}`;
  }
};

export const explainOccupied = (
  occupied: OccupiedDaemon,
  platform: NodeJS.Platform,
): OccupiedExplanation => {
  switch (occupied.kind) {
    case 'runs':
      return {
        found: `daemon process ${String(occupied.run.pid)} runs`,
        step: 'Run `stendar daemon stop`',
      };
    case 'lock-held':
    case 'lock-unreadable':
    case 'lock-lost':
    case 'socket-answers':
    case 'socket-unsettled':
      return { found: foundInTheWay(occupied), step: inTheWayStep(occupied, platform) };
    case 'service-runs':
      return {
        found: `systemd reports the Stendar service as ${occupied.state}`,
        step: 'Run `sudo stendar daemon stop`',
      };
    case 'service-unsettled':
      return occupied.state === 'unknown'
        ? {
            found: 'systemd gave no state that Stendar knows for its service',
            step: `Run \`sudo stendar daemon stop\`. If the state stays unclear, repair what \`systemctl status ${SYSTEM_INSTALLATION.unitName}\` shows or restart this computer`,
          }
        : {
            found: `systemd reports the Stendar service as ${occupied.state}`,
            step: 'Run `sudo stendar daemon stop`',
          };
    case 'service-lock': {
      const { lock } = occupied;
      return {
        found:
          lock.kind === 'lock-held'
            ? `a process outside the service holds the daemon lock ${lock.path}`
            : foundInTheWay(lock),
        step: serviceLockStep(lock),
      };
    }
    case 'service-socket': {
      const { socket } = occupied;
      return { found: foundInTheWay(socket), step: socketStep(socket, platform, 'sudo ') };
    }
  }
};

export const capitalized = (text: string): string =>
  `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

export const occupiedCommandMessage = (input: {
  readonly occupied: OccupiedDaemon;
  readonly outcome: string;
  readonly again: string;
  readonly platform: NodeJS.Platform;
}): string => {
  const { found, step } = explainOccupied(input.occupied, input.platform);
  return `${capitalized(found)}. ${input.outcome} ${step}, then run \`${input.again}\` again.`;
};
