import { describe, expect, it } from 'vitest';
import { compileDiagnostics, diagnosticCodes } from './type-probe.js';

const errors = compileDiagnostics(
  `
import { decide, type CuratedConnection, type RecordValue } from './curated-support.js';
import type { AcceptanceProof } from './terms-confirmation.js';
declare const connection: CuratedConnection;
declare const request: RecordValue;
declare const proof: AcceptanceProof;
`,
  {
    withProof: `
void decide(connection, request, { outcome: 'rejected' });
void decide(connection, request, { outcome: 'accepted', proof });
`,
    withoutProof: `void decide(connection, request, { outcome: 'accepted' });`,
    forgedProof: `
const forged: AcceptanceProof = { requestId: 'ccr_1', proposal: {} };
void decide(connection, request, { outcome: 'accepted', proof: forged });
`,
    bareOutcome: `void decide(connection, request, 'accepted');`,
  },
);

const codesOf = (found: readonly { readonly code: number }[]): number[] =>
  found.map(({ code }) => code);

describe('acceptance proof', () => {
  it('lets a command reject a request without proof and accept one only with the proof the consent helper returned', () => {
    expect(errors.withProof).toStrictEqual([]);
  });

  it('refuses to compile an accept that carries no proof', () => {
    expect(codesOf(errors.withoutProof)).toStrictEqual([diagnosticCodes.argumentNotAssignable]);
  });

  it('refuses to compile a proof built outside the consent helper', () => {
    expect(codesOf(errors.forgedProof)).toStrictEqual([diagnosticCodes.missingPrivateProperty]);
  });

  it('refuses to compile an accept that passes the bare outcome string', () => {
    expect(codesOf(errors.bareOutcome)).toStrictEqual([diagnosticCodes.argumentNotAssignable]);
  });
});
