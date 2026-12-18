import { randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  agentCredentialFile,
  agentRemoteTokenFile,
  parseAgentCredentialName,
  type AgentCredentialName,
} from '@stendar/control/lifecycle';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readAgentCredential, readAgentRemoteToken } from '../src/installation.js';

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const name = ((): AgentCredentialName => {
  const parsed = parseAgentCredentialName('claude-code');
  if (parsed === undefined) throw new Error('invalid test credential name');
  return parsed;
})();

const configDirectory = async (): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), 'stendar-agent-credential-files-'));
  roots.push(root);
  const directory = path.join(root, 'agent-credentials');
  await mkdir(directory, { mode: 0o700 });
  await chmod(directory, 0o700);
  return root;
};

const ownerOnlyFile = async (filePath: string, contents: string): Promise<void> => {
  await writeFile(filePath, contents, { mode: 0o600 });
  await chmod(filePath, 0o600);
};

const agentSecret = (): string =>
  `stendar_credential_ncr_${randomBytes(16).toString('hex')}_${randomBytes(32).toString('base64url')}`;

const remoteTokenRecord = {
  version: 1,
  sha256: randomBytes(32).toString('hex'),
  createdAt: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-31T00:00:00.000Z',
};

const watchBufferAllocations = (): {
  readonly holding: (secret: string) => number;
  readonly count: () => number;
} => {
  const allocate = Buffer.alloc.bind(Buffer);
  const allocated: Buffer[] = [];
  vi.spyOn(Buffer, 'alloc').mockImplementation((...input: Parameters<typeof Buffer.alloc>) => {
    const buffer = allocate(...input);
    allocated.push(buffer);
    return buffer;
  });
  return {
    holding: (secret) => allocated.filter((buffer) => buffer.includes(secret, 0, 'utf8')).length,
    count: () => allocated.length,
  };
};

describe('agent credential file reader', () => {
  it('leaves no buffer holding the credential after a read that returns it', async () => {
    const config = await configDirectory();
    const secret = agentSecret();
    await ownerOnlyFile(agentCredentialFile({ configDirectory: config, name }).path, `${secret}\n`);
    const allocations = watchBufferAllocations();

    expect(await readAgentCredential({ configDirectory: config, name })).toEqual({
      kind: 'read',
      secret,
    });
    expect(allocations.count()).toBeGreaterThan(0);
    expect(allocations.holding(secret)).toBe(0);
  });

  it('leaves no buffer holding the file after it refuses a malformed credential', async () => {
    const config = await configDirectory();
    const contents = `${agentSecret()} trailing words`;
    await ownerOnlyFile(agentCredentialFile({ configDirectory: config, name }).path, contents);
    const allocations = watchBufferAllocations();

    expect(await readAgentCredential({ configDirectory: config, name })).toEqual({
      kind: 'invalid',
      reason: 'malformed',
    });
    expect(allocations.count()).toBeGreaterThan(0);
    expect(allocations.holding(contents)).toBe(0);
  });

  it('leaves no buffer holding the file after it refuses an oversized credential', async () => {
    const config = await configDirectory();
    const secret = agentSecret();
    await ownerOnlyFile(
      agentCredentialFile({ configDirectory: config, name }).path,
      `${secret}\n${'x'.repeat(2048)}`,
    );
    const allocations = watchBufferAllocations();

    expect(await readAgentCredential({ configDirectory: config, name })).toEqual({
      kind: 'invalid',
      reason: 'malformed',
    });
    expect(allocations.count()).toBeGreaterThan(0);
    expect(allocations.holding(secret)).toBe(0);
  });

  it('leaves no buffer holding the remote token record after a read that returns it', async () => {
    const config = await configDirectory();
    const contents = JSON.stringify(remoteTokenRecord);
    await ownerOnlyFile(
      agentRemoteTokenFile({ configDirectory: config, name }).path,
      `${contents}\n`,
    );
    const allocations = watchBufferAllocations();

    const read = await readAgentRemoteToken({ configDirectory: config, name });
    expect(read).toEqual({ kind: 'read', record: remoteTokenRecord });
    expect(allocations.count()).toBeGreaterThan(0);
    expect(allocations.holding(contents)).toBe(0);
  });
});
