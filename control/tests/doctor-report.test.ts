import { Effect, Logger } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  disclosureDiagnosticLogger,
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  type DisclosureDiagnostic,
  type OperationReference,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import type { DoctorCauseRow, DoctorPartSource } from '@stendar/control/doctor';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';

const exampleActivations = [
  { family: 'lifecycle', status: 'active', restoringUnit: null },
  { family: 'audit', status: 'active', restoringUnit: null },
  { family: 'wallets', status: 'unavailable', restoringUnit: 'M7' },
] as const;

const humanPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-10-30T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const steadyRow = {
  partKind: 'gauge',
  cause: 'gauge_steady',
  needsAction: false,
  step: null,
  agent: { kind: 'any' },
} as const satisfies DoctorCauseRow;

const placeholderRow = {
  partKind: 'latch',
  cause: 'latch_set_by_human',
  needsAction: false,
  step: {
    text: 'Run `stendar latch release --scope <scope>`.',
    secret: false,
    reverses: true,
    placeholders: { '<scope>': 'subjectId' },
  },
  agent: { kind: 'any' },
} as const satisfies DoctorCauseRow;

const healthySource: DoctorPartSource = {
  rows: [steadyRow],
  read: async () => [{ cause: 'gauge_steady', state: 'steady' }],
};

const referenceFor = (registry: ReturnType<typeof makeOperationRegistry>): OperationReference => {
  const operation = registry.snapshot.operations.find(
    (entry) => entry.operationId === 'doctor.read',
  );
  if (operation === undefined) throw new Error('doctor.read is not registered');
  return OperationReferenceSchema.parse({
    contractDigest: operation.contractDigest,
    contractVersion: operation.contractVersion,
    inputDigest: operation.inputDigest,
    kind: 'operation-reference',
    operationId: operation.operationId,
    outputDigest: operation.outputDigest,
    revision: 'operation-reference.v1',
  });
};

const readDoctor = async (sources: readonly DoctorPartSource[]) => {
  const diagnostics: DisclosureDiagnostic[] = [];
  const recorder = disclosureDiagnosticLogger((diagnostic) => {
    diagnostics.push(diagnostic);
  });
  const registry = makeOperationRegistry([
    makeDoctorReadOperation({ sources }),
  ] as readonly OperationDefinition[]);
  const result = await Effect.runPromise(
    makeOperationDispatcher({
      capabilityActivations: exampleActivations,
      disclosureProfiles: { 'doctor.read.view': (output) => output },
      registry,
    })
      .dispatch({
        input: {},
        operation: referenceFor(registry),
        principal: humanPrincipal,
        trace: TraceCorrelationSchema.parse({
          kind: 'trace-correlation',
          requestId: 'request_doctor',
          revision: 'trace-correlation.v1',
          traceId: 'trace_doctor',
        }),
      })
      .pipe(Effect.provide(Logger.layer([recorder]))),
  );
  return { result, diagnostics };
};

describe('doctor part-source port', () => {
  it('fails the whole read as a disclosure failure, with no partial view, when one part source throws', async () => {
    const { result, diagnostics } = await readDoctor([
      healthySource,
      {
        rows: [{ ...steadyRow, partKind: 'ledger', cause: 'ledger_ok' }],
        read: async () => {
          throw new TypeError('ledger owner is unavailable');
        },
      },
    ]);
    expect(result).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
    expect(JSON.stringify(result)).not.toContain('gauge_steady');
    expect(diagnostics).toMatchObject([{ phase: 'handler', errorType: 'TypeError' }]);
  });

  it('fails the read when a part source reports a cause outside its own declared rows', async () => {
    const { result } = await readDoctor([
      healthySource,
      {
        rows: [{ ...steadyRow, partKind: 'ledger', cause: 'ledger_ok' }],
        read: async () => [{ cause: 'gauge_steady', state: 'steady' }],
      },
    ]);
    expect(result).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
  });

  it('rejects the read as invalid output, without echoing the value, when a part source puts a nested value in a scalar part field', async () => {
    const { result } = await readDoctor([
      {
        rows: [steadyRow],
        read: async () => {
          const observation = { cause: 'gauge_steady', state: 'steady' };
          Object.defineProperty(observation, 'subjectLabel', {
            enumerable: true,
            value: { venue: 'nested' },
          });
          return [observation];
        },
      },
    ]);
    expect(result).toMatchObject({ kind: 'invocation-rejected', code: 'OUTPUT_INVALID' });
    expect(JSON.stringify(result)).not.toContain('nested');
  });

  it('fails the read rather than print a declared placeholder that the part has no value for', async () => {
    const { result } = await readDoctor([
      {
        rows: [placeholderRow],
        read: async () => [{ cause: 'latch_set_by_human', state: 'set' }],
      },
    ]);
    expect(result).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
  });

  it('refuses to build doctor.read from part sources that declare the same cause twice', () => {
    expect(() =>
      makeDoctorReadOperation({
        sources: [
          healthySource,
          { rows: [{ ...steadyRow, partKind: 'ledger' }], read: async () => [] },
        ],
      }),
    ).toThrow(/gauge_steady/);
  });
});

describe('a daemon doctor part that the report schema would refuse', () => {
  it.each([
    ['a state with capitals', { cause: 'gauge_steady', state: 'STEADY' }, 'reports a state'],
    [
      'a label longer than the report allows',
      { cause: 'gauge_steady', state: 'steady', subjectLabel: 'x'.repeat(129) },
      'reports a subject label longer than 128 characters or empty',
    ],
    [
      'a subject id longer than the report allows',
      { cause: 'gauge_steady', state: 'steady', subjectId: 'x'.repeat(257) },
      'reports a subject ID longer than 256 characters or empty',
    ],
    [
      'an empty subject id',
      { cause: 'gauge_steady', state: 'steady', subjectId: '' },
      'reports a subject ID longer than 256 characters or empty',
    ],
  ])(
    'fails the handler with %s, naming its cause, so a source test fails where the dispatched read would',
    async (_case, observation, message) => {
      const operation = makeDoctorReadOperation({
        sources: [{ rows: [steadyRow], read: async () => [observation] }],
      });
      await expect(operation.handler({}, humanPrincipal)).rejects.toThrow(
        `doctor cause gauge_steady ${message}`,
      );
    },
  );
});
