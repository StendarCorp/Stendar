import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const relayAndPage = ['--filter', '@stendar/relay...', '--filter', '@stendar/phone-page...'];

const hostSettings = [
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
] as const;

const tools = mkdtempSync(join(tmpdir(), 'stendar-relay-build-'));
const toolBin = join(tools, 'bin');
const corepack = join(toolBin, 'corepack');

const stepEnvironment = (own: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const name of hostSettings) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    ...env,
    PATH: `${toolBin}${delimiter}${process.env.PATH ?? ''}`,
    NODE_V8_COVERAGE: undefined,
    ...own,
  };
};

const run = (command: string, args: readonly string[], env: NodeJS.ProcessEnv): void => {
  const step = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });
  if (step.error || step.status !== 0) {
    throw new Error(
      `The relay host build stopped: ${[command, ...args].join(' ')} exited with ${step.status ?? step.signal ?? 'no status'}. Check the output above.`,
      { cause: step.error },
    );
  }
};

try {
  run(
    process.execPath,
    ['scripts/ci/install-corepack.ts'],
    stepEnvironment({ npm_config_prefix: tools }),
  );
  const pnpm = stepEnvironment({ COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' });
  run(corepack, ['pnpm', 'install', '--frozen-lockfile', ...relayAndPage], pnpm);
  run(corepack, ['pnpm', ...relayAndPage, 'run', 'build'], pnpm);
} finally {
  rmSync(tools, { recursive: true, force: true });
}
