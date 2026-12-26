import { globSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const cliSrcRoot = join(packageRoot, 'src');

const allowedIntegrationImports = new Set([
  '@stendar/control/actions',
  '@stendar/control/actions/operations',
  '@stendar/control/audit',
  '@stendar/control/audit/operations',
  '@stendar/control/authority',
  '@stendar/control/authority/approval-settings',
  '@stendar/control/authority/capability-controls',
  '@stendar/control/authority/control-changes',
  '@stendar/control/authority/decisions',
  '@stendar/control/authority/emergency',
  '@stendar/control/authority/financial-operations',
  '@stendar/control/authority/messaging',
  '@stendar/control/authority/messaging/operations',
  '@stendar/control/authority/operations',
  '@stendar/control/authority/proposals',
  '@stendar/control/authority/provider-operations',
  '@stendar/control/authority/standing-authorizations',
  '@stendar/control/books',
  '@stendar/control/books/operations',
  '@stendar/control/contracts',
  '@stendar/control/contracts/decision-material',
  '@stendar/control/contracts/domain-envelopes',
  '@stendar/control/contracts/emergency-answers',
  '@stendar/control/contracts/shell-words',
  '@stendar/control/doctor',
  '@stendar/control/identity',
  '@stendar/control/identity/enrollment/assembly',
  '@stendar/control/identity/operations',
  '@stendar/control/identity/owner/operations',
  '@stendar/control/identity/recovery/assembly',
  '@stendar/control/identity/sessions/assembly',
  '@stendar/control/lifecycle',
  '@stendar/control/lifecycle/assembly',
  '@stendar/control/resources',
  '@stendar/control/resources/packaged',
  '@stendar/control/resources/process-signal',
  '@stendar/control/resources/state-file',
  '@stendar/control/resources/termination',
]);

const sourceControlImports = () => {
  const sourceFiles = globSync('**/*.ts', { cwd: cliSrcRoot }).map((relativePath) =>
    relativePath.replaceAll('\\', '/'),
  );
  expect(sourceFiles.length).toBeGreaterThan(0);
  return [
    ...new Set(
      sourceFiles.flatMap((relativePath) => {
        const text = readFileSync(join(cliSrcRoot, relativePath), 'utf8');
        return [...text.matchAll(/['"](@stendar\/control(?:\/[^'"]*)?)['"]/gu)].map(
          (match) => `${relativePath}: ${match[1]}`,
        );
      }),
    ),
  ];
};

describe('CLI production surface independence from @stendar/control', () => {
  it('keeps legacy CLI sources off the control package except the offline verifier audit contract', () => {
    const legacyImports = sourceControlImports().filter(
      (entry) => !entry.startsWith('integration/'),
    );
    expect(legacyImports.toSorted()).toEqual([
      'evidence-verify.ts: @stendar/control/audit',
      'release/internal-program.ts: @stendar/control/resources/packaged',
      'release/release-launcher.ts: @stendar/control/resources/packaged',
      'release/release-layout.ts: @stendar/control/resources/packaged',
    ]);

    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(manifest.dependencies?.['@stendar/control']).toBe('workspace:*');
  });

  it('limits the integration root to control contract entrypoints', () => {
    const integrationImports = sourceControlImports().filter((entry) =>
      entry.startsWith('integration/'),
    );
    expect(integrationImports.length).toBeGreaterThan(0);
    expect(
      integrationImports.filter(
        (entry) => !allowedIntegrationImports.has(entry.slice(entry.indexOf('@stendar/control'))),
      ),
    ).toEqual([]);
  });
});

describe('CLI offline verifier canonicalization independence', () => {
  it('imports the audit contract for the manifest schema, the repair record and the canonical vectors while keeping canonicalization in the verifier', () => {
    const controlImports = sourceControlImports().filter((entry) =>
      entry.startsWith('evidence-verify.ts:'),
    );
    expect(controlImports).toEqual(['evidence-verify.ts: @stendar/control/audit']);

    const verifier = readFileSync(join(cliSrcRoot, 'evidence-verify.ts'), 'utf8');
    const importedNames = [
      ...verifier.matchAll(
        /import\s+(?:type\s+)?\{([^}]+)\}\s*from\s*['"]@stendar\/control\/audit['"]/gu,
      ),
    ].flatMap((match) =>
      match[1]!
        .split(',')
        .map((name) => name.trim().replace(/^type\s+/u, ''))
        .filter((name) => name.length > 0),
    );
    expect(importedNames).toEqual([
      'AUDIT_CHAIN_RECOVERY_EVENT',
      'AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX',
      'AuditChainRecoverySchema',
      'AuditEvidenceManifestSchema',
      'SIGNED_ARTIFACT_V1_CANONICAL_VECTORS',
      'AuditChainRecovery',
      'AuditEvidenceManifest',
    ]);
    expect(verifier).not.toContain('canonicalJsonBytes');
    expect(verifier).not.toContain('canonicalJsonSha256');
    expect(verifier).toContain('const canonicalizeForHash');
    expect(verifier).toContain('export const canonicalJsonStringify');

    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(manifest.dependencies ?? {}).toHaveProperty('@stendar/control');
  });
});
