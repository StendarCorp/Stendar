declare module 'istanbul-lib-coverage' {
  export interface CoverageSummary {
    toJSON(): unknown;
  }

  export interface CoveredCopy {
    statementMap: Record<string, unknown>;
    s: Record<string, number>;
    fnMap: Record<string, unknown>;
    f: Record<string, number>;
    branchMap: Record<string, unknown>;
    b: Record<string, readonly number[]>;
  }

  export interface FileCoverageData extends CoveredCopy {
    path: string;
    otherCopies?: readonly CoveredCopy[];
  }

  export interface FileCoverage {
    readonly data: FileCoverageData;
    toSummary(): CoverageSummary;
  }

  export interface CoverageMap {
    files(): string[];
    fileCoverageFor(file: string): FileCoverage;
    addFileCoverage(coverage: FileCoverage | FileCoverageData): void;
  }

  export function createFileCoverage(data: object): FileCoverage;

  const libCoverage: { readonly createFileCoverage: typeof createFileCoverage };
  export default libCoverage;
}
