import path from 'node:path';
import type { NoDaemon } from '@stendar/client-protocol/no-daemon';
import {
  closedDirectoryOver,
  enrollmentClientPath,
  installationHoldsState,
  readEnrollmentClient,
  readSetupReleaseRecord,
  removeInstallationProfileRecord,
  writeInstallationProfileRecord,
  writeSetupReleaseRecord,
} from '@stendar/client-protocol/installation';
import {
  installationProfileRecordPath,
  setupReleaseRecordPath,
  type RecordedInstallationProfile,
} from '@stendar/control/lifecycle';
import { errnoSuffix } from './daemon-launch.js';
import { closedDirectoryStep } from './daemon-occupied.js';
import { errnoPathOf } from './errno.js';
import { integrationExitCodes } from './execute.js';
import type { ReleaseSource } from './release-stamp.js';

export interface StateDirectories {
  readonly stateDirectory: string;
  readonly configDirectory: string;
}

export interface StateRefusal {
  readonly code: number;
  readonly message: string;
}

export type StateProbe =
  | { readonly kind: 'empty'; readonly empty: EmptyState }
  | { readonly kind: 'tied'; readonly tied: TiedState }
  | { readonly kind: 'untied'; readonly message: string }
  | { readonly kind: 'tie-unreadable'; readonly message: string }
  | { readonly kind: 'unreadable'; readonly message: string };

const setupStopped = 'Setup stopped before it started the daemon.';

class ProbedDirectory {
  readonly #directory: string;

  constructor(directory: string) {
    this.#directory = directory;
  }

  get directory(): string {
    return this.#directory;
  }
}

export class TiedState {
  readonly #directory: string;

  private constructor(directory: string) {
    this.#directory = directory;
  }

  get directory(): string {
    return this.#directory;
  }

  static of(probed: ProbedDirectory): TiedState {
    return new TiedState(probed.directory);
  }
}

export class EmptyState {
  readonly #directory: string;

  private constructor(directory: string) {
    this.#directory = directory;
  }

  get directory(): string {
    return this.#directory;
  }

  static of(probed: ProbedDirectory): EmptyState {
    return new EmptyState(probed.directory);
  }
}

export const setupReleaseRecordNames = (
  record: { readonly stateDirectory: string },
  stateDirectory: string,
): boolean => path.resolve(record.stateDirectory) === path.resolve(stateDirectory);

const unreadableTieRecord = (record: string, stateDirectory: string): StateProbe => ({
  kind: 'tie-unreadable',
  message: `${record} could not be read, so Setup cannot tell whether it ties Stendar's database in ${stateDirectory} to this install. Repair or remove that file, or move ${stateDirectory} aside, then run setup again.`,
});

const probeTie = (probed: ProbedDirectory, configDirectory: string): StateProbe => {
  const stateDirectory = probed.directory;
  const releaseRecordPath = setupReleaseRecordPath(configDirectory);
  const releaseRecord = readSetupReleaseRecord(configDirectory);
  if (releaseRecord.kind === 'unreadable') {
    return unreadableTieRecord(releaseRecordPath, stateDirectory);
  }
  if (releaseRecord.kind === 'recorded') {
    return setupReleaseRecordNames(releaseRecord, stateDirectory)
      ? { kind: 'tied', tied: TiedState.of(probed) }
      : {
          kind: 'untied',
          message: `Setup found Stendar's database in ${stateDirectory}, but ${releaseRecordPath} ties this install to the state in ${releaseRecord.stateDirectory}, so another build may have set up ${stateDirectory}. Move ${stateDirectory} aside, or use the state directory that record names, then run setup again.`,
        };
  }
  const enrollmentRecord = readEnrollmentClient(configDirectory);
  if (enrollmentRecord.kind === 'unreadable') {
    return unreadableTieRecord(enrollmentClientPath(configDirectory), stateDirectory);
  }
  return enrollmentRecord.kind === 'absent'
    ? {
        kind: 'untied',
        message: `Setup found Stendar's database in ${stateDirectory}, and neither ${releaseRecordPath} nor ${enrollmentClientPath(configDirectory)} ties it to this install, so another build may have set it up. Move ${stateDirectory} aside, or restore the config directory that set it up, then run setup again.`,
      }
    : { kind: 'tied', tied: TiedState.of(probed) };
};

export const probeState = (input: StateDirectories): StateProbe => {
  const probed = new ProbedDirectory(input.stateDirectory);
  let holds: boolean;
  try {
    holds = installationHoldsState(input.stateDirectory);
  } catch (cause) {
    const closed = closedDirectoryOver(errnoPathOf(cause) ?? input.stateDirectory, cause);
    return {
      kind: 'unreadable',
      message: `Setup could not check whether ${input.stateDirectory} holds Stendar's database${errnoSuffix(cause)}. ${
        closed === undefined
          ? 'Make that directory readable, or move it away'
          : closedDirectoryStep(closed)
      }.`,
    };
  }
  return holds
    ? probeTie(probed, input.configDirectory)
    : { kind: 'empty', empty: EmptyState.of(probed) };
};

export type ProbedState = EmptyState | TiedState;

export const unownedStateRefusal = (probed: StateProbe): StateRefusal | undefined => {
  switch (probed.kind) {
    case 'unreadable':
      return {
        code: integrationExitCodes.protocolError,
        message: `${probed.message} ${setupStopped}`,
      };
    case 'untied':
    case 'tie-unreadable':
      return { code: integrationExitCodes.rejection, message: `${probed.message} ${setupStopped}` };
    case 'tied':
    case 'empty':
      return undefined;
    default:
      return probed satisfies never;
  }
};

export const recordSetupRelease = (
  release: ReleaseSource,
  held: NoDaemon,
): StateRefusal | undefined => {
  const probed = probeState(held);
  if (probed.kind !== 'empty') return unownedStateRefusal(probed);
  const { stamp } = release;
  try {
    writeSetupReleaseRecord(held, stamp.kind === 'release' ? stamp.version : 'development');
    return undefined;
  } catch (cause) {
    return {
      code: integrationExitCodes.protocolError,
      message: `The setup release record ${setupReleaseRecordPath(held.configDirectory)} could not be written${errnoSuffix(cause)}. ${setupStopped}`,
    };
  }
};

export const recordProfile = (input: {
  readonly configDirectory: string;
  readonly change:
    | { readonly kind: 'remove' }
    | {
        readonly kind: 'write';
        readonly profile: RecordedInstallationProfile;
        readonly state: ProbedState;
      };
}): { readonly kind: 'recorded' } | { readonly kind: 'refused'; readonly message: string } => {
  try {
    if (input.change.kind === 'remove') {
      removeInstallationProfileRecord(input.configDirectory);
    } else {
      writeInstallationProfileRecord(input.configDirectory, {
        profile: input.change.profile,
        stateDirectory: input.change.state.directory,
      });
    }
    return { kind: 'recorded' };
  } catch (cause) {
    return {
      kind: 'refused',
      message: `The install profile record ${installationProfileRecordPath(input.configDirectory)} could not be ${input.change.kind === 'remove' ? 'removed' : 'written'}${errnoSuffix(cause)}. The install profile did not change.`,
    };
  }
};
