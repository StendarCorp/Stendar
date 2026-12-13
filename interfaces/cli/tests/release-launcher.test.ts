import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { releaseLauncherDispatch } from '../src/release/release-launcher.js';
import { releaseLauncherNames, releaseLauncherProgram } from '@stendar/control/resources/packaged';
import { internalRoleArguments } from '../src/release/release-layout.js';

const program = '/opt/stendar/current/bin/stendar';

describe('the release program picks what to run from how it was invoked', () => {
  it.each(releaseLauncherNames)(
    'runs %s when that is the name it was invoked by, keeping the caller arguments',
    (name) => {
      const invoked = path.join('/usr/local/bin', name);

      expect(releaseLauncherDispatch([program, invoked, '--automation'])).toEqual({
        kind: 'program',
        program: name,
        argv: [program, invoked, '--automation'],
      });
    },
  );

  it('runs the command of the name it was invoked by, not the name of the program file it is', () => {
    expect(releaseLauncherDispatch([program, 'stendar-mcp-stdio'])).toEqual({
      kind: 'program',
      program: 'stendar-mcp-stdio',
      argv: [program, 'stendar-mcp-stdio'],
    });
  });

  it('runs the program under its own name when the caller passed no name to run as', () => {
    expect(releaseLauncherDispatch([program])).toEqual({
      kind: 'program',
      program: releaseLauncherProgram,
      argv: [program],
    });
  });

  it.each(Object.entries(internalRoleArguments))(
    'runs the %s that the program itself spawns, taking its reserved argument out of the arguments',
    (role, reserved) => {
      expect(releaseLauncherDispatch([program, 'stendar', reserved, '--secret-fd', '3'])).toEqual({
        kind: 'program',
        program: role,
        argv: [program, 'stendar', '--secret-fd', '3'],
      });
    },
  );

  it.each(Object.values(internalRoleArguments))(
    'hands %s to an MCP command as an ordinary argument, so only the stendar command starts an internal role',
    (reserved) => {
      expect(releaseLauncherDispatch([program, 'stendar-mcp-stdio', reserved])).toEqual({
        kind: 'program',
        program: 'stendar-mcp-stdio',
        argv: [program, 'stendar-mcp-stdio', reserved],
      });
    },
  );

  it('hands a reserved argument that comes after another argument to the command', () => {
    const reserved = internalRoleArguments.daemon;

    expect(releaseLauncherDispatch([program, 'stendar', 'status', reserved])).toEqual({
      kind: 'program',
      program: releaseLauncherProgram,
      argv: [program, 'stendar', 'status', reserved],
    });
  });

  it('refuses a name that no command of the release uses, and names the commands it has', () => {
    const dispatch = releaseLauncherDispatch([program, '/usr/local/bin/stendar-helper']);

    expect(dispatch.kind).toBe('refused');
    const message = dispatch.kind === 'refused' ? dispatch.message : '';
    expect(message).toContain('stendar-helper is not a command of this Stendar release');
    expect(message).toContain('stendar, stendar-mcp-http, stendar-mcp-stdio');
  });
});
