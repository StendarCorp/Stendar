import type { Command } from 'commander';
import { DiagnosticReferenceSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  DISCLOSURE_DIAGNOSTICS_RETAINED_ENTRIES,
  resolveInstallationLayout,
} from '@stendar/control/lifecycle';
import {
  clearDisclosureDiagnostics,
  findDisclosureDiagnostic,
} from '@stendar/control/lifecycle/assembly';
import {
  clearDaemonLog,
  systemInstallationPresent,
  readInstallationProfileRecord,
  runningBuild,
} from '@stendar/client-protocol/installation';
import { reportInvalidInstallationPaths, reportResult } from './curated-support.js';
import { integrationExitCodes, reportCommandFailure, type IntegrationRuntime } from './execute.js';

const locatedStateDirectoryOrReport = (runtime: IntegrationRuntime): string | undefined => {
  const layout = resolveInstallationLayout({
    build: runningBuild(),
    platform: runtime.platform,
    env: runtime.env,
    systemInstallation: systemInstallationPresent,
    profileRecord: readInstallationProfileRecord,
  });
  if (layout.kind === 'located') return layout.stateDirectory;
  reportInvalidInstallationPaths(runtime, layout);
  return undefined;
};

export const registerDiagnosticsCommands = (
  program: Command,
  runtime: IntegrationRuntime,
): void => {
  const diagnostics = program
    .command('diagnostics')
    .description('Look up and clear local disclosure diagnostics');
  diagnostics.command('show <reference>').action((value: string) => {
    const parsed = DiagnosticReferenceSchema.safeParse(value);
    if (!parsed.success) {
      reportCommandFailure(
        runtime,
        integrationExitCodes.rejection,
        'The diagnostic reference is not valid. Use the reference printed after "Disclosure failed."',
      );
      return;
    }
    const reference = parsed.data;
    const directory = locatedStateDirectoryOrReport(runtime);
    if (directory === undefined) return;
    let found: ReturnType<typeof findDisclosureDiagnostic>;
    try {
      found = findDisclosureDiagnostic({
        stateDirectory: directory,
        diagnosticReference: reference,
      });
    } catch {
      reportCommandFailure(
        runtime,
        integrationExitCodes.protocolError,
        'The local diagnostics file cannot be read.',
      );
      return;
    }
    if (found.kind === 'unreadable') {
      reportCommandFailure(
        runtime,
        integrationExitCodes.protocolError,
        `No readable local diagnostic has the reference ${reference}, and an entry in the local diagnostics file cannot be read.`,
      );
      return;
    }
    if (found.kind === 'absent') {
      reportResult(runtime, integrationExitCodes.rejection, { kind: 'unknown' });
      runtime.stderr.write(
        `No local diagnostic has the reference ${reference}. Local diagnostics keep the newest ${DISCLOSURE_DIAGNOSTICS_RETAINED_ENTRIES.toLocaleString('en-US')} entries.\n`,
      );
      return;
    }
    reportResult(runtime, integrationExitCodes.success, {
      kind: 'disclosure-diagnostic',
      diagnostic: found.diagnostic,
    });
  });
  diagnostics.command('clear').action(() => {
    const directory = locatedStateDirectoryOrReport(runtime);
    if (directory === undefined) return;
    try {
      clearDisclosureDiagnostics(directory);
      clearDaemonLog(directory);
    } catch {
      reportCommandFailure(
        runtime,
        integrationExitCodes.protocolError,
        'The local diagnostics file cannot be deleted.',
      );
      return;
    }
    reportResult(runtime, integrationExitCodes.success, { kind: 'diagnostics-cleared' });
  });
};
