import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, inject, it } from 'vitest';
import setup, {
  isolatedChildEnvironment,
  isolateHome,
  type IsolatedHome,
} from '../isolated-home.ts';
import { ownedForksName } from '../test-limits/owned-forks.ts';

const inside = (pathApi: typeof path, parent: string, child: string): boolean => {
  const relative = pathApi.relative(pathApi.resolve(parent), pathApi.resolve(child));
  return relative !== '' && !relative.startsWith('..') && !pathApi.isAbsolute(relative);
};

const linuxHost = { platform: 'linux', systemInstallation: () => false } as const;

const reportHome =
  'process.stdout.write(JSON.stringify([require("node:os").homedir(), process.env.STENDAR_LOCAL_RUNTIME_SECRET_SERVICE]))';

describe('a test run keeps every default install path inside its own temporary home', () => {
  it('runs with the run home as its home and no inherited install folder override, only its own keychain service', () => {
    const home: IsolatedHome = inject('isolatedHome');
    expect(homedir()).toBe(home.root);
    expect(
      Object.keys(process.env).filter((name) => name.startsWith('STENDAR_LOCAL_RUNTIME_')),
    ).toEqual(['STENDAR_LOCAL_RUNTIME_SECRET_SERVICE']);
    expect(home.keychainService).not.toBe('stendar-local-runtime');
  });

  it.each([
    ['inherits the whole environment', undefined],
    [
      'gets only PATH and the isolated child environment',
      { PATH: process.env.PATH, ...isolatedChildEnvironment() },
    ],
  ])('hands the run home and keychain service to a child process that %s', (_name, env) => {
    const home: IsolatedHome = inject('isolatedHome');
    const child = spawnSync(process.execPath, ['-e', reportHome], {
      encoding: 'utf8',
      ...(env === undefined ? {} : { env }),
    });
    expect(child.status, child.stderr).toBe(0);
    const reported: unknown = JSON.parse(child.stdout);
    expect(reported).toEqual([home.root, home.keychainService]);
  });

  it('lets a child pnpm reach its pinned version and the package store without the network', () => {
    const offline = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/proxy/iu.test(name)),
    );
    const child = spawnSync('corepack', ['pnpm', 'store', 'path'], {
      cwd: path.resolve(import.meta.dirname, '../..'),
      encoding: 'utf8',
      env: { ...offline, COREPACK_ENABLE_NETWORK: '0' },
    });
    expect(child.status, child.stderr).toBe(0);
    expect(inside(path, inject('isolatedHome').root, child.stdout.trim())).toBe(false);
  });
});

describe('the shared test home setup', () => {
  it('gives a run a fresh home, then puts the environment back and removes the home when the run ends', () => {
    const env: NodeJS.ProcessEnv = {
      HOME: '/home/real',
      STENDAR_LOCAL_RUNTIME_STATE_DIR: '/home/real/state',
      PATH: '/usr/bin',
    };
    const before = { ...env };
    const { home, restore } = isolateHome(env, linuxHost);
    expect(env).toMatchObject({
      HOME: home.root,
      USERPROFILE: home.root,
      XDG_STATE_HOME: path.join(home.root, '.local', 'state'),
      XDG_DATA_HOME: path.join(home.root, '.local', 'share'),
      STENDAR_LOCAL_RUNTIME_SECRET_SERVICE: home.keychainService,
      PATH: '/usr/bin',
    });
    expect(env.STENDAR_LOCAL_RUNTIME_STATE_DIR).toBeUndefined();
    expect(existsSync(home.root)).toBe(true);
    restore();
    expect(existsSync(home.root)).toBe(false);
    expect(env).toEqual(before);
  });

  it.each([
    [
      'linux',
      { HOME: '/home/real' },
      {
        COREPACK_HOME: '/home/real/.cache/node/corepack',
        PNPM_HOME: '/home/real/.local/share/pnpm',
        pnpm_config_cache_dir: '/home/real/.cache/pnpm',
        NPM_CONFIG_USERCONFIG: '/home/real/.npmrc',
        npm_config_cache: '/home/real/.npm',
      },
    ],
    [
      'darwin',
      { HOME: '/Users/real' },
      {
        COREPACK_HOME: '/Users/real/.cache/node/corepack',
        PNPM_HOME: '/Users/real/Library/pnpm',
        pnpm_config_cache_dir: '/Users/real/Library/Caches/pnpm',
        NPM_CONFIG_USERCONFIG: '/Users/real/.npmrc',
        npm_config_cache: '/Users/real/.npm',
      },
    ],
    [
      'win32',
      { USERPROFILE: '/Users/real', LOCALAPPDATA: '/Users/real/AppData/Local' },
      {
        COREPACK_HOME: '/Users/real/AppData/Local/node/corepack',
        PNPM_HOME: '/Users/real/AppData/Local/pnpm',
        pnpm_config_cache_dir: '/Users/real/AppData/Local/pnpm-cache',
        NPM_CONFIG_USERCONFIG: '/Users/real/.npmrc',
        npm_config_cache: '/Users/real/AppData/Local/npm-cache',
      },
    ],
  ] as const)(
    'keeps the corepack, pnpm and npm folders that %s tools use for the real home when the run moves the home',
    (platform, real, tools) => {
      const env: NodeJS.ProcessEnv = { ...real, PATH: '/usr/bin' };
      const { restore } = isolateHome(env, { platform, systemInstallation: () => false });
      try {
        expect(env).toMatchObject(tools);
      } finally {
        restore();
      }
    },
  );

  it('refuses to start a run on a Linux computer with a system install, which every build from the checkout would reach, and leaves the environment alone', () => {
    const env: NodeJS.ProcessEnv = { HOME: '/home/real', PATH: '/usr/bin' };
    expect(() => isolateHome(env, { platform: 'linux', systemInstallation: () => true })).toThrow(
      'This computer runs Stendar as a system service',
    );
    expect(env).toEqual({ HOME: '/home/real', PATH: '/usr/bin' });
  });

  it('leaves a tool folder that the developer set alone', () => {
    const env: NodeJS.ProcessEnv = { HOME: '/home/real', PNPM_HOME: '/opt/pnpm', PATH: '/usr/bin' };
    const { restore } = isolateHome(env, linuxHost);
    try {
      expect(env.PNPM_HOME).toBe('/opt/pnpm');
    } finally {
      restore();
    }
  });

  it.each([
    { start: 'its pool does not own its test processes', pool: 'forks', message: 'test.pool' },
    { start: 'Vitest cannot pass on the home', pool: ownedForksName, message: 'not provided' },
  ])(
    'leaves the environment and no temporary home behind when a run cannot start because $start',
    async ({ pool, message }) => {
      const before = new Map(Object.entries(process.env));
      const homes: string[] = [];
      const project = {
        config: { pool },
        vitest: { config: {} },
        provide: (_name: string, home: IsolatedHome) => {
          homes.push(home.root);
          throw new Error('not provided');
        },
      };

      await expect(Reflect.apply(setup, undefined, [project])).rejects.toThrow(message);

      expect(new Map(Object.entries(process.env))).toEqual(before);
      expect(homes.filter((home) => existsSync(home))).toEqual([]);
      expect(homes).toHaveLength(pool === ownedForksName ? 1 : 0);
    },
  );
});
