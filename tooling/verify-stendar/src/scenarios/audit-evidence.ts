import { join } from 'node:path';

import { z } from 'zod';

import { failed, passed } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtDaemonEntry } from '../types.js';

const auditSchema = z.object({
  kind: z.literal('verified'),
  ok: z.literal(true),
  checkedRecords: z.number().int().nonnegative(),
});

const exportSchema = z.object({
  kind: z.literal('exported'),
  exportFileReference: z.string(),
  manifestReference: z.string(),
  publicKeyReference: z.string(),
  digest: z.string(),
  byteCount: z.number().int().nonnegative(),
});

async function verifyAudit(
  context: ScenarioContext,
  evidenceName: string,
): Promise<z.infer<typeof auditSchema>> {
  const stdout = await context.runCli(
    ['audit', 'verify', '--automation'],
    `${context.passphrase}\n`,
  );
  context.writeEvidence(evidenceName, stdout);
  return auditSchema.parse(JSON.parse(stdout));
}

export const auditEvidenceScenario: ScenarioModule = {
  name: 'audit-evidence',
  invariantIds: ['audit-initial-chain', 'audit-final-chain', 'audit-offline-export'],
  prerequisites: ['credential-revocation', 'unavailable-capabilities'],
  entrypoints: [builtDaemonEntry, builtCliEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    '30-audit-verify-initial.json',
    '31-audit-export.json',
    '32-audit-offline-verify.json',
    '33-audit-verify-final.json',
  ],
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => {
      const results: InvariantResult[] = [];
      const initial = await verifyAudit(context, '30-audit-verify-initial.json');
      results.push(
        initial.ok
          ? passed('audit-initial-chain')
          : failed('audit-initial-chain', 'initial audit verification failed'),
      );
      const exportedResult = await context.runCliResult(
        ['audit', 'export', '--automation'],
        `${context.passphrase}\n`,
      );
      context.writeEvidence(
        '31-audit-export.json',
        JSON.stringify({
          status: exportedResult.status,
          stdout: exportedResult.stdout,
          stderr: exportedResult.stderr,
        }),
      );
      if (exportedResult.status !== 0) {
        return [
          ...results,
          failed('audit-offline-export', 'audit export failed'),
          failed('audit-final-chain', 'audit export failed before final verification'),
        ];
      }
      const exportedText = exportedResult.stdout;
      const exported = exportSchema.parse(JSON.parse(exportedText));
      const exportRoot = join(context.scratchRoot, 'state', 'audit-exports');
      const offline = await context.runCliResult([
        'evidence',
        'verify',
        join(exportRoot, exported.manifestReference),
        '--public-key',
        join(exportRoot, exported.publicKeyReference),
        '--export',
        join(exportRoot, exported.exportFileReference),
      ]);
      context.writeEvidence(
        '32-audit-offline-verify.json',
        JSON.stringify({ status: offline.status, output: offline.stdout }),
      );
      results.push(
        offline.status === 0
          ? passed('audit-offline-export')
          : failed('audit-offline-export', 'offline verifier rejected the exported manifest'),
      );
      const final = await verifyAudit(context, '33-audit-verify-final.json');
      results.push(
        final.ok && final.checkedRecords >= 1
          ? passed('audit-final-chain')
          : failed('audit-final-chain', 'final audit chain was not intact'),
      );
      return results;
    },
  },
};
