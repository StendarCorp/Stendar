import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../../', import.meta.url));

const inHook = (script: string, ...args: readonly string[]): string =>
  execFileSync(
    'bash',
    ['-c', `source .githooks/pre-commit; ${script}`, 'pinned-gitleaks', ...args],
    {
      cwd: checkout,
      encoding: 'utf8',
    },
  );

export const saveGitleaksArchive = (): void => {
  inHook('save_gitleaks_archive');
};

let unpacked: string | undefined;

export const resolveGitleaksBinary = (): string => {
  unpacked ??= inHook(
    'unpack_gitleaks "$1"; printf "%s" "${GITLEAKS_BIN}"',
    mkdtempSync(join(homedir(), 'gitleaks-')),
  );
  return unpacked;
};
