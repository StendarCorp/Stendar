import { fileURLToPath } from 'node:url';

const preload = fileURLToPath(new URL('closed-network-preload.ts', import.meta.url));
const closedNetworkOption = `--require=${JSON.stringify(preload)}`;

const proxyVariables = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const;
const directVariables = ['NO_PROXY', 'no_proxy'] as const;
const changedVariables = ['NODE_OPTIONS', ...proxyVariables, ...directVariables] as const;
const openNetworkVariable = 'STENDAR_TEST_OPEN_NETWORK';

const closedProxy = 'http://tests-have-no-outside-network.invalid:9';
const thisComputer = 'localhost,127.0.0.1,::1';

const withVariables = (
  env: NodeJS.ProcessEnv,
  values: Readonly<Record<string, unknown>>,
): NodeJS.ProcessEnv => {
  const changed = { ...env };
  for (const name of changedVariables) {
    const value = values[name];
    if (typeof value === 'string') changed[name] = value;
    else delete changed[name];
  }
  return changed;
};

export const withOutsideNetwork = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const { [openNetworkVariable]: saved, ...rest } = env;
  return saved === undefined ? rest : withVariables(rest, JSON.parse(saved));
};

const closedVariables = (nodeOptions: string): Readonly<Record<string, string>> => ({
  NODE_OPTIONS: nodeOptions,
  ...Object.fromEntries(proxyVariables.map((name) => [name, closedProxy])),
  ...Object.fromEntries(directVariables.map((name) => [name, thisComputer])),
});

export const withoutOutsideNetwork = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const open = withOutsideNetwork(env);
  return {
    ...open,
    ...closedVariables([open.NODE_OPTIONS, closedNetworkOption].filter(Boolean).join(' ')),
    [openNetworkVariable]: JSON.stringify(
      Object.fromEntries(changedVariables.map((name) => [name, open[name]])),
    ),
  };
};

export const closedNetworkOf = (env: NodeJS.ProcessEnv): Readonly<Record<string, string>> =>
  env[openNetworkVariable] === undefined ? {} : closedVariables(closedNetworkOption);
