import { posixWord } from '@stendar/control/contracts/shell-words';
import { SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';
import { foundInTheWay, namedProcesses } from '@stendar/client-protocol/installation';
import type { OccupiedInstallation, OccupiedService } from './daemon-presence.js';

export interface OccupiedExplanation {
  readonly found: string;
  readonly step: string;
}

const findProcess = (file: string, platform: NodeJS.Platform): string =>
  `\`${platform === 'darwin' ? 'lsof' : 'fuser'} ${posixWord(file)}\``;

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
      return {
        found: foundInTheWay(occupied),
        step:
          holders.kind === 'unlisted'
            ? `Find that process with ${findProcess(path, platform)} and end it. If that shows none, restart this computer`
            : `If it is a stendar daemon and no other stendar command runs, end it with \`kill ${holders.processes.join(' ')}\``,
      };
    }
    case 'lock-unreadable':
      return {
        found: foundInTheWay(occupied),
        step: `Let this account read and write that file, on a disk that supports file locks. If it is damaged, check with ${findProcess(occupied.path, platform)} that no process has it open, then remove it`,
      };
    case 'socket-answers':
    case 'socket-unsettled':
      return { found: foundInTheWay(occupied), step: 'Remove the socket file' };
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
            step: `Find its process with \`sudo fuser ${posixWord(path)}\`. If no other stendar command runs, end that process`,
          }
        : {
            found: `${namedProcesses(processes, 'holds', 'hold')} the daemon lock ${path} outside the service`,
            step: `If no other stendar command runs, end that daemon with \`sudo kill ${processes.join(' ')}\``,
          };
    }
    case 'service-lock-unreadable':
      return {
        found: `Stendar could not tell whether a daemon holds the lock ${occupied.path} (${occupied.detail})`,
        step: `Check with \`sudo fuser ${posixWord(occupied.path)}\`. If it shows a stendar daemon, end it. If it shows no process, remove that file`,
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
