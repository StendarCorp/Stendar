import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  internalProgramLaunch,
  internalProgramLaunchIn,
  ReleaseFilesMissing,
} from '../src/release/internal-program.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const moduleDirectory = path.join(packageRoot, 'src');

describe('starting the daemon and the credential writer as children of a build that ships files', () => {
  it('launches the daemon entry that the local-runtime package declares, with this Node', () => {
    const declared = createRequire(path.join(packageRoot, 'package.json')).resolve('local-runtime');

    expect(internalProgramLaunch('daemon', ['--secret-fd', '3'])).toEqual({
      command: process.execPath,
      args: [declared, '--secret-fd', '3'],
    });
  });

  it.each(['credential-writer', 'lock-holder'] as const)(
    'launches the %s file that the same build ships beside the CLI modules',
    (role) => {
      const launch = internalProgramLaunch(role, ['first', 'second']);
      const [entry, ...rest] = launch.args;
      const shipped = path.join(packageRoot, 'dist', path.relative(moduleDirectory, String(entry)));

      expect({ command: launch.command, rest }).toEqual({
        command: process.execPath,
        rest: ['first', 'second'],
      });
      expect(existsSync(shipped), `${shipped} is not built`).toBe(true);
    },
  );
});

describe('starting a program of a release that is not complete beside the running program', () => {
  const program = '/opt/stendar/bin/stendar';

  it('refuses to start the daemon and names the shipped path that is missing', () => {
    const attempt = () =>
      internalProgramLaunchIn(
        {
          kind: 'release',
          program,
          shipped: { kind: 'not-a-release', detail: '/opt/stendar/README.md is missing' },
        },
        'daemon',
      );

    expect(attempt).toThrow(ReleaseFilesMissing);
    expect(attempt).toThrow('/opt/stendar/README.md is missing');
  });

  it('starts the daemon of a complete release with the argument that runs it', () => {
    expect(
      internalProgramLaunchIn(
        { kind: 'release', program, shipped: { kind: 'release', root: '/opt/stendar' } },
        'daemon',
        ['--secret-fd', '3'],
      ),
    ).toEqual({ command: process.execPath, args: ['__daemon', '--secret-fd', '3'] });
  });
});
