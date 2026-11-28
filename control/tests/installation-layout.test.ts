import { describe, expect, it } from 'vitest';
import {
  agentComputerStateDirectory,
  installationProfileRecordText,
  parseInstallationProfileRecord,
  resolveInstallationLayout,
  SYSTEM_INSTALLATION,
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
      platform: 'linux',
      env: { HOME: '/home/box' },
      systemInstallation: () => false,
      profileRecord: (configDirectory) => {
        asked.push(configDirectory);
        return {
          kind: 'recorded',
          profile: 'agent-computer',
          stateDirectory: agentComputerStateDirectory('/home/box'),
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
