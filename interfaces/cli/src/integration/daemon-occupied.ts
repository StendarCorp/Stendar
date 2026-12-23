import { posixWord } from '@stendar/control/contracts/shell-words';
import { SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';
import {
  foundInTheWay,
  type InstallationInTheWay,
  type LockInTheWay,
} from '@stendar/client-protocol/installation';
import type { OccupiedInstallation } from '@stendar/client-protocol/no-daemon';

export type UnitInTheWay =
  | { readonly kind: 'service-runs'; readonly state: string }
  | { readonly kind: 'service-unsettled'; readonly state: string };

type ServiceLockInTheWay = {
  readonly kind: 'service-lock';
  readonly lock: LockInTheWay;
};

export type OccupiedService = UnitInTheWay | ServiceLockInTheWay;

export type OccupiedDaemon = OccupiedInstallation | OccupiedService;

export interface OccupiedExplanation {
  readonly found: string;
  readonly step: string;
}

const removeForeignLock = (path: string): string =>
  `Remove ${posixWord(path)}, which is not a lock file that Stendar made`;

const completeProgramFiles =
  'Leave that file in place. Check that the Stendar program files are complete, or unpack the release again';

const holderOf = (path: string, platform: NodeJS.Platform): string =>
  `\`${platform === 'darwin' ? 'lsof' : 'fuser'} ${posixWord(path)}\``;

const unreadableLockStep = (
  { path, fault }: Extract<LockInTheWay, { readonly kind: 'lock-unreadable' }>,
  platform: NodeJS.Platform,
): string => {
  switch (fault) {
    case 'not-a-file':
      return removeForeignLock(path);
    case 'other-account':
      return `Run the command as the account that owns that file. If \`sudo ${platform === 'darwin' ? 'lsof' : 'fuser'} ${posixWord(path)}\` shows no process, you can remove it instead`;
    case 'not-asked':
      return completeProgramFiles;
    case 'unusable':
      return `Let this account read and write that file, on a disk that supports file locks. If it is damaged, check with ${holderOf(path, platform)} that no process has it open, then remove it`;
  }
};

const inTheWayStep = (found: InstallationInTheWay, platform: NodeJS.Platform): string => {
  switch (found.kind) {
    case 'lock-held':
      return `Find that process with ${holderOf(found.path, platform)}. If no other stendar command runs, end it. If that shows no process, restart this computer`;
    case 'lock-unreadable':
      return unreadableLockStep(found, platform);
    case 'socket-answers':
      return `Find the program that listens there with ${holderOf(found.path, platform)} and stop it`;
    case 'socket-unsettled':
      return `Check with ${holderOf(found.path, platform)} whether a program listens there. If one does, stop it. If none does, remove the socket file`;
  }
};

const serviceLockStep = (lock: LockInTheWay): string => {
  const holder = `\`sudo fuser ${posixWord(lock.path)}\``;
  if (lock.kind === 'lock-held') {
    return `Find that process with ${holder}. If no other stendar command runs, end it`;
  }
  switch (lock.fault) {
    case 'not-a-file':
      return removeForeignLock(lock.path);
    case 'not-asked':
      return completeProgramFiles;
    case 'other-account':
    case 'unusable':
      return `Check with ${holder}. If it shows a stendar daemon, end it. If it shows no process, remove that file`;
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
