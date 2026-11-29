import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign as signSignature,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

import { AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX } from '@stendar/control/audit';
import type { AuditEvidenceManifestBody } from '@stendar/control/audit';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCli } from '../src/cli.js';
import {
  canonicalJsonStringify,
  hashCanonicalPayload,
  SIGNED_ARTIFACT_V1_CANONICAL_VECTORS,
  verifyEvidenceManifestOffline,
} from '../src/evidence-verify.js';

const runCli = async (
  args: string[],
  dependencies: Parameters<typeof createCli>[0] = {},
): Promise<void> => {
  const cli = createCli(dependencies);
  await cli.parseAsync(args, { from: 'user' });
};

const toPortableWorkspacePath = (filePath: string): string =>
  filePath.replace(/\\/gu, '/').replace(/^[A-Za-z]:/u, '');

const workspacePath = (...segments: string[]): string => posix.join('/workspace', ...segments);

const createProcessMock = (): { process: { cwd(): string } } => ({
  process: { cwd: () => '/workspace' },
});

const goldenAuditExportBytes = (): Uint8Array =>
  readFileSync(
    new URL(
      '../../../apps/local-runtime/tests/fixtures/redesign/audit-owner-v1.golden.jsonl',
      import.meta.url,
    ),
  );

const goldenAuditHead = {
  hash: '4ddb3e7bb272af10ae75e889e6d37f570ddbd9615cac776e72c13ede8f25f53d',
  ordinal: 2,
};

const createSignedAuditExportFixture = (
  exportBytes: Uint8Array = goldenAuditExportBytes(),
  auditHead: AuditEvidenceManifestBody['auditHead'] = goldenAuditHead,
): {
  readonly manifest: AuditEvidenceManifestBody & { readonly signature: string };
  readonly publicKeyPem: string;
  readonly exportFileBytes: Uint8Array;
} => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const keyId = createHash('sha256')
    .update(createPublicKey(publicKeyPem).export({ format: 'der', type: 'spki' }))
    .digest('hex');
  const exportSha256 = createHash('sha256').update(exportBytes).digest('hex');
  const body: AuditEvidenceManifestBody = {
    auditHead,
    createdAt: '2026-09-14T01:00:00.000Z',
    exportFile: { byteCount: exportBytes.byteLength, sha256: exportSha256 },
    lineage: { generation: 1, keyId },
    runtimeInstance: 'runtime-1',
    schemaVersion: 1,
    scope: 'workspace-alpha',
    sources: [
      { family: 'audit-chain-export', sha256: exportSha256, byteCount: exportBytes.byteLength },
    ],
    stateLineage: 'state-1',
  };
  return {
    exportFileBytes: exportBytes,
    manifest: {
      ...body,
      signature: signSignature(
        null,
        Buffer.concat([
          Buffer.from(`${AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX}\n`, 'utf8'),
          canonicalJsonBytes(body),
        ]),
        privateKey,
      ).toString('base64'),
    },
    publicKeyPem,
  };
};

const createOutputMock = (): Pick<Console, 'log' | 'warn' | 'error'> => ({
  log: vi.fn<Console['log']>(),
  warn: vi.fn<Console['warn']>(),
  error: vi.fn<Console['error']>(),
});

describe('stendar CLI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('verifies an untouched manifest and export pair and reports the audit head', () => {
    const fixture = createSignedAuditExportFixture();
    const result = verifyEvidenceManifestOffline({
      exportFileBytes: fixture.exportFileBytes,
      manifest: fixture.manifest,
      publicKeyPem: fixture.publicKeyPem,
    });

    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.auditHead).toEqual(fixture.manifest.auditHead);
    expect(JSON.stringify(fixture.manifest)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(fixture.manifest)).not.toContain('publicKeyPem');
  });

  it('reports an export digest mismatch after one byte of the export file changes', () => {
    const fixture = createSignedAuditExportFixture();
    const tampered = Buffer.from(fixture.exportFileBytes);
    tampered[0] = tampered[0] === 0x7b ? 0x5b : 0x7b;
    const result = verifyEvidenceManifestOffline({
      exportFileBytes: tampered,
      manifest: fixture.manifest,
      publicKeyPem: fixture.publicKeyPem,
    });

    expect(result.valid).toBe(false);
    expect(result.issues).toContain('export digest mismatch');
    expect(result.issues).not.toContain('signature failure');
    expect(result.auditHead).toEqual(fixture.manifest.auditHead);
  });

  it('reports a signature failure after the manifest body changes', () => {
    const fixture = createSignedAuditExportFixture();
    const result = verifyEvidenceManifestOffline({
      exportFileBytes: fixture.exportFileBytes,
      manifest: { ...fixture.manifest, createdAt: '2026-09-14T01:00:01.000Z' },
      publicKeyPem: fixture.publicKeyPem,
    });

    expect(result.valid).toBe(false);
    expect(result.issues).toContain('signature failure');
    expect(result.issues).not.toContain('export digest mismatch');
  });

  it('reports an audit head mismatch when the signed head is not the last exported record', () => {
    const fixture = createSignedAuditExportFixture(goldenAuditExportBytes(), {
      hash: '0a507037eb3f7caadf07a23273620f28ec7e79eccb9662cabf26bc652213f025',
      ordinal: 1,
    });
    const result = verifyEvidenceManifestOffline({
      exportFileBytes: fixture.exportFileBytes,
      manifest: fixture.manifest,
      publicKeyPem: fixture.publicKeyPem,
    });

    expect(result).toEqual({
      auditHead: fixture.manifest.auditHead,
      issues: ['audit head mismatch at ordinal 2'],
      valid: false,
    });
  });

  it.each([
    ['an array line', '[]\n', 'export record malformed at line 1'],
    ['a null line', 'null\n', 'export record malformed at line 1'],
    ['a truncated JSON line', '{"hash":\n', 'export record malformed at line 1'],
    ['a blank line', '\n', 'export record malformed at line 1'],
    [
      'a string ordinal',
      '{"hash":"0a507037eb3f7caadf07a23273620f28ec7e79eccb9662cabf26bc652213f025","ordinal":"1","previousHash":null}\n',
      'export record malformed at line 1',
    ],
    [
      'a numeric previous hash',
      '{"hash":"0a507037eb3f7caadf07a23273620f28ec7e79eccb9662cabf26bc652213f025","ordinal":1,"previousHash":0}\n',
      'export record malformed at line 1',
    ],
    [
      'a final line without its newline',
      Buffer.from(goldenAuditExportBytes()).toString('utf8').trimEnd(),
      'export record malformed at line 2',
    ],
    ['an empty export', '', 'audit head mismatch at ordinal 2'],
  ])('rejects a signed export holding %s as not a hashed audit record chain', (_, text, issue) => {
    const fixture = createSignedAuditExportFixture(Buffer.from(text, 'utf8'));
    const result = verifyEvidenceManifestOffline({
      exportFileBytes: fixture.exportFileBytes,
      manifest: fixture.manifest,
      publicKeyPem: fixture.publicKeyPem,
    });

    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([issue]);
  });

  it('rejects retired model-run and code-mode source families in the manifest schema', () => {
    const fixture = createSignedAuditExportFixture();
    for (const family of ['model-run', 'code-mode']) {
      const result = verifyEvidenceManifestOffline({
        exportFileBytes: fixture.exportFileBytes,
        manifest: {
          ...fixture.manifest,
          sources: [{ family, sha256: 'a'.repeat(64), byteCount: 1 }],
        },
        publicKeyPem: fixture.publicKeyPem,
      });
      expect(result.valid).toBe(false);
      expect(result.issues).toEqual(['evidence manifest failed schema validation']);
      expect(result.auditHead).toBeNull();
    }
  });

  it('reproduces every shared signed-artifact canonical vector with the verifier canonicalization', () => {
    expect(SIGNED_ARTIFACT_V1_CANONICAL_VECTORS.length).toBeGreaterThan(0);
    for (const vector of SIGNED_ARTIFACT_V1_CANONICAL_VECTORS) {
      expect(canonicalJsonStringify(vector.payload), vector.name).toBe(vector.canonicalJson);
      expect(hashCanonicalPayload(vector.payload), vector.name).toBe(vector.sha256);
    }
  });

  it('verifies an untouched export pair through the evidence verify command', async () => {
    const output = createOutputMock();
    const { process } = createProcessMock();
    const fixture = createSignedAuditExportFixture();
    const readFileMock = vi.fn().mockImplementation(async (filePath: string) => {
      const portablePath = toPortableWorkspacePath(filePath);
      if (portablePath === workspacePath('manifest.json')) {
        return JSON.stringify(fixture.manifest);
      }
      if (portablePath === workspacePath('lineage.pem')) {
        return fixture.publicKeyPem;
      }
      if (portablePath === workspacePath('export.jsonl')) {
        return Buffer.from(fixture.exportFileBytes).toString('utf8');
      }
      throw new Error(`Unexpected path: ${filePath}`);
    });

    await runCli(
      [
        'evidence',
        'verify',
        'manifest.json',
        '--public-key',
        'lineage.pem',
        '--export',
        'export.jsonl',
      ],
      { output, process, readFile: readFileMock },
    );

    const rendered = vi.mocked(output.log).mock.calls[0]?.[0] as string;
    const parsed = JSON.parse(rendered) as {
      valid: boolean;
      auditHead: { ordinal: number; hash: string };
      issues: string[];
    };
    expect(parsed.valid).toBe(true);
    expect(parsed.issues).toEqual([]);
    expect(parsed.auditHead).toEqual(fixture.manifest.auditHead);
  });

  it('matches the signed digest over export bytes that are not valid UTF-8 and then rejects them as records', async () => {
    const output = createOutputMock();
    const { process } = createProcessMock();
    const exportFileBytes = Buffer.from([0xff, 0x00, 0x7b]);
    const fixture = createSignedAuditExportFixture(exportFileBytes);
    const readFileMock = vi.fn().mockImplementation(async (filePath: string) => {
      const portablePath = toPortableWorkspacePath(filePath);
      if (portablePath === workspacePath('manifest.json')) {
        return JSON.stringify(fixture.manifest);
      }
      if (portablePath === workspacePath('lineage.pem')) {
        return fixture.publicKeyPem;
      }
      if (portablePath === workspacePath('export.jsonl')) {
        return exportFileBytes;
      }
      throw new Error(`Unexpected path: ${filePath}`);
    });

    await expect(
      runCli(
        [
          'evidence',
          'verify',
          'manifest.json',
          '--public-key',
          'lineage.pem',
          '--export',
          'export.jsonl',
        ],
        { output, process, readFile: readFileMock },
      ),
    ).rejects.toThrow('Evidence manifest verification failed: export file is not valid UTF-8');

    const rendered = vi.mocked(output.log).mock.calls[0]?.[0] as string;
    const parsed = JSON.parse(rendered) as { valid: boolean; issues: string[] };
    expect(parsed.valid).toBe(false);
    expect(parsed.issues).toEqual(['export file is not valid UTF-8']);
  });

  it('reports a digest mismatch from the evidence verify command after the export changes', async () => {
    const output = createOutputMock();
    const { process } = createProcessMock();
    const fixture = createSignedAuditExportFixture();
    const readFileMock = vi.fn().mockImplementation(async (filePath: string) => {
      const portablePath = toPortableWorkspacePath(filePath);
      if (portablePath === workspacePath('manifest.json')) {
        return JSON.stringify(fixture.manifest);
      }
      if (portablePath === workspacePath('lineage.pem')) {
        return fixture.publicKeyPem;
      }
      if (portablePath === workspacePath('export.jsonl')) {
        return `${Buffer.from(fixture.exportFileBytes).toString('utf8')} `;
      }
      throw new Error(`Unexpected path: ${filePath}`);
    });

    await expect(
      runCli(
        [
          'evidence',
          'verify',
          'manifest.json',
          '--public-key',
          'lineage.pem',
          '--export',
          'export.jsonl',
        ],
        { output, process, readFile: readFileMock },
      ),
    ).rejects.toThrow('Evidence manifest verification failed');

    const rendered = vi.mocked(output.log).mock.calls[0]?.[0] as string;
    const parsed = JSON.parse(rendered) as { valid: boolean; issues: string[] };
    expect(parsed.valid).toBe(false);
    expect(parsed.issues).toContain('export digest mismatch');
  });

  it('reports a signature failure from the evidence verify command after the manifest body changes', async () => {
    const output = createOutputMock();
    const { process } = createProcessMock();
    const fixture = createSignedAuditExportFixture();
    const readFileMock = vi.fn().mockImplementation(async (filePath: string) => {
      const portablePath = toPortableWorkspacePath(filePath);
      if (portablePath === workspacePath('manifest.json')) {
        return JSON.stringify({ ...fixture.manifest, scope: 'workspace-beta' });
      }
      if (portablePath === workspacePath('lineage.pem')) {
        return fixture.publicKeyPem;
      }
      if (portablePath === workspacePath('export.jsonl')) {
        return Buffer.from(fixture.exportFileBytes).toString('utf8');
      }
      throw new Error(`Unexpected path: ${filePath}`);
    });

    await expect(
      runCli(
        [
          'evidence',
          'verify',
          'manifest.json',
          '--public-key',
          'lineage.pem',
          '--export',
          'export.jsonl',
        ],
        { output, process, readFile: readFileMock },
      ),
    ).rejects.toThrow('Evidence manifest verification failed');

    const rendered = vi.mocked(output.log).mock.calls[0]?.[0] as string;
    const parsed = JSON.parse(rendered) as { valid: boolean; issues: string[] };
    expect(parsed.valid).toBe(false);
    expect(parsed.issues).toContain('signature failure');
  });
});
