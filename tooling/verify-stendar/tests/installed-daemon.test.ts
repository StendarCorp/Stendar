import { internalRoleArguments } from '@stendar/cli/release';
import { describe, expect, it } from 'vitest';

import { releaseDaemonLaunch } from '../src/installed-daemon.js';
import type { InstalledRelease } from '../src/types.js';

const release: InstalledRelease = {
  root: '/opt/stendar/stendar-0.1.0-beta.3',
  bin: '/opt/stendar/stendar-0.1.0-beta.3/bin',
  program: '/opt/stendar/stendar-0.1.0-beta.3/bin/stendar',
};

describe('running an installed release under verification', () => {
  it('starts the daemon as the internal role of the release program, which carries the daemon inside it', () => {
    expect(releaseDaemonLaunch(release)).toStrictEqual({
      command: release.program,
      args: [internalRoleArguments.daemon],
    });
  });
});
