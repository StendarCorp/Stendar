import { describe, expect, it } from 'vitest';
import { compileDiagnostics, diagnosticCodes } from './type-probe.js';

const adoptionErrors = compileDiagnostics(
  `import { TiedState } from './ceremony.js';
declare const directories: { readonly stateDirectory: string; readonly configDirectory: string };
declare const adopt: (tied: TiedState) => void;`,
  {
    probed: `const probed = TiedState.probe(directories);
if (probed.kind === 'tied') adopt(probed.tied);`,
    minted: `adopt(new TiedState(directories.stateDirectory));`,
    forged: `adopt({ directory: directories.stateDirectory });`,
  },
);

describe('the state directory that a setup adopts', () => {
  it('compiles only from a probe that found a record tying that directory to this install', () => {
    expect(adoptionErrors.probed).toStrictEqual([]);
    expect(adoptionErrors.minted.map(({ code }) => code)).toStrictEqual([
      diagnosticCodes.privateConstructor,
    ]);
    expect(adoptionErrors.forged.map(({ code }) => code)).toStrictEqual([
      diagnosticCodes.argumentNotAssignable,
    ]);
  });
});
