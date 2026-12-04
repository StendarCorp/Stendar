import { describe, expect, it } from 'vitest';
import { compileDiagnostics, diagnosticCodes } from './type-probe.js';

const errors = compileDiagnostics(
  `
import { submitProposalDecision } from './curated-proposals.js';
import type { AcceptanceProof, ApprovalProof } from './terms-confirmation.js';
import type { CuratedConnection, CuratedRuntime } from './curated-support.js';
declare const runtime: CuratedRuntime;
declare const connection: CuratedConnection;
declare const challenge: Parameters<typeof submitProposalDecision>[2];
declare const proof: ApprovalProof;
declare const requestProof: AcceptanceProof;
const approval = { pinPolicyRevision: false, approvalValidity: null };
`,
  {
    withProof: `
void submitProposalDecision(runtime, connection, challenge, { outcome: 'rejected' });
void submitProposalDecision(runtime, connection, challenge, { outcome: 'changes_requested' });
void submitProposalDecision(runtime, connection, challenge, { outcome: 'approved_once', proof, ...approval });
`,
    withoutProof: `void submitProposalDecision(runtime, connection, challenge, { outcome: 'approved_once', ...approval });`,
    forgedProof: `
const forged: ApprovalProof = { decision: 'proposal', requestId: 'act_1', proposal: {} };
void submitProposalDecision(runtime, connection, challenge, { outcome: 'approved_once', proof: forged, ...approval });
`,
    requestProof: `void submitProposalDecision(runtime, connection, challenge, { outcome: 'approved_once', proof: requestProof, ...approval });`,
  },
);

const codesOf = (found: readonly { readonly code: number }[]): number[] =>
  found.map(({ code }) => code);

describe('proposal approval proof', () => {
  it('lets a command reject or request changes without proof and approve only with the proof the consent helper returned', () => {
    expect(errors.withProof).toStrictEqual([]);
  });

  it('refuses to compile an approval that carries no proof', () => {
    expect(codesOf(errors.withoutProof)).toStrictEqual([diagnosticCodes.argumentNotAssignable]);
  });

  it('refuses to compile a proof built outside the consent helper', () => {
    expect(codesOf(errors.forgedProof)).toStrictEqual([diagnosticCodes.missingPrivateProperty]);
  });

  it('refuses to compile an approval that carries the proof of an accepted request', () => {
    expect(codesOf(errors.requestProof)).toStrictEqual([diagnosticCodes.typeNotAssignable]);
  });
});
