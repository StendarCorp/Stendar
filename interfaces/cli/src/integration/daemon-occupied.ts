import { posixWord } from '@stendar/control/contracts/shell-words';
import { SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';
import type { OccupiedInstallation, OccupiedService } from './daemon-presence.js';

export interface OccupiedExplanation {
  readonly found: string;
  readonly step: string;
}

const findProcess = (file: string, platform: NodeJS.Platform): string =>
  `\`${platform === 'darwin' ? 'lsof' : 'fuser'} ${posixWord(file)}\``;

const listed = (processes: readonly number[], one: string, several: string): string =>
  processes.length === 1
    ? `process ${processes.join('')} ${one}`
    : `processes ${processes.join(', ')} ${several}`;

export const explainOccupied = (
  occupied: OccupiedInstallation | OccupiedService,
  platform: NodeJS.Platform,
): OccupiedExplanation => {
  switch (occupied.kind) {
    case 'runs':
      return {
        found: `daemon process ${String(occupied.run.pid)} runs`,
        step: 'Run `stendar daemon stop`',
      };
    case 'lock-held': {
      const { path, holders } = occupied;
      return holders.kind === 'unlisted'
        ? {
            found: `a process holds the daemon lock ${path}, and Stendar cannot confirm that it is the daemon it started`,
            step: `Find that process with ${findProcess(path, platform)} and end it. If that shows none, restart this computer`,
          }
        : {
            found: `${listed(holders.processes, 'holds', 'hold')} the daemon lock ${path}, and Stendar cannot confirm that it is the daemon it started`,
            step: `If it is a stendar daemon, end it with \`kill ${holders.processes.join(' ')}\``,
          };
    }
    case 'lock-unreadable':
      return {
        found: `the daemon lock ${occupied.path} could not be opened (${occupied.detail})`,
        step: `Let this account read and write that file, on a disk that supports file locks. If it is damaged, check with ${findProcess(occupied.path, platform)} that no process has it open, then remove it`,
      };
    case 'socket-answers':
      return {
        found: `a program answers on the daemon socket ${occupied.path}, but nothing holds the daemon lock`,
        step: 'Remove the socket file',
      };
    case 'socket-unsettled':
      return {
        found: `Stendar could not tell whether a program answers on the daemon socket ${occupied.path} (${occupied.detail}), but nothing holds the daemon lock`,
        step: 'Remove the socket file',
      };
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
    case 'service-lock-held': {
      const { path, processes } = occupied;
      return processes.length === 0
        ? {
            found: `a process outside the service holds the daemon lock ${path}`,
            step: `Find that daemon with \`sudo fuser ${posixWord(path)}\` and end it`,
          }
        : {
            found: `${listed(processes, 'holds', 'hold')} the daemon lock ${path} outside the service`,
            step: `End that daemon with \`sudo kill ${processes.join(' ')}\``,
          };
    }
    case 'service-lock-unreadable':
      return {
        found: `Stendar could not tell whether a daemon holds the lock ${occupied.path} (${occupied.detail})`,
        step: `Check with \`sudo fuser ${posixWord(occupied.path)}\`. If it shows no process, remove that file`,
      };
  }
};

export const capitalized = (text: string): string =>
  `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

export const occupiedCommandMessage = (input: {
  readonly occupied: OccupiedInstallation | OccupiedService;
  readonly outcome: string;
  readonly again: string;
  readonly platform: NodeJS.Platform;
}): string => {
  const { found, step } = explainOccupied(input.occupied, input.platform);
  return `${capitalized(found)}. ${input.outcome} ${step}, then run \`${input.again}\` again.`;
};
