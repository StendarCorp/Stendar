const machine = ['PATH', 'HOME', 'TMPDIR'];
const network = [
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_ENV_PROXY',
];
const packageManager = [
  'COREPACK_ENABLE_DOWNLOAD_PROMPT',
  'COREPACK_HOME',
  'PNPM_HOME',
  'XDG_CACHE_HOME',
];

const passing = (names: readonly string[]): Record<string, string> =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );

export const javaEnvironment = () => passing([...machine, 'JAVA_HOME']);

export const pnpmEnvironment = () => ({
  ...passing([...machine, ...network, ...packageManager]),
  CI: 'true',
  TURBO_TELEMETRY_DISABLED: '1',
  pnpm_config_verify_deps_before_run: 'false',
});
