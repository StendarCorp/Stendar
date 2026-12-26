import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { failed, passed } from '../scenario-support.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';

const auditSchema = z.object({
  kind: z.literal('verified'),
  ok: z.literal(true),
  checkedRecords: z.number().int().nonnegative(),
});

const exportSchema = z.object({
  kind: z.literal('exported'),
  exportDirectory: z.string().optional(),
  exportFileReference: z.string(),
  manifestReference: z.string(),
  publicKeyReference: z.string(),
  digest: z.string(),
  byteCount: z.number().int().nonnegative(),
  recordCount: z.number().int().positive().optional(),
  withheldRecords: z.number().int().nonnegative().optional(),
});

const readPageSchema = z.object({
  accepted: z.literal(true),
  records: z.array(z.object({ ordinal: z.number().int().positive() })),
  withheldRecords: z.number().int().nonnegative().optional(),
  nextCursor: z.string().nullable(),
});

const manifestSchema = z.object({ auditHead: z.object({ ordinal: z.number().int().positive() }) });

const auditReadPageLimit = 100;

async function readEveryPage(
  context: ScenarioContext,
): Promise<{ readonly shown: number; readonly withheld: number | null }> {
  const pages: unknown[] = [];
  let shown = 0;
  let withheld: number | null = 0;
  let cursor: string | null = null;
  for (let pageCount = 0; pageCount < auditReadPageLimit; pageCount += 1) {
    const stdout = await context.runCli(
      [
        'audit',
        'read',
        '--limit',
        '50',
        '--automation',
        ...(cursor === null ? [] : ['--cursor', cursor]),
      ],
      `${context.passphrase}\n`,
    );
    const page = readPageSchema.parse(JSON.parse(stdout));
    pages.push(page);
    shown += page.records.length;
    withheld =
      withheld === null || page.withheldRecords === undefined
        ? null
        : withheld + page.withheldRecords;
    cursor = page.nextCursor;
    if (cursor === null) {
      context.writeEvidence('30a-audit-read-pages.json', JSON.stringify(pages));
      return { shown, withheld };
    }
  }
  context.writeEvidence('30a-audit-read-pages.json', JSON.stringify(pages));
  throw new Error(`audit read still named a next page after ${auditReadPageLimit} pages`);
}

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
  invariantIds: [
    'audit-initial-chain',
    'audit-read-accounts-for-chain',
    'audit-export-location',
    'audit-final-chain',
    'audit-offline-export',
  ],
  prerequisites: ['credential-revocation', 'unavailable-capabilities'],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: [
    '30-audit-verify-initial.json',
    '30a-audit-read-pages.json',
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
      const read = await readEveryPage(context);
      results.push(
        read.withheld !== null && read.shown + read.withheld === initial.checkedRecords
          ? passed('audit-read-accounts-for-chain')
          : failed(
              'audit-read-accounts-for-chain',
              `audit read showed ${read.shown} records and accounted for ${read.withheld ?? 'none'} withheld of ${initial.checkedRecords} verified records`,
            ),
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
          failed('audit-export-location', 'audit export failed'),
          failed('audit-offline-export', 'audit export failed'),
          failed('audit-final-chain', 'audit export failed before final verification'),
        ];
      }
      const exportedText = exportedResult.stdout;
      const exported = exportSchema.parse(JSON.parse(exportedText));
      const exportRoot =
        exported.exportDirectory ?? join(context.scratchRoot, 'state', 'audit-exports');
      const manifest = manifestSchema.parse(
        JSON.parse(readFileSync(join(exportRoot, exported.manifestReference), 'utf8')),
      );
      const exportLines = readFileSync(join(exportRoot, exported.exportFileReference), 'utf8')
        .split('\n')
        .filter((line) => line.length > 0).length;
      results.push(
        exported.exportDirectory !== undefined &&
          realpathSync(exported.exportDirectory) ===
            realpathSync(join(context.scratchRoot, 'state', 'audit-exports')) &&
          exported.recordCount === exportLines &&
          exported.withheldRecords !== undefined &&
          exported.recordCount + exported.withheldRecords === manifest.auditHead.ordinal
          ? passed('audit-export-location')
          : failed(
              'audit-export-location',
              `export named ${exported.exportDirectory ?? 'no folder'}, ${exported.recordCount ?? 'no'} records and ${exported.withheldRecords ?? 'no'} left out; the file holds ${exportLines} lines, and in a chain without loss or damage the two counts add up to the last exported record's number, ${manifest.auditHead.ordinal}`,
            ),
      );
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
