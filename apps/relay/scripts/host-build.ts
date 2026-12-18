import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const relayAndPage = ['--filter', '@stendar/relay...', '--filter', '@stendar/phone-page...'];

const tools = mkdtempSync(join(tmpdir(), 'stendar-relay-build-'));
const toolBin = join(tools, 'bin');
const corepack = join(toolBin, 'corepack');
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: `${toolBin}${delimiter}${process.env.PATH ?? ''}`,
  COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
};

const run = (command: string, args: readonly string[], extra: NodeJS.ProcessEnv = {}): void => {
  const step = spawnSync(command, args, { cwd: root, env: { ...env, ...extra }, stdio: 'inherit' });
  if (step.error || step.status !== 0) {
    throw new Error(
      `The relay host build stopped: ${[command, ...args].join(' ')} exited with ${step.status ?? step.signal ?? 'no status'}. Check the output above.`,
      { cause: step.error },
    );
  }
};

try {
  run(process.execPath, ['scripts/ci/install-corepack.ts'], { npm_config_prefix: tools });
  run(corepack, ['pnpm', 'install', '--frozen-lockfile', ...relayAndPage]);
  run(corepack, ['pnpm', ...relayAndPage, 'run', 'build']);
} finally {
  rmSync(tools, { recursive: true, force: true });
}
