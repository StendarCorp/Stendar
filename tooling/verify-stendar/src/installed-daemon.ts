import { internalRoleArguments } from '@stendar/cli/release';
import type { InstalledRelease, ProductLaunch } from './types.js';

export function releaseDaemonLaunch(release: InstalledRelease): ProductLaunch {
  return { command: release.program, args: [internalRoleArguments.daemon] };
}
