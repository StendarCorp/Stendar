import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';
import type { installationLayoutEnvironmentKeys } from '../control/src/lifecycle/installation-layout.ts';
import { anchorTestClock } from './test-clock-option.ts';

export const isolatedHomeSetup = fileURLToPath(import.meta.url);

export interface IsolatedHome {
  readonly root: string;
  readonly keychainService: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    readonly isolatedHome: IsolatedHome;
  }
}

type HomeVariable = (typeof installationLayoutEnvironmentKeys)[number] | 'XDG_DATA_HOME';

const homeVariables = (root: string): Readonly<Record<HomeVariable, string>> => {
  const drive = path.parse(root).root.replace(/[\\/]$/u, '');
  return {
    HOME: root,
    USERPROFILE: root,
    HOMEDRIVE: drive,
    HOMEPATH: root.slice(drive.length),
    APPDATA: path.join(root, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(root, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(root, '.config'),
    XDG_STATE_HOME: path.join(root, '.local', 'state'),
    XDG_DATA_HOME: path.join(root, '.local', 'share'),
  };
};

const present = (value: string | undefined): string | undefined =>
  value === undefined || value === '' ? undefined : value;

const homeVariableNames = Object.keys(homeVariables(tmpdir()));

const toolLocationVariables = [
  'COREPACK_HOME',
  'PNPM_HOME',
  'pnpm_config_cache_dir',
  'NPM_CONFIG_USERCONFIG',
  'npm_config_cache',
] as const;

type ToolLocationVariable = (typeof toolLocationVariables)[number];

const realToolLocations = (
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Readonly<Record<ToolLocationVariable, string>> => {
  const windows = platform === 'win32';
  const home = present(windows ? env.USERPROFILE : env.HOME) ?? homedir();
  const localAppData = present(env.LOCALAPPDATA);
  const cache = present(env.XDG_CACHE_HOME);
  const pnpmData = (): string => {
    const data = present(env.XDG_DATA_HOME);
    if (data !== undefined) return path.join(data, 'pnpm');
    if (platform === 'darwin') return path.join(home, 'Library', 'pnpm');
    if (!windows) return path.join(home, '.local', 'share', 'pnpm');
    return localAppData === undefined ? path.join(home, '.pnpm') : path.join(localAppData, 'pnpm');
  };
  const pnpmCache = (): string => {
    if (cache !== undefined) return path.join(cache, 'pnpm');
    if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'pnpm');
    if (!windows) return path.join(home, '.cache', 'pnpm');
    return localAppData === undefined
      ? path.join(home, '.pnpm-cache')
      : path.join(localAppData, 'pnpm-cache');
  };
  return {
    COREPACK_HOME: path.join(
      cache ?? localAppData ?? path.join(home, windows ? path.join('AppData', 'Local') : '.cache'),
      'node',
      'corepack',
    ),
    PNPM_HOME: pnpmData(),
    pnpm_config_cache_dir: pnpmCache(),
    NPM_CONFIG_USERCONFIG: path.join(home, '.npmrc'),
    npm_config_cache: windows
      ? path.join(localAppData ?? path.join(home, 'AppData', 'Local'), 'npm-cache')
      : path.join(home, '.npm'),
  };
};

const absentEntryCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR']);

const runtimeVariablePrefix = 'STENDAR_LOCAL_RUNTIME_';
const keychainServiceVariable = `${runtimeVariablePrefix}SECRET_SERVICE`;

export const isolatedChildEnvironment = (
  env: NodeJS.ProcessEnv = process.env,
): Readonly<Record<string, string>> =>
  Object.fromEntries(
    [...homeVariableNames, keychainServiceVariable, ...toolLocationVariables].flatMap((name) => {
      const value = present(env[name]);
      return value === undefined ? [] : [[name, value]];
    }),
  );

export interface TestHost {
  readonly platform: NodeJS.Platform;
  readonly systemInstallation: () => boolean;
}

export const isolateHome = (
  env: NodeJS.ProcessEnv,
  host: TestHost,
): { readonly home: IsolatedHome; readonly restore: () => void } => {
  if (host.platform === 'linux' && host.systemInstallation()) {
    throw new Error(
      'This computer runs Stendar as a system service, and every build from this checkout uses that install, so the tests would reach it. Run the tests on a computer or in a container without the system install.',
    );
  }
  const original = { ...env };
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'stendar-test-home-')));
  const home: IsolatedHome = { root, keychainService: `stendar-test-${path.basename(root)}` };
  const real = realToolLocations(original, host.platform);
  for (const name of toolLocationVariables) {
    if (present(original[name]) === undefined) env[name] = real[name];
  }
  for (const name of Object.keys(env)) {
    if (name.startsWith(runtimeVariablePrefix)) delete env[name];
  }
  Object.assign(env, homeVariables(root));
  env[keychainServiceVariable] = home.keychainService;
  return {
    home,
    restore: () => {
      for (const name of Object.keys(env)) {
        if (!(name in original)) delete env[name];
      }
      Object.assign(env, original);
      rmSync(root, { recursive: true, force: true });
    },
  };
};

const repositoryRoot = path.resolve(import.meta.dirname, '..');

const repositoryRootConfigs: ReadonlySet<string> = new Set([
  'vitest.config.ts',
  'tests/integration/vitest.config.ts',
  'scripts/ci/mutation/vitest.config.ts',
]);

const repositoryRootProblem = (run: {
  readonly root: string;
  readonly config: string | false | undefined;
}): string | undefined => {
  if (path.resolve(run.root) !== repositoryRoot) return undefined;
  const config =
    typeof run.config === 'string'
      ? path.relative(repositoryRoot, run.config).split(path.sep).join('/')
      : 'no config file';
  return repositoryRootConfigs.has(config)
    ? undefined
    : `This run starts at the repository root with ${config}, so a stalled test file would have no name in the log and no limit. Leave out --config to run the root tests, or start a package's tests from its own directory.`;
};

export const testClockProjectProblem = (config: {
  readonly pool: string;
  readonly env?: Readonly<Record<string, unknown>> | undefined;
}): string | undefined => {
  if (config.pool !== 'forks') {
    return `This Vitest project runs its tests in the ${config.pool} pool, which starts no process of its own for them, so they would read the real clock instead of the test clock. Use the forks pool.`;
  }
  if (config.env !== undefined && Object.hasOwn(config.env, 'NODE_OPTIONS')) {
    return 'This Vitest project sets NODE_OPTIONS in test.env, which replaces the Node options that start each test process on the test clock. Pass Node flags through test.execArgv instead.';
  }
  return undefined;
};

export default async function setup(
  project: Pick<TestProject, 'provide' | 'config' | 'vitest'>,
): Promise<() => void> {
  const problem =
    testClockProjectProblem(project.config) ??
    repositoryRootProblem({
      root: project.config.root,
      config: project.vitest.vite.config.configFile,
    });
  if (problem !== undefined) {
    throw new Error(problem);
  }
  const { SYSTEM_INSTALLATION } = await import('../control/src/lifecycle/system-installation.ts');
  const { home, restore } = isolateHome(process.env, {
    platform: process.platform,
    systemInstallation: () => {
      try {
        lstatSync(SYSTEM_INSTALLATION.unitPath);
        return true;
      } catch (cause) {
        return !(cause instanceof Error && 'code' in cause && absentEntryCodes.has(cause.code));
      }
    },
  });
  const restoreClock = anchorTestClock(process.env);
  project.provide('isolatedHome', home);
  return () => {
    restoreClock();
    restore();
  };
}
