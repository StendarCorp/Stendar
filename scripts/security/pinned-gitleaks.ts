import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PRE_COMMIT_HOOK = fileURLToPath(new URL('../../.githooks/pre-commit', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const resolveGitleaksBinary = (): string => {
  const resolved = spawnSync(
    'bash',
    ['-c', `source "${PRE_COMMIT_HOOK}"; install_gitleaks; printf '%s\\n' "\${GITLEAKS_BIN}"`],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  if (resolved.status !== 0) {
    throw new Error(resolved.stderr || 'Unable to resolve pinned gitleaks');
  }
  const binary = resolved.stdout.trim().split('\n').at(-1);
  if (!binary) throw new Error('Pinned gitleaks path was empty');
  return binary;
};
