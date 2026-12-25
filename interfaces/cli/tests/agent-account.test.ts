import { spawn } from 'node:child_process';
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentRemoteTokenDigest,
  formatAgentRemoteTokenRecord,
  newAgentRemoteToken,
} from '@stendar/control/lifecycle';
import { SystemComputer } from '../src/integration/installation-changes.js';
import {
  accountCredentialStore,
  accountRemoteStore,
  readProtectedTree,
  systemAgentAccounts,
  type CredentialWriterTarget,
  type RemoteWriterTarget,
} from '../src/integration/agent-account.js';
import type { SystemHost } from '../src/integration/system-install.js';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const secret = `stendar_credential_ncr_${'1'.repeat(32)}_${'S'.repeat(43)}`;
const previous = `stendar_credential_ncr_${'2'.repeat(32)}_${'S'.repeat(43)}`;

const writerWith = (target: CredentialWriterTarget, args: readonly string[]) =>
  spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      new URL('../src/bin/stendar-credential-writer.ts', import.meta.url).pathname,
      target.name,
      target.path,
      ...args,
    ],
    {
      cwd: new URL('../../../apps/local-runtime/', import.meta.url).pathname,
      env: { HOME: target.home, PATH: process.env.PATH },
      stdio: [args.length === 0 ? 'ignore' : 'pipe', 'pipe', 'ignore', 'pipe'],
    },
  );

const writerUnderTest = (target: CredentialWriterTarget) => writerWith(target, []);

const remoteWriterUnderTest = (target: RemoteWriterTarget) =>
  writerWith(target, ['--remote-token', target.tokenPath]);

const targetIn = (home: string): CredentialWriterTarget => ({
  uid: process.getuid?.() ?? 0,
  gid: process.getgid?.() ?? 0,
  home,
  name: 'claude-code',
  path: join(home, '.config', 'stendar', 'agent-credentials', 'claude-code.credential'),
});

describe('the credential writer that runs as the agent account', () => {
  it('reports the credential it replaces, then writes the new one owner-only in the account home', async () => {
    const home = mkdtempSync(join(tmpdir(), 'stendar-agent-home-'));
    roots.push(home);
    const target = targetIn(home);
    mkdirSync(join(home, '.config', 'stendar', 'agent-credentials'), {
      recursive: true,
      mode: 0o700,
    });
    writeFileSync(target.path, `${previous}\n`, { mode: 0o600 });
    const store = accountCredentialStore(target, writerUnderTest);

    try {
      expect(await store.open()).toEqual({
        kind: 'ready',
        previous: { kind: 'held', credentialId: `ncr_${'2'.repeat(32)}` },
      });
      expect(await store.write(secret)).toEqual({
        kind: 'written',
        directorySync: { kind: 'synced' },
      });
    } finally {
      expect(await store.close()).toEqual({ kind: 'released' });
    }

    expect(readFileSync(target.path, 'utf8')).toBe(`${secret}\n`);
    expect(statSync(target.path).mode & 0o777).toBe(0o600);
  }, 60_000);

  it('reports the lock release that failed in the writer, so the command can warn that the lock file may remain', async () => {
    const home = mkdtempSync(join(tmpdir(), 'stendar-agent-home-'));
    roots.push(home);
    const target = targetIn(home);
    const directory = join(home, '.config', 'stendar', 'agent-credentials');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const lock = join(directory, '.claude-code.credential.lock');
    const store = accountCredentialStore(target, writerUnderTest);

    expect(await store.open()).toMatchObject({ kind: 'ready' });
    rmSync(lock);
    mkdirSync(lock);

    expect(await store.close()).toEqual({
      kind: 'failed',
      detail: 'is a directory, not a regular file',
    });
  }, 60_000);

  it('refuses a path that is not under its own home', async () => {
    const home = mkdtempSync(join(tmpdir(), 'stendar-agent-home-'));
    roots.push(home);
    const store = accountCredentialStore(
      { ...targetIn(home), path: join(home, 'elsewhere.credential') },
      writerUnderTest,
    );

    try {
      expect(await store.open()).toEqual({
        kind: 'unsafe',
        message: 'the credential path does not belong to this account',
      });
    } finally {
      expect(await store.close()).toEqual({ kind: 'released' });
    }
  }, 60_000);
});

const scriptedWriter = (lines: readonly unknown[]) => () =>
  spawn(
    process.execPath,
    [
      '-e',
      `for (const line of ${JSON.stringify(lines.map((line) => JSON.stringify(line)))}) process.stdout.write(line + "\\n");`,
    ],
    {
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      stdio: ['ignore', 'pipe', 'ignore', 'pipe'],
    },
  );

describe('the lock release that a credential writer reports', () => {
  it('is read past an answer the writer sent', async () => {
    const store = accountCredentialStore(
      targetIn(tmpdir()),
      scriptedWriter([
        { kind: 'ready', previous: { kind: 'absent' } },
        { kind: 'unwritable', message: 'no secret arrived' },
        { lockRelease: { kind: 'failed', detail: 'EIO' } },
      ]),
    );

    expect(await store.open()).toEqual({ kind: 'ready', previous: { kind: 'absent' } });
    expect(await store.close()).toEqual({ kind: 'failed', detail: 'EIO' });
  });

  it('is not taken as the answer to a write, so the failure it reports still reaches close', async () => {
    const store = accountCredentialStore(
      targetIn(tmpdir()),
      scriptedWriter([
        { kind: 'ready', previous: { kind: 'absent' } },
        { lockRelease: { kind: 'failed', detail: 'EIO' } },
      ]),
    );

    expect(await store.open()).toEqual({ kind: 'ready', previous: { kind: 'absent' } });
    expect(await store.write(secret)).toMatchObject({ kind: 'unwritable' });
    expect(await store.close()).toEqual({ kind: 'failed', detail: 'EIO' });
  });

  it('keeps a failure the writer reported in place of its open answer', async () => {
    const store = accountCredentialStore(
      targetIn(tmpdir()),
      scriptedWriter([{ lockRelease: { kind: 'failed', detail: 'EIO' } }]),
    );

    expect(await store.open()).toMatchObject({ kind: 'unsafe' });
    expect(await store.close()).toEqual({ kind: 'failed', detail: 'EIO' });
  });

  it('counts as released when the writer refused to open the store, so no lock was taken', async () => {
    const store = accountCredentialStore(
      targetIn(tmpdir()),
      scriptedWriter([{ kind: 'unsafe', message: 'the credential path is a link' }]),
    );

    expect(await store.open()).toMatchObject({ kind: 'unsafe' });
    expect(await store.close()).toEqual({ kind: 'released' });
  });

  it('drops a lock release detail that holds terminal control characters', async () => {
    const store = accountCredentialStore(
      targetIn(tmpdir()),
      scriptedWriter([
        { kind: 'ready', previous: { kind: 'absent' } },
        { lockRelease: { kind: 'failed', detail: '\u001b[2Jcleared' } },
      ]),
    );

    expect(await store.open()).toEqual({ kind: 'ready', previous: { kind: 'absent' } });
    expect(await store.close()).toEqual({
      kind: 'failed',
      detail: 'the credential writer for that account stopped without a readable answer',
    });
  });
});

describe('the remote credential writer that runs as the agent account', () => {
  const remoteTargetIn = (home: string): RemoteWriterTarget => ({
    ...targetIn(home),
    tokenPath: join(home, '.config', 'stendar', 'agent-credentials', 'claude-code.remote-token'),
  });

  const tokenRecord = () =>
    formatAgentRemoteTokenRecord({
      version: 1,
      sha256: agentRemoteTokenDigest(newAgentRemoteToken()),
      createdAt: '2026-11-23T12:00:00.000Z',
      expiresAt: '2026-12-23T12:00:00.000Z',
    });

  it('writes the credential and the token owner-only, reads the credential back and removes both', async () => {
    const home = mkdtempSync(join(tmpdir(), 'stendar-agent-home-'));
    roots.push(home);
    const target = remoteTargetIn(home);
    const store = accountRemoteStore(target, remoteWriterUnderTest);
    const record = tokenRecord();

    try {
      expect(await store.open()).toEqual({ kind: 'ready', previous: { kind: 'absent' } });
      expect(await store.write(secret)).toEqual({
        kind: 'written',
        directorySync: { kind: 'synced' },
      });
      expect(await store.currentCredential()).toEqual({
        kind: 'held',
        credentialId: `ncr_${'1'.repeat(32)}`,
      });
      expect(await store.replaceToken(record)).toEqual({
        kind: 'replaced',
        directorySync: { kind: 'synced' },
      });
      expect(readFileSync(target.tokenPath, 'utf8')).toBe(record);
      expect(statSync(target.tokenPath).mode & 0o777).toBe(0o600);
      expect(await store.removeFile('token')).toEqual({
        kind: 'removed',
        directorySync: { kind: 'synced' },
      });
      expect(await store.removeFile('credential')).toMatchObject({ kind: 'removed' });
      expect(await store.removeFile('token')).toEqual({ kind: 'absent' });
    } finally {
      await store.close();
    }
  }, 60_000);

  it('writes no token that is not a token record', async () => {
    const home = mkdtempSync(join(tmpdir(), 'stendar-agent-home-'));
    roots.push(home);
    const target = remoteTargetIn(home);
    const store = accountRemoteStore(target, remoteWriterUnderTest);

    try {
      expect((await store.open()).kind).toBe('ready');
      expect(await store.replaceToken('not a record\n')).toEqual({
        kind: 'unwritable',
        message: 'the remote token record is malformed',
      });
    } finally {
      await store.close();
    }
    expect(() => lstatSync(target.tokenPath)).toThrow();
  }, 60_000);

  it('refuses a token path other than the one beside the credential', async () => {
    const home = mkdtempSync(join(tmpdir(), 'stendar-agent-home-'));
    roots.push(home);
    const store = accountRemoteStore(
      { ...remoteTargetIn(home), tokenPath: join(home, '.bashrc') },
      remoteWriterUnderTest,
    );

    try {
      expect(await store.open()).toEqual({
        kind: 'unsafe',
        message: 'the credential path does not belong to this account',
      });
    } finally {
      await store.close();
    }
  }, 60_000);
});

describe('agent account lookup', () => {
  const host = (answers: Readonly<Record<string, string>>): SystemHost =>
    ({
      computer: new SystemComputer({
        run: async (command: string, args: readonly string[]) => {
          const stdout = answers[[command, ...args].join(' ')];
          return stdout === undefined ? { code: 2, stdout: '' } : { code: 0, stdout };
        },
        chown: () => undefined,
      }),
    }) as unknown as SystemHost;

  it('reads the uid, home and groups of the account and the service uid', async () => {
    const accounts = systemAgentAccounts(
      host({
        'getent passwd grok': 'grok:x:1001:1001::/home/grok:/bin/bash\n',
        'id -Gn grok': 'grok stendar-clients\n',
        'getent passwd stendar': 'stendar:x:991:991::/var/lib/stendar:/usr/sbin/nologin\n',
      }),
    );

    expect(await accounts.lookup('grok')).toEqual({
      uid: 1001,
      gid: 1001,
      home: '/home/grok',
      groups: ['grok', 'stendar-clients'],
      serviceUid: 991,
    });
    expect(await accounts.lookup('nobody-here')).toBeUndefined();
  });
});

describe('reading a protected service directory', () => {
  it('lists every entry under it with the directories above it, and reads a missing directory as empty', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-protected-tree-'));
    roots.push(root);
    mkdirSync(join(root, 'nested'), { mode: 0o711 });
    writeFileSync(join(root, 'nested', 'custody.json'), '{}\n', { mode: 0o644 });

    const tree = readProtectedTree(root);
    const missing = readProtectedTree(join(root, 'absent'));

    expect(tree.kind).toBe('read');
    expect(tree.kind === 'read' ? tree.entries.map((entry) => entry.ancestors.length) : []).toEqual(
      [0, 1, 2],
    );
    expect(missing).toEqual({ kind: 'read', root: join(root, 'absent'), entries: [] });
  });

  it('reports a directory it cannot list as unreadable rather than safe', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-protected-tree-'));
    roots.push(root);
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });

    const tree = readProtectedTree(root, {
      lstatSync,
      readdirSync: () => {
        throw denied;
      },
    });

    expect(tree).toEqual({ kind: 'unreadable', root, cause: denied });
  });
});
