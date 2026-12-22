import { fileURLToPath } from 'node:url';

const preload = fileURLToPath(new URL('closed-network-preload.ts', import.meta.url));
const closedNetworkOption = `--require=${JSON.stringify(preload)}`;

const proxyVariables = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const;
const directVariables = ['NO_PROXY', 'no_proxy'] as const;
const computerVariables = [
  'HOME',
  'USERPROFILE',
  'NODE_OPTIONS',
  ...proxyVariables,
  ...directVariables,
] as const;
const computerVariable = 'STENDAR_TEST_COMPUTER_ENVIRONMENT';

const closedProxy = 'http://tests-have-no-outside-network.invalid:9';
const thisComputer = 'localhost,127.0.0.1,::1';

const closedVariables = (nodeOptions: string): Readonly<Record<string, string>> => ({
  NODE_OPTIONS: nodeOptions,
  ...Object.fromEntries(proxyVariables.map((name) => [name, closedProxy])),
  ...Object.fromEntries(directVariables.map((name) => [name, thisComputer])),
});

export const closedNetwork = ({
  NODE_OPTIONS: nodeOptions = '',
}: NodeJS.ProcessEnv): Readonly<Record<string, string>> =>
  closedVariables(
    nodeOptions.includes(closedNetworkOption)
      ? nodeOptions
      : `${nodeOptions} ${closedNetworkOption}`.trim(),
  );

export const computerSettings = (env: NodeJS.ProcessEnv): Readonly<Record<string, string>> => ({
  [computerVariable]:
    env[computerVariable] ??
    JSON.stringify(Object.fromEntries(computerVariables.map((name) => [name, env[name]]))),
});

export const computerEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const { [computerVariable]: saved, ...computer } = env;
  if (saved === undefined) return computer;
  for (const name of computerVariables) delete computer[name];
  Object.assign(computer, JSON.parse(saved));
  return computer;
};

export const closedNetworkOf = (env: NodeJS.ProcessEnv): Readonly<Record<string, string>> =>
  env.HTTPS_PROXY === closedProxy ? closedVariables(closedNetworkOption) : {};
