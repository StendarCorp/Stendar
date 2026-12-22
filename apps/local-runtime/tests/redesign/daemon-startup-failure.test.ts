import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import {
  custodyRecordPath,
  parseDaemonStartupFailure,
  type DaemonStartupFailureReason,
} from '@stendar/client-protocol/installation';
import { afterEach, describe, expect, it } from 'vitest';
import { encryptScryptAesGcmPayload } from '../../src/adapters/configured-protected-secret-custody.js';
import {
  children,
  cleanupCompositionHarness,
  custodyPassphrase,
  executableEntry,
  markerFreeProcessEnv,
  packageRoot,
  sendUnlockPassphrase,
  startDaemon,
  temporaryLayout,
  unlockDescriptorEnv,
  type CompositionLayout,
} from './composition-harness.js';
import { Secret } from '@stendar/control/resources';

afterEach(cleanupCompositionHarness);

const startupFailureSlot = 4;

const spawnDaemon = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly unlockPassphrase: string | undefined;
  readonly withStartupFailureChannel: boolean;
}): { readonly child: ChildProcess; readonly handoff: Promise<Buffer> } => {
  const child = spawn(process.execPath, ['--import', 'tsx', executableEntry], {
    cwd: packageRoot,
    env: {
      ...markerFreeProcessEnv(),
      ...input.env,
      ...(input.unlockPassphrase === undefined ? {} : unlockDescriptorEnv),
      ...(input.withStartupFailureChannel
        ? { STENDAR_STARTUP_FAILURE_FD: String(startupFailureSlot) }
        : {}),
    },
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  sendUnlockPassphrase(child, input.unlockPassphrase ?? '');
  const stream: unknown = child.stdio[startupFailureSlot];
  if (!(stream instanceof Readable))
    throw new Error('the daemon child has no startup failure pipe');
  const handoff = new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    stream.on('error', () => resolve(Buffer.concat(chunks)));
    stream.on('close', () => resolve(Buffer.concat(chunks)));
  });
  return { child, handoff };
};

const custodyUnder = async (layout: CompositionLayout, passphrase: string): Promise<void> => {
  const payload = await encryptScryptAesGcmPayload({
    passphrase: Secret.fromText(passphrase),
    plaintext: '{}',
  });
  writeFileSync(
    layout.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE ?? '',
    `${JSON.stringify(payload)}\n`,
    { mode: 0o600 },
  );
};

const exitCode = (child: ChildProcess): Promise<number | null> =>
  child.exitCode !== null
    ? Promise.resolve(child.exitCode)
    : new Promise((resolve) => {
        child.once('exit', (code) => resolve(code));
      });

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

const runningDaemon = (layout: CompositionLayout) =>
  startDaemon(layout.env, path.join(layout.configDirectory, 'installation-trust.json'), {
    admission: 'deferred',
  });

const startedOnce = async (layout: CompositionLayout): Promise<void> => {
  const { child } = await runningDaemon(layout);
  const exited = exitCode(child);
  child.kill('SIGTERM');
  await exited;
};

const updateProductDatabase = (layout: CompositionLayout, statement: string): void => {
  const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
    fileMustExist: true,
  });
  try {
    database.prepare(statement).run();
  } finally {
    database.close();
  }
};

const listenAt = (socketPath: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.destroy();
    });
    servers.push(server);
    server.once('error', reject);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      resolve();
    });
  });

const secretFileOf = (layout: CompositionLayout): string =>
  layout.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE ?? '';

interface FailingStart {
  readonly when: string;
  readonly prepare: (layout: CompositionLayout) => Promise<CompositionLayout>;
}

const failingStartsByReason: Record<DaemonStartupFailureReason, readonly FailingStart[]> = {
  unlock_passphrase_rejected: [
    {
      when: 'the unlock passphrase does not open custody',
      prepare: async (layout) => {
        await custodyUnder(layout, 'a-different-custody-passphrase-for-this-file');
        return layout;
      },
    },
  ],
  custody_file_missing: [
    {
      when: 'the encrypted custody file is gone after a start published the installation identity',
      prepare: async (layout) => {
        await startedOnce(layout);
        rmSync(secretFileOf(layout));
        return layout;
      },
    },
  ],
  custody_unavailable: [
    {
      when: 'the encrypted custody file is unreadable',
      prepare: async (layout) => {
        writeFileSync(secretFileOf(layout), '{', { mode: 0o600 });
        return layout;
      },
    },
    {
      when: 'the custody record is missing',
      prepare: async (layout) => {
        rmSync(custodyRecordPath(layout.configDirectory));
        return layout;
      },
    },
  ],
  installation_occupied: [
    {
      when: 'another daemon holds the state directory',
      prepare: async (layout) => {
        await runningDaemon(layout);
        return layout;
      },
    },
    {
      when: 'another daemon holds the encrypted secret file',
      prepare: async (layout) => {
        await runningDaemon(layout);
        const sharing = temporaryLayout();
        return {
          ...sharing,
          env: {
            ...sharing.env,
            STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: secretFileOf(layout),
          },
        };
      },
    },
  ],
  legacy_state_layout: [
    {
      when: 'the state directory holds a legacy audit file',
      prepare: async (layout) => {
        writeFileSync(path.join(layout.stateDirectory, 'audit.v1.jsonl'), '', {
          mode: 0o600,
        });
        return layout;
      },
    },
  ],
  migration_blocked: [
    {
      when: 'a recorded migration checksum changed',
      prepare: async (layout) => {
        await startedOnce(layout);
        updateProductDatabase(
          layout,
          `UPDATE stendar_lifecycle_migration_history SET definition_checksum = '${'0'.repeat(64)}' WHERE ordinal = 1`,
        );
        return layout;
      },
    },
  ],
  lineage_mismatch: [
    {
      when: 'the database records another lineage posture',
      prepare: async (layout) => {
        await startedOnce(layout);
        updateProductDatabase(
          layout,
          "UPDATE stendar_lifecycle_lineage_posture SET posture = 'verification_fixture'",
        );
        return layout;
      },
    },
  ],
  socket_in_use: [
    {
      when: 'another process listens on the runtime socket',
      prepare: async (layout) => {
        await startedOnce(layout);
        await listenAt(path.join(layout.stateDirectory, 'ipc', 'runtime.sock'));
        return layout;
      },
    },
  ],
  socket_not_private: [
    {
      when: 'others can open the socket directory',
      prepare: (layout) => {
        const socketDirectory = path.join(layout.stateDirectory, 'ipc');
        mkdirSync(socketDirectory, { recursive: true });
        chmodSync(socketDirectory, 0o755);
        return Promise.resolve(layout);
      },
    },
  ],
};

const failingStarts = Object.entries(failingStartsByReason).flatMap(([reason, starts]) =>
  starts.map((start) => ({
    reason,
    exitStatus: reason === 'unlock_passphrase_rejected' ? 78 : 1,
    ...start,
  })),
);

const modeOf = (directory: string): string => (statSync(directory).mode & 0o777).toString(8);

describe('daemon start after a restore', () => {
  it('closes a config directory that the restore left open to other accounts', async () => {
    const layout = temporaryLayout();
    await startedOnce(layout);
    chmodSync(layout.configDirectory, 0o755);

    await runningDaemon(layout);

    expect(modeOf(layout.configDirectory)).toBe('700');
  });

  it('starts with a linked config directory and leaves the directory behind the link as it is', async () => {
    const layout = temporaryLayout();
    await startedOnce(layout);
    const kept = path.join(layout.root, 'kept');
    renameSync(layout.configDirectory, kept);
    symlinkSync(kept, layout.configDirectory);
    chmodSync(kept, 0o755);

    await runningDaemon(layout);

    expect(modeOf(kept)).toBe('755');
  });

  it('leaves a config directory as it is when it does not hold this installation', async () => {
    const layout = temporaryLayout();
    await startedOnce(layout);
    const other = temporaryLayout();
    chmodSync(other.configDirectory, 0o755);

    const { child } = spawnDaemon({
      env: { ...layout.env, STENDAR_LOCAL_RUNTIME_CONFIG_DIR: other.configDirectory },
      unlockPassphrase: custodyPassphrase,
      withStartupFailureChannel: false,
    });

    expect(await exitCode(child)).not.toBe(0);
    expect(modeOf(other.configDirectory)).toBe('755');
  });
});

describe('daemon startup failure handoff', () => {
  it('hands the launcher the unlock_passphrase_rejected code alone when the unlock passphrase does not open custody', async () => {
    const layout = temporaryLayout();
    await custodyUnder(layout, custodyPassphrase);
    const wrong = 'a-wrong-unlock-passphrase-for-this-custody';

    const { child, handoff } = spawnDaemon({
      env: layout.env,
      unlockPassphrase: wrong,
      withStartupFailureChannel: true,
    });
    const stderr: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr.push(chunk);
    });

    expect(await exitCode(child)).toBe(78);
    const frame = await handoff;
    expect(parseDaemonStartupFailure(frame)).toStrictEqual({
      kind: 'reason',
      reason: 'unlock_passphrase_rejected',
    });
    expect(JSON.parse(frame.toString('utf8'))).toEqual({
      version: 'daemon-startup-failure.v1',
      reason: 'unlock_passphrase_rejected',
    });
    expect(Buffer.concat([frame, ...stderr]).toString('utf8')).not.toContain(wrong);
  }, 120_000);

  it('starts with a state directory too long for the runtime socket and listens on a socket in an owner-only directory under /tmp', async () => {
    const layout = temporaryLayout();
    const stateDirectory = path.join(layout.root, 's'.repeat(120));
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    const socketDirectory = `/tmp/stendar-${String(process.getuid?.())}`;
    const socketPath = path.join(
      socketDirectory,
      `${createHash('sha256').update(stateDirectory).digest('hex').slice(0, 16)}.sock`,
    );

    const { child } = await startDaemon(
      { ...layout.env, STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory },
      path.join(layout.configDirectory, 'installation-trust.json'),
      { admission: 'deferred' },
    );
    const exited = exitCode(child);
    try {
      expect(statSync(socketPath).isSocket()).toBe(true);
      expect(statSync(socketDirectory).mode & 0o777).toBe(0o700);
    } finally {
      child.kill('SIGTERM');
      await exited;
    }
  }, 180_000);

  it.each(failingStarts)(
    'hands the launcher $reason alone and exits $exitStatus when $when',
    async ({ reason, exitStatus, prepare }) => {
      const layout = await prepare(temporaryLayout());

      const { child, handoff } = spawnDaemon({
        env: layout.env,
        unlockPassphrase: custodyPassphrase,
        withStartupFailureChannel: true,
      });

      expect(await exitCode(child)).toBe(exitStatus);
      const frame = await handoff;
      expect(parseDaemonStartupFailure(frame)).toStrictEqual({ kind: 'reason', reason });
      expect(frame.toString('utf8')).toBe(
        `${JSON.stringify({ version: 'daemon-startup-failure.v1', reason })}\n`,
      );
    },
    180_000,
  );

  it('closes the handoff without a code when startup fails for a reason outside the closed set', async () => {
    const layout = temporaryLayout();
    writeFileSync(path.join(layout.stateDirectory, 'product.sqlite'), 'not a database', {
      mode: 0o600,
    });

    const { child, handoff } = spawnDaemon({
      env: layout.env,
      unlockPassphrase: custodyPassphrase,
      withStartupFailureChannel: true,
    });

    expect(await exitCode(child)).toBe(1);
    expect((await handoff).byteLength).toBe(0);
  }, 120_000);

  it('fails startup with the rejected passphrase when no handoff descriptor is inherited', async () => {
    const layout = temporaryLayout();
    await custodyUnder(layout, custodyPassphrase);

    const { child } = spawnDaemon({
      env: layout.env,
      unlockPassphrase: 'another-wrong-unlock-passphrase',
      withStartupFailureChannel: false,
    });
    const stderr: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr.push(chunk);
    });

    expect(await exitCode(child)).toBe(78);
    expect(Buffer.concat(stderr).toString('utf8')).toContain(
      '{"error":"UnlockPassphraseRejected"}',
    );
  }, 120_000);
});
