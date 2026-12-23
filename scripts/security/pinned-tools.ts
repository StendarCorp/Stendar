import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TLA2TOOLS } from '../../formal/check.ts';
import { resolveGitleaksBinary } from './pinned-gitleaks.ts';

const checkout = fileURLToPath(new URL('../../', import.meta.url));

const bash = (script: string, ...args: readonly string[]): string =>
  execFileSync('bash', ['-c', script, 'pinned-tools', ...args], {
    cwd: checkout,
    encoding: 'utf8',
  });

export const isPinned = (bytes: Buffer, sha256: string): boolean =>
  createHash('sha256').update(bytes).digest('hex') === sha256;

const modelChecker = (): string =>
  join(
    bash('git rev-parse --path-format=absolute --git-common-dir').trim(),
    `tools/tla2tools/${TLA2TOOLS.version}/tla2tools.jar`,
  );

const readyModelChecker = (): void => {
  const path = modelChecker();
  if (existsSync(path) && isPinned(readFileSync(path), TLA2TOOLS.sha256)) return;
  mkdirSync(dirname(path), { recursive: true });
  const staging = mkdtempSync(`${path}.`);
  try {
    const received = join(staging, 'tla2tools.jar');
    bash('exec bash scripts/security/download.sh "$1" "$2"', TLA2TOOLS.url, received);
    if (!isPinned(readFileSync(received), TLA2TOOLS.sha256))
      throw new Error(`${TLA2TOOLS.url} does not match its pinned SHA-256`);
    renameSync(received, path);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
};

const gitleaks = (): { readonly path: string; readonly sha256: string } => {
  const [path = '', sha256 = ''] = bash(
    'source .githooks/pre-commit; resolve_gitleaks_install_target; printf "%s\\n" "${GITLEAKS_BIN}" "${GITLEAKS_PROGRAM_SHA256}"',
  ).split('\n');
  return { path, sha256 };
};

export const pinnedTools = {
  gitleaks: { locate: gitleaks, ready: resolveGitleaksBinary },
  tla2tools: {
    locate: () => ({ path: modelChecker(), sha256: TLA2TOOLS.sha256 }),
    ready: readyModelChecker,
  },
} as const;

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [name, { ready }] of Object.entries(pinnedTools)) {
    try {
      ready();
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message.trim() : String(cause);
      console.error(`${name} is not ready, so every test that uses it fails: ${reason}`);
      if (!process.argv.includes('--before-tests')) process.exitCode = 1;
    }
  }
}
