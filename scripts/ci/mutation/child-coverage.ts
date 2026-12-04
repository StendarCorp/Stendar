export type MutantHits = Record<string, number>;

export const mutantNamespace = (): StrykerNamespace => (globalThis.__stryker__ ??= {});

export const childTestId = 'child-after-harness-load';

const coverageSetting = 'coverage';
const mutantSetting = 'mutant';

export const childPreloadUrl = (input: {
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
): { readonly coverageDirectory: string | null; readonly activeMutant: string | null } => {
  const { searchParams } = new URL(preloadUrl);
  return {
    coverageDirectory: searchParams.get(coverageSetting),
    activeMutant: searchParams.get(mutantSetting),
  };
};

export const addHits = (into: MutantHits, hits: MutantHits): void => {
  for (const [mutant, count] of Object.entries(hits)) {
    into[mutant] = (into[mutant] ?? 0) + count;
  }
};

export const coverTest = (testId: string, hits: MutantHits): void => {
  const namespace = mutantNamespace();
  const coverage = (namespace.mutantCoverage ??= { static: {}, perTest: {} });
  addHits((coverage.perTest[testId] ??= {}), hits);
};
