import { fileURLToPath } from 'node:url';
import { downloadLimits, runProgram } from './pinned-download.ts';

const checkout = fileURLToPath(new URL('../../', import.meta.url));

export const installPinnedGitleaks = ({
  repository = checkout,
  setupSeconds = downloadLimits.setupSeconds,
  env = process.env,
}: {
  readonly repository?: string;
  readonly setupSeconds?: number;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Promise<string> =>
  runProgram(
    'bash',
    ['-c', `source .githooks/pre-commit; install_gitleaks; printf '%s' "\${GITLEAKS_BIN}"`],
    { cwd: repository, env, timeoutSeconds: setupSeconds },
  );
