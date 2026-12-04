import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

function lintFixture(parent: string, source: string) {
  return lintWorkspaceFixture({ parent, files: { 'annotated.ts': `${source}\n` } });
}

describe('integration: annotateLog in control resources owns every log annotation', () => {
  it.each([
    [
      'an error annotation written with annotateLogs',
      "import { Effect } from 'effect';\nexport const logged = Effect.logWarning('failed').pipe(Effect.annotateLogs({ error: 'K0' }));",
    ],
    [
      'a sweep annotation written with annotateLogsScoped',
      "import { Effect } from 'effect';\nexport const scoped = Effect.annotateLogsScoped({ sweep: 'any_sweep' });",
    ],
    [
      'annotateLogs imported by name',
      "import { annotateLogs } from 'effect/Effect';\nexport const annotate = annotateLogs;",
    ],
    [
      'annotateLogs taken from the Effect namespace',
      "import { Effect } from 'effect';\nconst { annotateLogs } = Effect;\nexport const annotate = annotateLogs;",
    ],
  ])('rejects %s in product source', (_name, source) => {
    const result = lintFixture('harness/connections/src', source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('log-annotation-policy(one-owner)');
    expect(result.output).toContain('annotateLog');
  });

  it('accepts product source that annotates through annotateLog', () => {
    const result = lintFixture(
      'harness/connections/src',
      "import { Effect } from 'effect';\nimport { annotateLog } from '@stendar/control/resources';\nexport const logged = Effect.logWarning('failed').pipe(annotateLog({ connectionId: 'con_1' }));",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a test that annotates a log with annotateLogs to plant a value the daemon withholds', () => {
    const result = lintFixture(
      'apps/local-runtime/tests',
      "import { Effect } from 'effect';\nexport const planted = Effect.logWarning('x').pipe(Effect.annotateLogs({ error: 'K0' }));",
    );
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: the log error tags in control resources name every error a producer declares', () => {
  it('accepts a tagged error whose tag the daemon log forwards', () => {
    const result = lintFixture(
      'control/src',
      "import { Data } from 'effect';\nexport class StorageOpenError extends Data.TaggedError('StorageOpenError')<{\n  readonly path: string;\n}> {}",
    );
    expect(result.status, result.output).toBe(0);
  });

  it.each([
    [
      'a tagged error',
      "import { Data } from 'effect';\nexport class NewlyDeclaredError extends Data.TaggedError('NewlyDeclaredError')<{\n  readonly path: string;\n}> {}",
    ],
    ['an error subclass', 'export class NewlyDeclaredError extends Error {}'],
    [
      'an error that writes its own name',
      "export class Renamed extends TypeError {\n  constructor() {\n    super('refused');\n    this.name = 'NewlyDeclaredError';\n  }\n}",
    ],
  ])('rejects %s whose name the daemon log would not forward', (_name, source) => {
    const result = lintFixture('control/src', source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('log-annotation-policy(known-error-tag)');
    expect(result.output).toContain('LOG_ERROR_TAGS');
  });
});
