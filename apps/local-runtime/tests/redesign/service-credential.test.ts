import { spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Effect, Fiber } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYSTEM_INSTALLATION } from '@stendar/control/lifecycle';
import {
  holdLockedRuntime,
  productionDaemon,
  resolveDaemonLayout,
  startsLocked,
  unlockPassphraseDescriptor,
  type DaemonLayout,
} from '../../src/composition/daemon.js';
import { matching } from '../../../../tests/matchers.js';

const directories: string[] = [];
const descriptors: number[] = [];

afterEach(() => {
  for (const descriptor of descriptors.splice(0)) closeSync(descriptor);
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-service-credential-'));
  directories.push(directory);
  return directory;
};

const credentialDirectory = (
  contents?: string,
  name: string = SYSTEM_INSTALLATION.unlockCredential,
): string => {
  const directory = temporaryDirectory();
  if (contents !== undefined) {
    writeFileSync(path.join(directory, name), contents, { mode: 0o400 });
  }
  return directory;
};

const kept = (descriptor: number | undefined): number | undefined => {
  if (descriptor !== undefined) descriptors.push(descriptor);
  return descriptor;
};

describe('unlock passphrase from the service credential', () => {
  it('reads the unlock passphrase from the service credential on the system profile', () => {
    const directory = credentialDirectory('fixture-unlock-value');

    const descriptor = kept(
      unlockPassphraseDescriptor({ CREDENTIALS_DIRECTORY: directory }, 'system'),
    );

    expect(descriptor).toBeDefined();
    expect(readFileSync(descriptor ?? -1, 'utf8')).toBe('fixture-unlock-value');
  });

  it('ignores the service credential on the same-user profile', () => {
    const directory = credentialDirectory('fixture-unlock-value');

    expect(unlockPassphraseDescriptor({ CREDENTIALS_DIRECTORY: directory }, 'same-user')).toBe(
      undefined,
    );
  });

  it('starts locked when the service has no credential or no absolute credential directory', () => {
    expect(
      unlockPassphraseDescriptor({ CREDENTIALS_DIRECTORY: credentialDirectory() }, 'system'),
    ).toBe(undefined);
    expect(unlockPassphraseDescriptor({ CREDENTIALS_DIRECTORY: 'relative' }, 'system')).toBe(
      undefined,
    );
    expect(unlockPassphraseDescriptor({}, 'system')).toBe(undefined);
  });

  it('prefers an inherited unlock descriptor over the service credential', () => {
    const directory = credentialDirectory('fixture-unlock-value');

    expect(
      unlockPassphraseDescriptor(
        { CREDENTIALS_DIRECTORY: directory, STENDAR_UNLOCK_PASSPHRASE_FD: '9' },
        'system',
      ),
    ).toBe(9);
  });

  it('refuses a credential that is a symbolic link', () => {
    const directory = credentialDirectory();
    const target = path.join(directory, 'elsewhere');
    writeFileSync(target, 'fixture-unlock-value');
    symlinkSync(target, path.join(directory, SYSTEM_INSTALLATION.unlockCredential));

    expect(() =>
      unlockPassphraseDescriptor({ CREDENTIALS_DIRECTORY: directory }, 'system'),
    ).toThrow(matching.objectContaining({ code: 'ELOOP' }));
  });

  it('prefers the unattended unlock key over a typed passphrase credential', () => {
    const directory = credentialDirectory(
      'fixture-unlock-key',
      SYSTEM_INSTALLATION.unlockKeyCredential,
    );
    writeFileSync(path.join(directory, SYSTEM_INSTALLATION.unlockCredential), 'fixture-typed', {
      mode: 0o400,
    });

    const descriptor = kept(
      unlockPassphraseDescriptor({ CREDENTIALS_DIRECTORY: directory }, 'system'),
    );

    expect(readFileSync(descriptor ?? -1, 'utf8')).toBe('fixture-unlock-key');
  });
});

describe('locked system runtime', () => {
  it('starts locked only on the system profile with no unlock credential or descriptor', () => {
    const empty = credentialDirectory();
    const withKey = credentialDirectory(
      'fixture-unlock-key',
      SYSTEM_INSTALLATION.unlockKeyCredential,
    );
    const withPassphrase = credentialDirectory('fixture-typed');

    expect(startsLocked({ CREDENTIALS_DIRECTORY: empty }, 'system')).toBe(true);
    expect(startsLocked({}, 'system')).toBe(true);
    expect(startsLocked({ CREDENTIALS_DIRECTORY: withKey }, 'system')).toBe(false);
    expect(startsLocked({ CREDENTIALS_DIRECTORY: withPassphrase }, 'system')).toBe(false);
    expect(startsLocked({ STENDAR_UNLOCK_PASSPHRASE_FD: '9' }, 'system')).toBe(false);
    expect(startsLocked({}, 'same-user')).toBe(false);
  });

  it('holds only a group-readable lock marker and removes it when stopped', async () => {
    const runtimeDirectory = temporaryDirectory();
    const marker = path.join(runtimeDirectory, 'runtime-locked');

    const fiber = Effect.runFork(Effect.scoped(holdLockedRuntime(marker, 'system')));
    await vi.waitFor(() => {
      expect(existsSync(marker)).toBe(true);
    });

    expect(readdirSync(runtimeDirectory)).toEqual(['runtime-locked']);
    expect(statSync(marker).mode & 0o777).toBe(0o640);
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual({ version: 'runtime-lock.v1' });
    expect(fiber.pollUnsafe()).toBeUndefined();

    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(existsSync(marker)).toBe(false);
  });

  const systemLayout = (): DaemonLayout => {
    const root = temporaryDirectory();
    const runtimeDirectory = path.join(root, 'run');
    const stateDirectory = path.join(root, 'state');
    const configDirectory = path.join(root, 'config');
    for (const directory of [runtimeDirectory, stateDirectory, configDirectory]) {
      mkdirSync(directory, { mode: 0o700 });
    }
    return {
      kind: 'located',
      profile: 'system',
      trustRecordPath: path.join(runtimeDirectory, 'installation-trust.json'),
      publishedTrustRecordPath: path.join(configDirectory, 'installation-trust.json'),
      socketPath: path.join(runtimeDirectory, 'runtime.sock'),
      stateDirectory,
      configDirectory,
      homeDirectory: stateDirectory,
      productDatabasePath: path.join(stateDirectory, 'product.sqlite'),
      ipcDirectory: runtimeDirectory,
      auditCursorPath: path.join(stateDirectory, 'audit-cursor.key'),
      lockMarkerPath: path.join(runtimeDirectory, 'runtime-locked'),
    };
  };

  it('opens no database, custody, channel, or socket while locked', async () => {
    const layout = systemLayout();
    let custodyOpened = false;
    let channelOpened = false;

    const fiber = Effect.runFork(
      Effect.scoped(
        productionDaemon({
          layout,
          env: { CREDENTIALS_DIRECTORY: credentialDirectory() },
          protectedSecretCustody: () => {
            custodyOpened = true;
            return Effect.die('custody must stay closed while locked');
          },
          messagingTransport: {
            acquire: () => {
              channelOpened = true;
              return Effect.die('no channel may start while locked');
            },
          },
        }),
      ),
    );
    await vi.waitFor(() => {
      expect(existsSync(layout.lockMarkerPath)).toBe(true);
    });

    expect(fiber.pollUnsafe()).toBeUndefined();
    expect(custodyOpened).toBe(false);
    expect(channelOpened).toBe(false);
    expect(readdirSync(path.dirname(layout.socketPath))).toEqual(['runtime-locked']);
    expect(readdirSync(layout.stateDirectory)).toEqual([]);
    expect(readdirSync(layout.configDirectory)).toEqual([]);

    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(readdirSync(path.dirname(layout.socketPath))).toEqual([]);
  });

  it('clears a stale lock marker before it opens custody with an unlock credential', async () => {
    const layout = systemLayout();
    writeFileSync(layout.lockMarkerPath, '{"version":"runtime-lock.v1"}', { mode: 0o640 });
    let markerAtCustody: boolean | undefined;

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        productionDaemon({
          layout,
          env: {
            CREDENTIALS_DIRECTORY: credentialDirectory(
              'fixture-unlock-key',
              SYSTEM_INSTALLATION.unlockKeyCredential,
            ),
          },
          protectedSecretCustody: () => {
            markerAtCustody = existsSync(layout.lockMarkerPath);
            return Effect.die('the test stops at custody');
          },
        }),
      ),
    );

    expect(exit._tag).toBe('Failure');
    expect(markerAtCustody).toBe(false);
  });
});

describe('locked user runtime', () => {
  it('starts locked on a user profile only when the launcher asks for it', () => {
    expect(startsLocked({ STENDAR_START_LOCKED: '1' }, 'same-user')).toBe(true);
    expect(startsLocked({ STENDAR_START_LOCKED: '1' }, 'agent-computer')).toBe(true);
    expect(startsLocked({ STENDAR_START_LOCKED: '0' }, 'same-user')).toBe(false);
    expect(startsLocked({ STENDAR_UNLOCK_PASSPHRASE_FD: '4' }, 'agent-computer')).toBe(false);
  });

  const userLayout = (profile: 'same-user' | 'agent-computer'): DaemonLayout => {
    const root = temporaryDirectory();
    const stateDirectory = path.join(root, 'state');
    const configDirectory = path.join(root, 'config');
    for (const directory of [stateDirectory, configDirectory]) {
      mkdirSync(directory, { mode: 0o700 });
    }
    const ipcDirectory = path.join(stateDirectory, 'ipc');
    return {
      kind: 'located',
      profile,
      trustRecordPath: path.join(configDirectory, 'installation-trust.json'),
      publishedTrustRecordPath: path.join(configDirectory, 'installation-trust.json'),
      socketPath: path.join(ipcDirectory, 'runtime.sock'),
      stateDirectory,
      configDirectory,
      homeDirectory: root,
      productDatabasePath: path.join(stateDirectory, 'product.sqlite'),
      ipcDirectory,
      auditCursorPath: path.join(stateDirectory, 'audit-cursor.key'),
      lockMarkerPath: path.join(ipcDirectory, 'runtime-locked'),
    };
  };

  it.each(['same-user', 'agent-computer'] as const)(
    'on the %s profile, writes only an owner-only lock marker in an owner-only socket directory and opens nothing else',
    async (profile) => {
      const layout = userLayout(profile);
      let custodyOpened = false;

      const fiber = Effect.runFork(
        Effect.scoped(
          productionDaemon({
            layout,
            env: { STENDAR_START_LOCKED: '1' },
            protectedSecretCustody: () => {
              custodyOpened = true;
              return Effect.die('custody must stay closed while locked');
            },
          }),
        ),
      );
      await vi.waitFor(() => {
        expect(existsSync(layout.lockMarkerPath)).toBe(true);
      });

      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(custodyOpened).toBe(false);
      expect(statSync(layout.ipcDirectory).mode & 0o777).toBe(0o700);
      expect(statSync(layout.lockMarkerPath).mode & 0o777).toBe(0o600);
      expect(readdirSync(layout.ipcDirectory)).toEqual(['runtime-locked']);
      expect(readdirSync(layout.stateDirectory)).toEqual(['ipc']);
      expect(readdirSync(layout.configDirectory)).toEqual([]);

      await Effect.runPromise(Fiber.interrupt(fiber));

      expect(readdirSync(layout.ipcDirectory)).toEqual([]);
    },
  );

  it('closes the directories a restore left open before it waits locked', async () => {
    const layout = userLayout('same-user');
    const directories = [
      layout.stateDirectory,
      layout.ipcDirectory,
      path.join(layout.stateDirectory, 'audit-exports'),
      layout.configDirectory,
      path.join(layout.configDirectory, 'agent-credentials'),
    ];
    for (const directory of directories) {
      mkdirSync(directory, { recursive: true });
      chmodSync(directory, 0o755);
    }

    const fiber = Effect.runFork(
      Effect.scoped(productionDaemon({ layout, env: { STENDAR_START_LOCKED: '1' } })),
    );
    await vi.waitFor(() => {
      expect(existsSync(layout.lockMarkerPath)).toBe(true);
    });

    expect(directories.map((directory) => statSync(directory).mode & 0o777)).toEqual(
      directories.map(() => 0o700),
    );

    await Effect.runPromise(Fiber.interrupt(fiber));
  });

  it('starts with a linked config directory and leaves what it holds as it is', async () => {
    const layout = userLayout('same-user');
    const elsewhere = temporaryDirectory();
    const credentials = path.join(elsewhere, 'agent-credentials');
    mkdirSync(credentials);
    chmodSync(credentials, 0o755);
    rmSync(layout.configDirectory, { recursive: true });
    symlinkSync(elsewhere, layout.configDirectory);

    const fiber = Effect.runFork(
      Effect.scoped(productionDaemon({ layout, env: { STENDAR_START_LOCKED: '1' } })),
    );
    await vi.waitFor(() => {
      expect(existsSync(layout.lockMarkerPath)).toBe(true);
    });

    expect(statSync(credentials).mode & 0o777).toBe(0o755);

    await Effect.runPromise(Fiber.interrupt(fiber));
  });

  it.each([
    { spelled: 'config/../config', modes: { config: 0o700, target: 0o755, beside: 0o755 } },
    { spelled: 'linked/', modes: { config: 0o755, target: 0o755, beside: 0o755 } },
    { spelled: 'linked/.', modes: { config: 0o755, target: 0o755, beside: 0o755 } },
    { spelled: 'linked/../config', modes: { config: 0o755, target: 0o755, beside: 0o755 } },
  ])(
    'starts with the config directory configured as $spelled and changes only a directory it can confirm',
    async ({ spelled, modes }) => {
      const root = temporaryDirectory();
      const directories = {
        config: path.join(root, 'config'),
        target: path.join(root, 'elsewhere', 'target'),
        beside: path.join(root, 'elsewhere', 'config'),
      };
      for (const directory of Object.values(directories)) {
        mkdirSync(directory, { recursive: true });
        chmodSync(directory, 0o755);
      }
      symlinkSync(directories.target, path.join(root, 'linked'));
      const layout = resolveDaemonLayout({
        platform: process.platform,
        env: {
          HOME: root,
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: `${root}/${spelled}`,
          STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(root, 'state'),
        },
      });
      if (layout.kind !== 'located') throw new Error(`no installation layout: ${layout.kind}`);

      const fiber = Effect.runFork(
        Effect.scoped(productionDaemon({ layout, env: { STENDAR_START_LOCKED: '1' } })),
      );
      await vi.waitFor(() => {
        expect(existsSync(layout.lockMarkerPath)).toBe(true);
      });

      expect(
        Object.fromEntries(
          Object.entries(directories).map(([name, directory]) => [
            name,
            statSync(directory).mode & 0o777,
          ]),
        ),
      ).toEqual(modes);

      await Effect.runPromise(Fiber.interrupt(fiber));
    },
  );

  it('refuses to write the lock marker in a socket directory that is a link', async () => {
    const layout = userLayout('same-user');
    const elsewhere = temporaryDirectory();
    symlinkSync(elsewhere, layout.ipcDirectory);

    const exit = await Effect.runPromiseExit(
      Effect.scoped(productionDaemon({ layout, env: { STENDAR_START_LOCKED: '1' } })),
    );

    expect(exit._tag).toBe('Failure');
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('clears a stale lock marker before an unlocked user start opens custody', async () => {
    const layout = userLayout('same-user');
    mkdirSync(layout.ipcDirectory, { mode: 0o700 });
    writeFileSync(layout.lockMarkerPath, '{"version":"runtime-lock.v1"}', { mode: 0o600 });
    let markerAtCustody: boolean | undefined;

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        productionDaemon({
          layout,
          env: { STENDAR_UNLOCK_PASSPHRASE_FD: '4' },
          protectedSecretCustody: () => {
            markerAtCustody = existsSync(layout.lockMarkerPath);
            return Effect.die('the test stops at custody');
          },
        }),
      ),
    );

    expect(exit._tag).toBe('Failure');
    expect(markerAtCustody).toBe(false);
  });
});

describe('the locked daemon process', () => {
  it('stays running while locked and exits cleanly on SIGTERM', async () => {
    const marker = path.join(temporaryDirectory(), 'runtime-locked');
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', new URL('./locked-runtime-child.ts', import.meta.url).pathname, marker],
      { cwd: new URL('.', import.meta.url).pathname, stdio: 'ignore' },
    );
    const exited = new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
    });
    try {
      await vi.waitFor(
        () => {
          expect(existsSync(marker)).toBe(true);
        },
        { timeout: 30_000 },
      );
      child.kill('SIGTERM');
      expect(await exited).toBe(0);
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 60_000);
});
