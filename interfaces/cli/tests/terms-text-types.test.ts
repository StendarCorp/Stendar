import { describe, expect, it } from 'vitest';
import { diagnosticCodes } from './diagnostic-codes.js';
import { compileDiagnostics } from './type-probe.js';

const errors = compileDiagnostics(
  `
import { phraseStep } from './consent-prompt.js';
import { counted, joined, joinedWith, literal, shownRow, type TermsText } from './terminal-terms.js';
declare const agentWritten: string;
declare const brandedId: string & { readonly brand: 'id' };
declare const patterned: \`acct_\${string}\`;
`,
  {
    builtRows: `
const rows: readonly TermsText[] = [
  literal('Proposed credential'),
  shownRow(literal('Name: '), agentWritten),
  joined(literal('Scope: '), literal('global')),
];
void phraseStep({ shown: joined(...rows), phrase: 'yes' });
`,
    plainRow: `const row: TermsText = 'Effect: allow';`,
    templateRow: `const row: TermsText = \`Name: \${agentWritten}\`;`,
    dynamicLiteral: `void literal(agentWritten);`,
    templateLiteral: `void literal(\`Name: \${agentWritten}\`);`,
    brandedLiteral: `void literal(brandedId);`,
    patternedLiteral: `void literal(patterned);`,
    templateSeparator: `void joinedWith([], \`\\n\${agentWritten}\`);`,
    templateUnit: `void counted(2, \`x\${agentWritten}\`);`,
    plainStep: `void phraseStep({ shown: \`Name: \${agentWritten}\`, phrase: 'yes' });`,
  },
);

describe('consent terms text types', () => {
  it('compiles a consent step built from literal text and escaped values', () => {
    expect(errors.builtRows).toStrictEqual([]);
  });

  it.each([
    ['plainRow', diagnosticCodes.typeNotAssignable],
    ['templateRow', diagnosticCodes.typeNotAssignable],
    ['dynamicLiteral', diagnosticCodes.argumentNotAssignable],
    ['templateLiteral', diagnosticCodes.argumentNotAssignable],
    ['brandedLiteral', diagnosticCodes.argumentNotAssignable],
    ['patternedLiteral', diagnosticCodes.argumentNotAssignable],
    ['templateSeparator', diagnosticCodes.argumentNotAssignable],
    ['templateUnit', diagnosticCodes.argumentNotAssignable],
    ['plainStep', diagnosticCodes.typeNotAssignable],
  ] as const)('refuses to compile terms built from a plain string (%s)', (probe, code) => {
    expect(errors[probe].map((diagnostic) => diagnostic.code)).toStrictEqual([code]);
  });
});
