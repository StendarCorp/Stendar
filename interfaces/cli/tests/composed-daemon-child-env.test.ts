import { describe, expect, it } from 'vitest';
import { buildComposedDaemonChildEnv } from '../src/integration/child-env.js';

const tokenName = ['STENDAR', 'LOCAL', 'RUNTIME', 'TOKEN'].join('_');

describe('composed daemon child environment', () => {
  it('excludes tokens, secrets, the old custody passphrase, and inherited descriptors from the daemon child', () => {
    const child = buildComposedDaemonChildEnv({
      PATH: '/usr/bin',
      [tokenName]: 'retired-daemon-token',
      STENDAR_LOCAL_RUNTIME_AGENT_TOKEN: 'agent-token',
      STENDAR_PASSPHRASE: 'passphrase',
      STENDAR_SECRET: 'secret',
      STENDAR_PASSWORD: 'password',
      STENDAR_ENROLLMENT_ADMISSION_FD: '9',
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE: 'old-custody-passphrase',
      STENDAR_UNLOCK_PASSPHRASE_FD: '8',
      STENDAR_START_LOCKED: '1',
      AWS_SECRET_ACCESS_KEY: 'unrelated-secret',
    });

    expect(child).toEqual({ PATH: '/usr/bin' });
  });

  it('keeps baseline process variables, the variables the installation layout reads, and non-secret Stendar configuration', () => {
    const child = buildComposedDaemonChildEnv({
      HOME: '/home/ada',
      XDG_STATE_HOME: '/var/state',
      TMPDIR: '/var/tmp',
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: '/var/state/secrets.enc.json',
      STENDAR_EMPTY: '',
    });

    expect(child).toEqual({
      HOME: '/home/ada',
      XDG_STATE_HOME: '/var/state',
      TMPDIR: '/var/tmp',
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: '/var/state/secrets.enc.json',
    });
  });

  it('passes only the admission and unlock descriptors the launcher supplies', () => {
    expect(
      buildComposedDaemonChildEnv(
        { STENDAR_ENROLLMENT_ADMISSION_FD: '9', STENDAR_UNLOCK_PASSPHRASE_FD: '8' },
        { admission: '3', unlockPassphrase: '4' },
      ),
    ).toEqual({
      STENDAR_ENROLLMENT_ADMISSION_FD: '3',
      STENDAR_UNLOCK_PASSPHRASE_FD: '4',
    });
  });

  it('asks the daemon to start locked only when the launcher starts it locked, with no unlock descriptor', () => {
    expect(
      buildComposedDaemonChildEnv(
        { STENDAR_START_LOCKED: '1' },
        { locked: true, startupFailure: '5' },
      ),
    ).toEqual({ STENDAR_START_LOCKED: '1', STENDAR_STARTUP_FAILURE_FD: '5' });
    expect(
      buildComposedDaemonChildEnv({ STENDAR_START_LOCKED: '1' }, { unlockPassphrase: '4' }),
    ).toEqual({ STENDAR_UNLOCK_PASSPHRASE_FD: '4' });
  });
});
