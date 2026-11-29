import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION } from '@stendar/control/contracts/assembly';
import {
  DISCLOSURE_DIAGNOSTIC_REVISION,
  DisclosureDiagnosticSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { daemonLogs } from './daemon-logs.js';

const diagnostic = DisclosureDiagnosticSchema.parse({
  revision: DISCLOSURE_DIAGNOSTIC_REVISION,
  diagnosticReference: 'diagnostic_01',
  operationId: 'fixture.account.read',
  contractVersion: 1,
  disclosureProfile: 'fixture.account.read.result',
  outputDigest: 'a'.repeat(64),
  phase: 'disclosure-profile',
  fieldPaths: [],
});

const logged = async (annotation: unknown) => {
  const logs = daemonLogs();
  const warning =
    annotation === undefined
      ? Effect.logWarning('disclosure failed')
      : Effect.logWarning('disclosure failed').pipe(
          Effect.annotateLogs(DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION, annotation),
        );
  await Effect.runPromise(warning.pipe(Effect.provide(logs.layer)));
  return logs;
};

describe('the daemon log layer', () => {
  it('writes a valid disclosure diagnostic into the log line and records it exactly once', async () => {
    const logs = await logged(diagnostic);

    expect(logs.entries).toEqual([
      { level: 'warn', message: 'disclosure failed', context: { diagnostic } },
    ]);
    expect(logs.diagnostics).toEqual([diagnostic]);
  });

  it('withholds a malformed disclosure diagnostic from the log line and records nothing', async () => {
    const logs = await logged({ ...diagnostic, outputDigest: 'secret-looking text' });

    expect(logs.entries).toEqual([
      {
        level: 'warn',
        message: 'disclosure failed',
        context: { withheldAnnotations: DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION },
      },
    ]);
    expect(logs.diagnostics).toEqual([]);
  });

  it('records no disclosure diagnostic for a log line that carries none', async () => {
    const logs = await logged(undefined);

    expect(logs.entries).toEqual([{ level: 'warn', message: 'disclosure failed', context: {} }]);
    expect(logs.diagnostics).toEqual([]);
  });
});
