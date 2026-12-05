import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';
import type { installationLayoutEnvironmentKeys } from '../control/src/lifecycle/installation-layout.ts';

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

export const toolLocationVariables = [
  'COREPACK_HOME',
  'PNPM_HOME',
  'NPM_CONFIG_USERCONFIG',
  'npm_config_cache',
  'XDG_CACHE_HOME',
] as const;

type ToolLocationVariable = (typeof toolLocationVariables)[number];

const realToolLocations = (
  env: NodeJS.ProcessEnv,
): Readonly<Partial<Record<ToolLocationVariable, string>>> => {
  const home = homedir();
  const windows = process.platform === 'win32';
  const localAppData = present(env.LOCALAPPDATA) ?? path.join(home, 'AppData', 'Local');
  const cache = present(env.XDG_CACHE_HOME) ?? path.join(home, '.cache');
  const pnpmData = (): string => {
    const data = present(env.XDG_DATA_HOME);
    if (data !== undefined) return path.join(data, 'pnpm');
    if (process.platform === 'darwin') return path.join(home, 'Library', 'pnpm');
    return windows ? path.join(localAppData, 'pnpm') : path.join(home, '.local', 'share', 'pnpm');
  };
  return {
    COREPACK_HOME: path.join(
      present(env.XDG_CACHE_HOME) ?? present(env.LOCALAPPDATA) ?? (windows ? localAppData : cache),
      'node',
      'corepack',
    ),
    PNPM_HOME: pnpmData(),
    NPM_CONFIG_USERCONFIG: path.join(home, '.npmrc'),
    npm_config_cache: windows ? path.join(localAppData, 'npm-cache') : path.join(home, '.npm'),
    ...(windows ? {} : { XDG_CACHE_HOME: cache }),
  };
};

export const toolLocations = (env: NodeJS.ProcessEnv): Readonly<Record<string, string>> =>
  Object.fromEntries(
    toolLocationVariables.flatMap((name) => {
      const value = present(env[name]);
      return value === undefined ? [] : [[name, value]];
    }),
  );

const runtimeVariablePrefix = 'STENDAR_LOCAL_RUNTIME_';

export const isolateHome = (
  env: NodeJS.ProcessEnv,
): { readonly home: IsolatedHome; readonly restore: () => void } => {
  const original = { ...env };
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'stendar-test-home-')));
  const home: IsolatedHome = { root, keychainService: `stendar-test-${path.basename(root)}` };
  const real = realToolLocations(original);
  for (const name of toolLocationVariables) {
    const location = real[name];
    if (present(original[name]) === undefined && location !== undefined) env[name] = location;
  }
  for (const name of Object.keys(env)) {
    if (name.startsWith(runtimeVariablePrefix)) delete env[name];
  }
  Object.assign(env, homeVariables(root));
  env.STENDAR_LOCAL_RUNTIME_SECRET_SERVICE = home.keychainService;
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

export default function setup(project: Pick<TestProject, 'provide'>): () => void {
  const { home, restore } = isolateHome(process.env);
  project.provide('isolatedHome', home);
  return restore;
}
