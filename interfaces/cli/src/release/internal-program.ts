import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  programLayout,
  shippedProgramPath,
  type ProgramLayout,
} from '@stendar/control/resources/packaged';
import { internalRoleArguments, type InternalRole } from './release-layout.js';

const builtProgramEntries = {
  daemon: () => createRequire(import.meta.url).resolve('local-runtime'),
  'credential-writer': () =>
    fileURLToPath(new URL('../bin/stendar-credential-writer.js', import.meta.url)),
  'lock-holder': () => fileURLToPath(new URL('../bin/stendar-lock-holder.js', import.meta.url)),
} as const satisfies Readonly<Record<InternalRole, () => string>>;

export interface InternalProgramLaunch {
  readonly command: string;
  readonly args: readonly string[];
}

export class ReleaseFilesMissing extends Error {
  override readonly name = 'ReleaseFilesMissing';

  constructor(detail: string, options?: ErrorOptions) {
    super(detail, options);
  }
}

export function internalProgramLaunchIn(
  layout: ProgramLayout,
  role: InternalRole,
  args: readonly string[] = [],
): InternalProgramLaunch {
  if (layout.kind === 'release' && layout.shipped.kind !== 'release') {
    throw new ReleaseFilesMissing(
      `${layout.program} cannot start the ${role} program, because ${layout.shipped.detail}. Run the ${shippedProgramPath} of an unpacked Stendar release, which holds every file the release ships beside it.`,
    );
  }
  const leading =
    layout.kind === 'release' ? internalRoleArguments[role] : builtProgramEntries[role]();
  return { command: process.execPath, args: [leading, ...args] };
}

export function internalProgramLaunch(
  role: InternalRole,
  args: readonly string[] = [],
): InternalProgramLaunch {
  return internalProgramLaunchIn(programLayout, role, args);
}
