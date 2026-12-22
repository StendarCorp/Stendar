import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Schema } from 'effect';

const hitsSchema = Schema.Record(Schema.String, Schema.Number);
const reportSchema = Schema.fromJsonString(hitsSchema);

type MutantHits = typeof hitsSchema.Type;

export const mutantNamespace = (): StrykerNamespace => (globalThis.__stryker__ ??= {});

export const childTestId = 'child-after-harness-load';

const coverageSetting = 'coverage';
const mutantSetting = 'mutant';

const moduleRegisterDeprecation = 'DEP0205';

const childPreloadUrl = (input: {
  readonly coverageDirectory: string;
  readonly activeMutant: string | undefined;
}): string => {
  const url = new URL('./child-process.ts', import.meta.url);
  url.searchParams.set(coverageSetting, input.coverageDirectory);
  if (input.activeMutant !== undefined) url.searchParams.set(mutantSetting, input.activeMutant);
  return url.href;
};

export const childSettings = (
  preloadUrl: string,
): {
  readonly coverageDirectory: string | undefined;
  readonly activeMutant: string | undefined;
} => {
  const { searchParams } = new URL(preloadUrl);
  return {
    coverageDirectory: searchParams.get(coverageSetting) ?? undefined,
    activeMutant: searchParams.get(mutantSetting) ?? undefined,
  };
};

const coverTest = (testId: string, hits: MutantHits): void => {
  const namespace = mutantNamespace();
  const coverage = (namespace.mutantCoverage ??= { static: {}, perTest: {} });
  const covered = (coverage.perTest[testId] ??= {});
  for (const [mutant, count] of Object.entries(hits)) {
    covered[mutant] = (covered[mutant] ?? 0) + count;
  }
};

export interface WatchedChildren {
  readonly nodeOption: string;
  readonly credit: (testId: string | undefined) => void;
}

export const watchChildren = (activeMutant: string | undefined): WatchedChildren => {
  const coverageDirectory = mkdtempSync(join(tmpdir(), 'stendar-mutation-children-'));
  return {
    nodeOption: `--disable-warning=${moduleRegisterDeprecation} --import=${childPreloadUrl({ coverageDirectory, activeMutant })}`,
    credit: (testId) => {
      try {
        if (testId === undefined) return;
        for (const report of readdirSync(coverageDirectory)) {
          coverTest(
            testId,
            Schema.decodeUnknownSync(reportSchema)(
              readFileSync(join(coverageDirectory, report), 'utf8'),
            ),
          );
        }
      } finally {
        rmSync(coverageDirectory, { recursive: true, force: true });
      }
    },
  };
};
