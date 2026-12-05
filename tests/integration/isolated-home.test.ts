import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { describe, expect, inject, it } from 'vitest';
import { resolveInstallationLayout } from '../../control/src/lifecycle/index.ts';
import { isolateHome, type IsolatedHome } from '../isolated-home.ts';

const inside = (pathApi: path.PlatformPath, parent: string, child: string): boolean => {
  const relative = pathApi.relative(pathApi.resolve(parent), pathApi.resolve(child));
  return relative !== '' && !relative.startsWith('..') && !pathApi.isAbsolute(relative);
};

describe('a test run keeps every default install path inside its own temporary home', () => {
  it.each(['linux', 'darwin', 'win32'] as const)(
    'resolves the platform default state and config folders on %s under the run home, not the real one',
    (platform) => {
      const home: IsolatedHome = inject('isolatedHome');
      const pathApi = platform === 'win32' ? path.win32 : path.posix;
      expect(
        Object.keys(process.env).filter((name) => name.startsWith('STENDAR_LOCAL_RUNTIME_')),
      ).toEqual(['STENDAR_LOCAL_RUNTIME_SECRET_SERVICE']);
      const layout = resolveInstallationLayout({
        platform,
        build: 'release',
        env: process.env,
        systemInstallation: () => false,
        profileRecord: () => ({ kind: 'absent' }),
      });
      if (layout.kind !== 'located') throw new Error(`no installation layout: ${layout.kind}`);
      expect(inside(pathApi, home.root, layout.stateDirectory)).toBe(true);
      expect(inside(pathApi, home.root, layout.configDirectory)).toBe(true);
      expect(homedir()).toBe(home.root);
    },
  );

  it('hands a child process the run home and keeps the keychain service of the installed runtime out of reach', () => {
    const home: IsolatedHome = inject('isolatedHome');
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        'process.stdout.write(JSON.stringify([require("node:os").homedir(), process.env.STENDAR_LOCAL_RUNTIME_SECRET_SERVICE]))',
      ],
      { encoding: 'utf8' },
    );
    expect(child.status, child.stderr).toBe(0);
    const reported: unknown = JSON.parse(child.stdout);
    expect(reported).toEqual([home.root, home.keychainService]);
    expect(home.keychainService).not.toBe('stendar-local-runtime');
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
    const { home, restore } = isolateHome(env);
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
});
