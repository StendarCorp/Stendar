export interface CompileDiagnostic {
  readonly code: number;
  readonly message: string;
}

export const codesOf = (found: readonly CompileDiagnostic[]): number[] =>
  found.map(({ code }) => code);

export const diagnosticCodes = {
  typeNotAssignable: 2322,
  argumentNotAssignable: 2345,
  propertyMissing: 2741,
  uncheckedConversion: 2352,
  missingProperty: 2339,
  unexportedLocal: 2459,
  privateConstructor: 2673,
  missingPrivateProperty: 2739,
  missingReturn: 2366,
  unexportedMember: 2305,
} as const;
