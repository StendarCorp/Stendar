import {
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
  | { readonly kind: 'unreadable'; readonly message: string };

const setupStopped = 'Setup stopped before it started the daemon.';

export class TiedState {
  readonly #directory: string;

  private constructor(directory: string) {
    this.#directory = directory;
  }

  get directory(): string {
    return this.#directory;
  }

  static probe(input: StateDirectories): StateProbe {
    const { stateDirectory, configDirectory } = input;
    return readSetupReleaseRecord(configDirectory).kind === 'absent' &&
      readEnrollmentClient(configDirectory).kind === 'absent'
      ? {
          kind: 'untied',
          message: `Setup found Stendar's database in ${stateDirectory}, and neither ${setupReleaseRecordPath(configDirectory)} nor ${enrollmentClientPath(configDirectory)} ties it to this install, so another build may have set it up. Move ${stateDirectory} aside, or restore the config directory that set it up, then run setup again.`,
        }
      : { kind: 'tied', tied: new TiedState(stateDirectory) };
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

  static probe(input: StateDirectories): StateProbe {
    let holds: boolean;
    try {
      holds = installationHoldsState(input.stateDirectory);
    } catch (cause) {
      return {
        kind: 'unreadable',
        message: `Setup could not check whether ${input.stateDirectory} holds Stendar's database${errnoSuffix(cause)}. Make that directory readable, or move it away.`,
      };
    }
    return holds
      ? TiedState.probe(input)
      : { kind: 'empty', empty: new EmptyState(input.stateDirectory) };
  }
}

export const probeState = (input: StateDirectories): StateProbe => EmptyState.probe(input);

export type ProbedState = EmptyState | TiedState;

export const unownedStateRefusal = (probed: StateProbe): StateRefusal | undefined => {
  switch (probed.kind) {
    case 'unreadable':
      return {
        code: integrationExitCodes.protocolError,
        message: `${probed.message} ${setupStopped}`,
      };
    case 'untied':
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
  layout: StateDirectories,
): StateRefusal | undefined => {
  const probed = probeState(layout);
  if (probed.kind !== 'empty') return unownedStateRefusal(probed);
  const { stamp } = release;
  try {
    writeSetupReleaseRecord(layout.configDirectory, {
      release: stamp.kind === 'release' ? stamp.version : 'development',
      stateDirectory: probed.empty.directory,
    });
    return undefined;
  } catch (cause) {
    return {
      code: integrationExitCodes.protocolError,
      message: `The setup release record ${setupReleaseRecordPath(layout.configDirectory)} could not be written${errnoSuffix(cause)}. ${setupStopped}`,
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
