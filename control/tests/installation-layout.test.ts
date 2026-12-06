import path from 'node:path';
import { describe, expect, inject, it } from 'vitest';
import type { IsolatedHome } from '../../tests/isolated-home.js';
import {
  agentComputerStateDirectory,
  installationProfileRecordText,
  parseInstallationProfileRecord,
  resolveInstallationLayout,
  SYSTEM_INSTALLATION,
  type InstallationBuild,
} from '../src/lifecycle/index.js';

const overrides = {
  HOME: '/home/ada',
  STENDAR_LOCAL_RUNTIME_STATE_DIR: '/tmp/agent-state',
  STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/tmp/agent-config',
  XDG_STATE_HOME: '/tmp/xdg-state',
  XDG_CONFIG_HOME: '/tmp/xdg-config',
};

describe('the installation layout', () => {
  it('uses the system service paths and ignores every directory variable when a system install exists on Linux', () => {
    expect(
      resolveInstallationLayout({
        build: 'release',
        platform: 'linux',
        env: overrides,
        systemInstallation: () => true,
        profileRecord: () => ({ kind: 'absent' }),
      }),
    ).toEqual({
      kind: 'located',
      profile: 'system',
      trustRecordPath: SYSTEM_INSTALLATION.trustRecordPath,
      publishedTrustRecordPath: SYSTEM_INSTALLATION.publishedTrustRecordPath,
      socketPath: SYSTEM_INSTALLATION.socketPath,
      configDirectory: SYSTEM_INSTALLATION.configDirectory,
      stateDirectory: SYSTEM_INSTALLATION.stateDirectory,
      homeDirectory: '/home/ada',
    });
  });

  it('keeps the system service paths when the service account has no usable home', () => {
    const layout = resolveInstallationLayout({
      build: 'release',
      platform: 'linux',
      env: { HOME: 'relative' },
      systemInstallation: () => true,
      profileRecord: () => ({ kind: 'absent' }),
    });
    expect(layout).toMatchObject({
      kind: 'located',
      profile: 'system',
      homeDirectory: SYSTEM_INSTALLATION.stateDirectory,
    });
  });

  it('honours the directory variables on the same-user profile when no system install exists', () => {
    expect(
      resolveInstallationLayout({
        build: 'release',
        platform: 'linux',
        env: overrides,
        systemInstallation: () => false,
        profileRecord: () => ({ kind: 'absent' }),
      }),
    ).toMatchObject({
      kind: 'located',
      profile: 'same-user',
      stateDirectory: '/tmp/agent-state',
      configDirectory: '/tmp/agent-config',
      trustRecordPath: '/tmp/agent-config/installation-trust.json',
      publishedTrustRecordPath: '/tmp/agent-config/installation-trust.json',
    });
  });

  it('never looks for a system install outside Linux', () => {
    expect(
      resolveInstallationLayout({
        build: 'release',
        platform: 'darwin',
        env: { HOME: '/Users/ada' },
        systemInstallation: () => {
          throw new Error('the system install probe ran on macOS');
        },
        profileRecord: () => {
          throw new Error('the profile record was read on macOS');
        },
      }),
    ).toMatchObject({ kind: 'located', profile: 'same-user' });
  });

  it('keeps the state in the directory that the agent computer profile records, outside ~/.local/state', () => {
    const asked: string[] = [];
    const layout = resolveInstallationLayout({
      build: 'release',
      platform: 'linux',
      env: { HOME: '/home/box' },
      systemInstallation: () => false,
      profileRecord: (configDirectory) => {
        asked.push(configDirectory);
        return {
          kind: 'recorded',
          profile: 'agent-computer',
          stateDirectory: agentComputerStateDirectory({ home: '/home/box', build: 'release' }),
        };
      },
    });
    expect(asked).toEqual(['/home/box/.config/stendar']);
    expect(layout).toMatchObject({
      kind: 'located',
      profile: 'agent-computer',
      configDirectory: '/home/box/.config/stendar',
      stateDirectory: '/home/box/stendar/state',
      socketPath: '/home/box/stendar/state/ipc/runtime.sock',
    });
  });

  it('lets the state directory variable win over the recorded state directory', () => {
    expect(
      resolveInstallationLayout({
        build: 'release',
        platform: 'linux',
        env: { HOME: '/home/box', STENDAR_LOCAL_RUNTIME_STATE_DIR: '/srv/state' },
        systemInstallation: () => false,
        profileRecord: () => ({
          kind: 'recorded',
          profile: 'agent-computer',
          stateDirectory: '/home/box/stendar/state',
        }),
      }),
    ).toMatchObject({ profile: 'agent-computer', stateDirectory: '/srv/state' });
  });

  it('locates no installation when the profile record cannot be read, and names the record', () => {
    expect(
      resolveInstallationLayout({
        build: 'release',
        platform: 'linux',
        env: { HOME: '/home/box' },
        systemInstallation: () => false,
        profileRecord: () => ({ kind: 'unreadable', path: '/home/box/.config/stendar/x' }),
      }),
    ).toEqual({ kind: 'unreadable-profile-record', path: '/home/box/.config/stendar/x' });
  });

  it('parses back the record text it writes', () => {
    expect(
      parseInstallationProfileRecord(
        installationProfileRecordText({
          profile: 'agent-computer',
          stateDirectory: '/home/box/stendar/state',
        }),
      ),
    ).toEqual({
      kind: 'recorded',
      profile: 'agent-computer',
      stateDirectory: '/home/box/stendar/state',
    });
  });

  it.each([
    '{"version":"install-profile.v1","profile":"system","stateDirectory":"/s"}',
    '{"version":"install-profile.v1","profile":"same-user","stateDirectory":"s"}',
    '{"version":"install-profile.v1","profile":"same-user","stateDirectory":"/s/../t"}',
    '{"version":"install-profile.v1","profile":"same-user","stateDirectory":"/s","extra":1}',
    '{"version":"install-profile.v2","profile":"same-user","stateDirectory":"/s"}',
    'not json',
  ])('refuses the record text %s', (text) => {
    expect(parseInstallationProfileRecord(text)).toEqual({ kind: 'malformed' });
  });
});

const defaultDirectories = (input: {
  readonly platform: NodeJS.Platform;
  readonly build: InstallationBuild;
  readonly env: Readonly<Record<string, string>>;
}) => {
  const layout = resolveInstallationLayout({
    ...input,
    systemInstallation: () => false,
    profileRecord: () => ({ kind: 'absent' }),
  });
  return layout.kind === 'located'
    ? { configDirectory: layout.configDirectory, stateDirectory: layout.stateDirectory }
    : layout;
};

const platformHomes = {
  linux: { HOME: '/home/ada' },
  darwin: { HOME: '/Users/ada' },
  win32: {
    USERPROFILE: 'C:\\Users\\ada',
    APPDATA: 'C:\\Users\\ada\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local',
  },
} as const;

describe('the default folders of a release and of a build run from the source tree', () => {
  it('keeps the agent computer state of a build run from the source tree apart from the folder the release uses', () => {
    expect(agentComputerStateDirectory({ home: '/home/box', build: 'release' })).toBe(
      '/home/box/stendar/state',
    );
    expect(agentComputerStateDirectory({ home: '/home/box', build: 'source' })).toBe(
      '/home/box/stendar-dev/state',
    );
  });

  it.each([
    {
      platform: 'linux',
      release: {
        configDirectory: '/home/ada/.config/stendar',
        stateDirectory: '/home/ada/.local/state/stendar',
      },
      source: {
        configDirectory: '/home/ada/.config/stendar-dev',
        stateDirectory: '/home/ada/.local/state/stendar-dev',
      },
    },
    {
      platform: 'darwin',
      release: {
        configDirectory: '/Users/ada/Library/Application Support/Stendar',
        stateDirectory: '/Users/ada/Library/Application Support/Stendar',
      },
      source: {
        configDirectory: '/Users/ada/Library/Application Support/Stendar Dev',
        stateDirectory: '/Users/ada/Library/Application Support/Stendar Dev',
      },
    },
    {
      platform: 'win32',
      release: {
        configDirectory: 'C:\\Users\\ada\\AppData\\Roaming\\Stendar',
        stateDirectory: 'C:\\Users\\ada\\AppData\\Local\\Stendar',
      },
      source: {
        configDirectory: 'C:\\Users\\ada\\AppData\\Roaming\\Stendar Dev',
        stateDirectory: 'C:\\Users\\ada\\AppData\\Local\\Stendar Dev',
      },
    },
  ] as const)(
    'on $platform a source build keeps its state in a dev folder apart from the installed release',
    ({ platform, release, source }) => {
      const env = platformHomes[platform];
      expect(defaultDirectories({ platform, build: 'release', env })).toEqual(release);
      expect(defaultDirectories({ platform, build: 'source', env })).toEqual(source);
    },
  );

  it('lets the directory variables win over the dev folder of a source build', () => {
    expect(defaultDirectories({ platform: 'linux', build: 'source', env: overrides })).toEqual({
      configDirectory: '/tmp/agent-config',
      stateDirectory: '/tmp/agent-state',
    });
  });
});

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
    },
  );
});
