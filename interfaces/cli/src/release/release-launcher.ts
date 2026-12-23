import { basename } from 'node:path';
import {
  programLayout,
  releaseLauncherNames,
  releaseLauncherProgram,
  type ReleaseLauncherName,
} from '@stendar/control/resources/packaged';
import {
  internalRoleArguments,
  internalRoles,
  type InternalRole,
  type ReleaseProgramName,
} from './release-layout.js';

export type ReleaseLauncherDispatch =
  | {
      readonly kind: 'program';
      readonly program: ReleaseProgramName;
      readonly argv: readonly string[];
    }
  | { readonly kind: 'refused'; readonly message: string };

const launcherName = (name: string): ReleaseLauncherName | undefined =>
  releaseLauncherNames.find((candidate) => candidate === name);

const internalRole = (argument: string | undefined): InternalRole | undefined =>
  internalRoles.find((role) => internalRoleArguments[role] === argument);

export function releaseLauncherDispatch(argv: readonly string[]): ReleaseLauncherDispatch {
  const [program = releaseLauncherProgram, invoked, ...rest] = argv;
  const invokedName = basename(invoked === undefined || invoked === '' ? program : invoked);
  const name = launcherName(invokedName);
  if (name === undefined) {
    return {
      kind: 'refused',
      message: `${invokedName} is not a command of this Stendar release, which runs ${releaseLauncherNames.join(', ')}.`,
    };
  }
  const role = name === releaseLauncherProgram ? internalRole(rest[0]) : undefined;
  return role === undefined
    ? { kind: 'program', program: name, argv: [...argv] }
    : { kind: 'program', program: role, argv: [program, invokedName, ...rest.slice(1)] };
}

const releasePrograms: Readonly<Record<ReleaseProgramName, () => Promise<unknown>>> = {
  stendar: async () => (await import('../programs/stendar.js')).runStendarCli(),
  'stendar-mcp-http': async () => (await import('@stendar/mcp')).runMcpHttpServer(),
  'stendar-mcp-stdio': async () => (await import('@stendar/mcp/stdio')).runMcpStdioServer(),
  daemon: async () => (await import('local-runtime')).runDaemonProcess(),
  'credential-writer': async () =>
    (await import('../integration/credential-writer.js')).runCredentialWriter(),
  'lock-holder': async () =>
    (await import('@stendar/client-protocol/lock-helper')).runServiceLockHelper(
      process.argv.slice(2),
    ),
};

async function runReleaseLauncher(): Promise<void> {
  const dispatch = releaseLauncherDispatch(process.argv);
  if (dispatch.kind === 'refused') {
    process.stderr.write(`${dispatch.message}\n`);
    process.exitCode = 1;
    return;
  }
  process.argv = [...dispatch.argv];
  await releasePrograms[dispatch.program]();
}

if (programLayout.kind === 'release') {
  void runReleaseLauncher().catch((cause: unknown) => {
    const detail = cause instanceof Error ? (cause.stack ?? cause.message) : String(cause);
    process.stderr.write(`${detail}\n`);
    process.exitCode = 1;
  });
}
