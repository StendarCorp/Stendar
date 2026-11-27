declare module 'istanbul-lib-coverage' {
  export interface CoverageSummary {
    toJSON(): unknown;
  }

  export interface FileCoverage {
    toSummary(): CoverageSummary;
  }

  export function createFileCoverage(data: object): FileCoverage;

  const libCoverage: { readonly createFileCoverage: typeof createFileCoverage };
  export default libCoverage;
}
