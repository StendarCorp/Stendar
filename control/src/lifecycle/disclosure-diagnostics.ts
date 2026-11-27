import path from 'node:path';

export const DISCLOSURE_DIAGNOSTICS_RETAINED_ENTRIES = 1000;

export const disclosureDiagnosticsPath = (stateDirectory: string): string =>
  path.join(stateDirectory, 'diagnostics.v1.jsonl');

export const disclosureDiagnosticsLockPath = (stateDirectory: string): string =>
  `${disclosureDiagnosticsPath(stateDirectory)}.lock`;
