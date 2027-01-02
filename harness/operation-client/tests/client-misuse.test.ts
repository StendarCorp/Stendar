import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';

const project = fileURLToPath(
  new URL('./fixtures/client-misuse-compile-fail/tsconfig.json', import.meta.url),
);

const misuses = {
  'answer-made-by-literal.ts': /Property '#released' is missing/u,
  'answer-made-by-spread.ts': /Property '#released' is missing/u,
  'change-sent-as-read.ts': /Type '"mutation"' is not assignable to type '"read"'/u,
  'key-in-the-input.ts': /'idempotencyKey' does not exist/u,
  'operation-always-sent.ts': /Cannot assign to 'alwaysSent'/u,
  'operation-made-by-spread.ts':
    /missing the following properties from type 'ClientOperation.*#accept/su,
  'operation-without-checks.ts': /Expected 2-3 arguments, but got 1/u,
  'raw-answer-presented.ts': /Argument of type 'unknown' is not assignable/u,
  'read-sent-as-change.ts': /Type '"read"' is not assignable to type '"inert-create"/u,
  'reason-of-ones-own.ts': /Type '"trusted"' is not assignable/u,
  'repeated-facts-not-stated.ts': /Property 'itself' is missing/u,
  'request-field-without-a-check.ts': /Property 'expiresAt' is missing/u,
  'request-said-to-ask-nothing.ts': /Property 'credentialId' is missing/u,
  'result-kind-without-a-check.ts': /Property 'rejected' is missing/u,
  'result-said-to-name-nothing.ts': /Type 'string' is not assignable to type 'FieldChecks</u,
  'unknown-outcome-ignored.ts': /Property 'answer' does not exist/u,
  'widened-effect.ts': /Types of property 'stateEffect' are incompatible/u,
};

describe('misuse of the operation client', () => {
  it('does not compile', () => {
    const config = ts.getParsedCommandLineOfConfigFile(
      project,
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
          throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
        },
      },
    );
    if (config === undefined) throw new Error('Could not read the compile-fail fixture project');
    expect(config.errors).toEqual([]);

    const program = ts.createProgram(config.fileNames, config.options);
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .map(({ file, messageText }): readonly [string, string] => [
        basename(file?.fileName ?? ''),
        ts.flattenDiagnosticMessageText(messageText, '\n'),
      ])
      .toSorted(([left], [right]) => left.localeCompare(right));
    expect(diagnostics).toEqual(
      Object.entries(misuses).map(([file, reason]) => [file, matching.stringMatching(reason)]),
    );
  }, 35_000);
});
