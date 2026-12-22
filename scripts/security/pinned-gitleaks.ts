import { execFile, type ExecFileException } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { downloadLimits } from './pinned-download.ts';

const run = promisify(execFile);

const checkout = fileURLToPath(new URL('../../', import.meta.url));

export const installPinnedGitleaks = async ({
  repository = checkout,
  setupSeconds = downloadLimits.setupSeconds,
  env = process.env,
}: {
  readonly repository?: string;
  readonly setupSeconds?: number;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Promise<string> => {
  const { stdout } = await run(
    'bash',
    ['-c', `source .githooks/pre-commit; install_gitleaks; printf '%s' "\${GITLEAKS_BIN}"`],
    { cwd: repository, env, timeout: setupSeconds * 1000 },
  ).catch((cause: ExecFileException) => {
    throw new Error(
      cause.killed === true
        ? `installing it took longer than ${setupSeconds} seconds`
        : String(cause.stderr || cause.message),
      { cause },
    );
  });
  return stdout;
};
