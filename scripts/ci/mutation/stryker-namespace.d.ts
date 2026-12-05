interface StrykerMutantCoverage {
  readonly static: Record<string, number>;
  readonly perTest: Record<string, Record<string, number>>;
}

interface StrykerNamespace {
  activeMutant?: string;
  currentTestId?: string;
  mutantCoverage?: StrykerMutantCoverage;
}

declare var __stryker__: StrykerNamespace | undefined;
