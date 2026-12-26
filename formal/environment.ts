import { resolve } from 'node:path';

const machine = ['PATH', 'HOME', 'TMPDIR'];
const network = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'NO_PROXY',
  'no_proxy',
  'CURL_CA_BUNDLE',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_ENV_PROXY',
];
const packageManager = [
  'COREPACK_ENABLE_DOWNLOAD_PROMPT',
  'COREPACK_HOME',
  'NPM_CONFIG_USERCONFIG',
  'PNPM_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'npm_config_cache',
  'pnpm_config_cache_dir',
];

const places = new Set([
  'npm_config_store_dir',
  'npm_config_userconfig',
  'pnpm_config_store_dir',
  'CURL_CA_BUNDLE',
  'HOME',
  'JAVA_HOME',
  'NODE_EXTRA_CA_CERTS',
  'NPM_CONFIG_CACHE',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'STENDAR_TLA2TOOLS_JAR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  ...packageManager.filter((name) => name !== 'COREPACK_ENABLE_DOWNLOAD_PROMPT'),
]);

const isRelative = (path: string) => !/^(?:[~/]|$)|\$\{/u.test(path);

const passing = (names: readonly string[]): Record<string, string> =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = process.env[name];
      if (value === undefined) return [];
      return [[name, places.has(name) && isRelative(value) ? resolve(value) : value]];
    }),
  );

export const callerEnvironment = (): NodeJS.ProcessEnv => ({
  ...process.env,
  ...passing([...places]),
});

export const javaEnvironment = () => passing([...machine, 'JAVA_HOME']);

export const downloadEnvironment = () =>
  passing([...machine, ...network, 'XDG_CACHE_HOME', 'STENDAR_TLA2TOOLS_JAR']);

export const pnpmEnvironment = () => ({
  ...passing([...machine, ...packageManager]),
  CI: 'true',
  TURBO_TELEMETRY_DISABLED: '1',
  pnpm_config_verify_deps_before_run: 'false',
});

export const scriptTestEnvironment = (jar: string) => ({
  ...pnpmEnvironment(),
  ...passing([...network, 'JAVA_HOME']),
  STENDAR_TLA2TOOLS_JAR: jar,
});
