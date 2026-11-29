import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  parseCredentialName,
  readAgentCredential,
  type CredentialName,
} from '../src/credential.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const agentSecret = () =>
  `stendar_credential_ncr_${randomBytes(16).toString('hex')}_${randomBytes(32).toString('base64url')}`;

const credentialName = (value: string): CredentialName => {
  const name = parseCredentialName(value);
  if (name === undefined) throw new Error(`invalid test credential name ${value}`);
  return name;
};

const configDirectory = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-mcp-credential-'));
  roots.push(root);
  mkdirSync(join(root, 'agent-credentials'), { mode: 0o700 });
  chmodSync(join(root, 'agent-credentials'), 0o700);
  return root;
};

const credentialPath = (config: string, name: string) =>
  join(config, 'agent-credentials', `${name}.credential`);

const writeCredential = (config: string, name: string, contents: string, mode = 0o600) => {
  const path = credentialPath(config, name);
  writeFileSync(path, contents, { mode });
  chmodSync(path, mode);
  return path;
};

const read = (config: string, name = 'claude-code') =>
  readAgentCredential({ configDirectory: config, name: credentialName(name) });

describe('agent credential name', () => {
  it('accepts 1 to 64 lowercase letters, digits, and hyphens', () => {
    expect(parseCredentialName('claude-code')).toBe('claude-code');
    expect(parseCredentialName('a')).toBe('a');
    expect(parseCredentialName('x'.repeat(64))).toBe('x'.repeat(64));
  });

  it('rejects empty, oversized, uppercase, dotted, and path-like names', () => {
    for (const value of ['', 'x'.repeat(65), 'Claude', 'claude.code', '../claude', 'a/b', 'a b']) {
      expect(parseCredentialName(value), value).toBeUndefined();
    }
  });
});

describe('agent credential file', () => {
  it('reads the one secret from an owner-only file in an owner-only directory, with or without a trailing newline', async () => {
    const config = configDirectory();
    const plain = agentSecret();
    const terminated = agentSecret();
    writeCredential(config, 'cursor', plain);
    writeCredential(config, 'claude-code', `${terminated}\n`);

    expect(await read(config, 'cursor')).toEqual({ kind: 'read', secret: plain });
    expect(await read(config, 'claude-code')).toEqual({ kind: 'read', secret: terminated });
  });

  it('reads a replaced file on the next call without a restart', async () => {
    const config = configDirectory();
    const first = agentSecret();
    const second = agentSecret();
    writeCredential(config, 'claude-code', `${first}\n`);
    expect(await read(config)).toEqual({ kind: 'read', secret: first });

    const staged = join(config, 'agent-credentials', 'claude-code.credential.tmp');
    writeFileSync(staged, `${second}\n`, { mode: 0o600 });
    chmodSync(staged, 0o600);
    renameSync(staged, credentialPath(config, 'claude-code'));

    expect(await read(config)).toEqual({ kind: 'read', secret: second });
  });

  it('reports missing when the file or the credential directory does not exist', async () => {
    const config = configDirectory();
    expect(await read(config)).toEqual({ kind: 'invalid', reason: 'missing' });

    rmSync(join(config, 'agent-credentials'), { recursive: true });
    expect(await read(config)).toEqual({ kind: 'invalid', reason: 'missing' });
  });

  it('reports not_owner_only when the credential directory grants group or other access', async () => {
    for (const mode of [0o750, 0o705, 0o770, 0o777]) {
      const config = configDirectory();
      writeCredential(config, 'claude-code', agentSecret());
      chmodSync(join(config, 'agent-credentials'), mode);
      expect(await read(config), mode.toString(8)).toEqual({
        kind: 'invalid',
        reason: 'not_owner_only',
      });
    }
  });

  it('reports not_owner_only when the credential directory is a symbolic link to an owner-only directory', async () => {
    const config = configDirectory();
    const elsewhere = mkdtempSync(join(tmpdir(), 'stendar-mcp-credential-target-'));
    roots.push(elsewhere);
    chmodSync(elsewhere, 0o700);
    writeCredential(config, 'claude-code', agentSecret());
    renameSync(credentialPath(config, 'claude-code'), join(elsewhere, 'claude-code.credential'));
    rmSync(join(config, 'agent-credentials'), { recursive: true });
    symlinkSync(elsewhere, join(config, 'agent-credentials'));

    expect(await read(config)).toEqual({ kind: 'invalid', reason: 'not_owner_only' });
  });

  it('reports not_owner_only when the file grants group or other access', async () => {
    for (const mode of [0o640, 0o604, 0o660, 0o644, 0o666]) {
      const config = configDirectory();
      writeCredential(config, 'claude-code', agentSecret(), mode);
      expect(await read(config), mode.toString(8)).toEqual({
        kind: 'invalid',
        reason: 'not_owner_only',
      });
    }
  });

  it('reports not_owner_only when the file is a symbolic link to an owner-only secret file', async () => {
    const config = configDirectory();
    const target = writeCredential(config, 'target', agentSecret());
    symlinkSync(target, credentialPath(config, 'claude-code'));

    expect(await read(config)).toEqual({ kind: 'invalid', reason: 'not_owner_only' });
  });

  it('reports not_owner_only without blocking when the file is a named pipe', async () => {
    const config = configDirectory();
    const created = spawnSync('mkfifo', ['-m', '600', credentialPath(config, 'claude-code')]);
    expect(created.status).toBe(0);

    expect(await read(config)).toEqual({ kind: 'invalid', reason: 'not_owner_only' });
  });

  it('reports not_owner_only when the file is a Unix domain socket', async () => {
    const config = configDirectory();
    const socket = createServer();
    await new Promise<void>((resolve) => {
      socket.listen(credentialPath(config, 'claude-code'), resolve);
    });

    try {
      expect(await read(config)).toEqual({ kind: 'invalid', reason: 'not_owner_only' });
    } finally {
      await new Promise((resolve) => {
        socket.close(resolve);
      });
    }
  });

  it('reports not_owner_only when the credential path is a directory', async () => {
    const config = configDirectory();
    mkdirSync(credentialPath(config, 'claude-code'), { mode: 0o700 });

    expect(await read(config)).toEqual({ kind: 'invalid', reason: 'not_owner_only' });
  });

  it('reports malformed unless the file holds exactly one secret in the credential format', async () => {
    const secret = agentSecret();
    const contents = [
      '',
      '\n',
      `${secret}\n\n`,
      `${secret}\r\n`,
      ` ${secret}`,
      `${secret} `,
      `${secret}\n${agentSecret()}`,
      secret.replace('stendar_credential_', 'stendar_token_'),
      secret.slice(0, -1),
      `${secret}x`,
      'x'.repeat(64 * 1024),
    ];
    for (const content of contents) {
      const config = configDirectory();
      writeCredential(config, 'claude-code', content);
      expect(await read(config), JSON.stringify(content.slice(0, 40))).toEqual({
        kind: 'invalid',
        reason: 'malformed',
      });
    }
  });
});
