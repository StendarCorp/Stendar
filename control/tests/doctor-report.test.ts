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
  type VerifiedPrincipalContext,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import type {
  DoctorCauseRow,
  DoctorPart,
  DoctorPartObservation,
  DoctorPartSource,
} from '@stendar/control/doctor';
import { fixedDoctorClock } from '../../tests/fixtures/doctor-clock.js';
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
  notShown: { gauge: null },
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

const readDoctor = async (
  sources: readonly DoctorPartSource[],
  principal: VerifiedPrincipalContext = humanPrincipal,
) => {
  const diagnostics: DisclosureDiagnostic[] = [];
  const recorder = disclosureDiagnosticLogger((diagnostic) => {
    diagnostics.push(diagnostic);
  });
  const registry = makeOperationRegistry([
    makeDoctorReadOperation({ clock: fixedDoctorClock, sources }),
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
        principal,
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
        notShown: { ledger: null },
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
        notShown: { ledger: null },
        read: async () => [{ cause: 'gauge_steady', state: 'steady' }],
      },
    ]);
    expect(result).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
  });

  it('rejects the read as invalid output, without echoing the value, when a part source puts a nested value in a scalar part field', async () => {
    const { result } = await readDoctor([
      {
        rows: [steadyRow],
        notShown: { gauge: null },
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
        notShown: { latch: null },
        read: async () => [{ cause: 'latch_set_by_human', state: 'set' }],
      },
    ]);
    expect(result).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
  });

  it('refuses to build doctor.read from part sources that declare the same cause twice', () => {
    expect(() =>
      makeDoctorReadOperation({
        clock: fixedDoctorClock,
        sources: [
          healthySource,
          {
            rows: [{ ...steadyRow, partKind: 'ledger' }],
            notShown: { ledger: null },
            read: async () => [],
          },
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
        clock: fixedDoctorClock,
        sources: [
          { rows: [steadyRow], notShown: { gauge: null }, read: async () => [observation] },
        ],
      });
      await expect(operation.handler({}, humanPrincipal)).rejects.toThrow(
        `doctor cause gauge_steady ${message}`,
      );
    },
  );
});

const agentPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2099-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: [],
});

const reportLimits = { parts: 256, bytes: 65_536 };

const listStep = {
  text: 'Run `stendar latch list` to see every latch.',
  secret: false,
  reverses: false,
} as const;

const latchRows = [
  {
    partKind: 'latch',
    cause: 'latch_set_by_human',
    needsAction: false,
    step: null,
    agent: { kind: 'any' },
  },
  {
    partKind: 'latch',
    cause: 'latch_set_by_agent',
    needsAction: true,
    step: null,
    agent: { kind: 'any' },
  },
  {
    partKind: 'latch_owner',
    cause: 'latch_owner_known',
    needsAction: false,
    step: null,
    agent: { kind: 'none' },
  },
] as const satisfies readonly DoctorCauseRow[];

const latchSource = (observations: readonly DoctorPartObservation[]): DoctorPartSource => ({
  rows: latchRows,
  notShown: { latch: listStep, latch_owner: null },
  read: async () => observations,
});

const latches = (input: {
  readonly count: number;
  readonly cause?: string;
  readonly subjectLength?: number;
  readonly prefix?: string;
}): readonly DoctorPartObservation[] =>
  Array.from({ length: input.count }, (_unused, index) => {
    const name = `${input.prefix ?? 'latch'}-${index}`;
    return {
      cause: input.cause ?? 'latch_set_by_human',
      state: 'set',
      subjectId: name.padEnd(input.subjectLength ?? name.length, 'x'),
    };
  });

const reportOf = (result: unknown) => {
  expect(result).toMatchObject({ kind: 'normalized-result' });
  const { output } = result as { readonly output: { readonly parts: readonly DoctorPart[] } };
  return output;
};

const partsOf = (parts: readonly DoctorPart[], kind: string, cause?: string) =>
  parts.filter((part) => part.kind === kind && (cause === undefined || part.cause === cause));

const notShownOf = (parts: readonly DoctorPart[], kind: string) => {
  const found = partsOf(parts, kind, 'not_shown');
  expect(found).toHaveLength(1);
  return found[0];
};

describe('doctor report limits', () => {
  it('shows every part, with no not-shown part, when a source fills the report to exactly its part limit', async () => {
    const { result } = await readDoctor([
      latchSource(latches({ count: reportLimits.parts - 1 })),
      healthySource,
    ]);
    const { parts } = reportOf(result);
    expect(parts).toHaveLength(reportLimits.parts);
    expect(partsOf(parts, 'latch', 'not_shown')).toEqual([]);
  });

  it('keeps the report within its part limit when a source reports one part more than fits, counting the rest in one not-shown part with the source step', async () => {
    const { result } = await readDoctor([
      latchSource(latches({ count: reportLimits.parts })),
      healthySource,
    ]);
    const { parts } = reportOf(result);
    expect(parts).toHaveLength(reportLimits.parts);
    expect(partsOf(parts, 'gauge')).toHaveLength(1);
    expect(partsOf(parts, 'latch', 'latch_set_by_human')).toHaveLength(reportLimits.parts - 2);
    expect(notShownOf(parts, 'latch')).toEqual({
      kind: 'latch',
      state: 'not_shown',
      cause: 'not_shown',
      needsAction: false,
      count: 2,
      step: listStep.text,
    });
  });

  it('keeps the report within its byte limit when fewer parts than the part limit carry long subjects', async () => {
    const { result } = await readDoctor([
      latchSource(latches({ count: 240, subjectLength: 256 })),
      healthySource,
    ]);
    const report = reportOf(result);
    expect(new TextEncoder().encode(JSON.stringify(report)).length).toBeLessThanOrEqual(
      reportLimits.bytes,
    );
    expect(partsOf(report.parts, 'gauge')).toHaveLength(1);
    const notShown = notShownOf(report.parts, 'latch');
    expect(
      partsOf(report.parts, 'latch', 'latch_set_by_human').length + (notShown?.count ?? 0),
    ).toBe(240);
  });

  it('shows the parts that need action before the ones that do not, and marks the not-shown part as needing action only while a hidden part needs it', async () => {
    const quiet = latches({ count: 600 });
    const urgent = latches({ count: 3, cause: 'latch_set_by_agent', prefix: 'urgent' });
    const { result: fewUrgent } = await readDoctor([latchSource([...quiet, ...urgent])]);
    const shown = reportOf(fewUrgent).parts;
    expect(partsOf(shown, 'latch', 'latch_set_by_agent').map((part) => part.subjectId)).toEqual(
      urgent.map((observation) => observation.subjectId),
    );
    expect(notShownOf(shown, 'latch')?.needsAction).toBe(false);

    const { result: manyUrgent } = await readDoctor([
      latchSource(latches({ count: 600, cause: 'latch_set_by_agent' })),
    ]);
    expect(notShownOf(reportOf(manyUrgent).parts, 'latch')?.needsAction).toBe(true);
  });

  it('shows the kept parts in the order the source reported them, with the parts that need action where the source put them', async () => {
    const before = latches({ count: 100, prefix: 'before' });
    const urgent = latches({ count: 3, cause: 'latch_set_by_agent', prefix: 'urgent' });
    const after = latches({ count: 500, prefix: 'after' });
    const { result } = await readDoctor([latchSource([...before, ...urgent, ...after])]);
    const keptQuiet = reportLimits.parts - 1 - urgent.length - before.length;
    expect(reportOf(result).parts.map((part) => part.subjectId ?? part.cause)).toEqual([
      ...before.map((observation) => observation.subjectId),
      ...urgent.map((observation) => observation.subjectId),
      ...after.slice(0, keptQuiet).map((observation) => observation.subjectId),
      'not_shown',
    ]);
  });

  it('counts only the parts an agent may see in its not-shown part and gives it no part for a kind hidden from agents', async () => {
    const { result } = await readDoctor(
      [
        latchSource([
          ...latches({ count: 600 }),
          ...latches({ count: 600, cause: 'latch_owner_known', prefix: 'owner' }),
        ]),
      ],
      agentPrincipal,
    );
    const { parts } = reportOf(result);
    expect(partsOf(parts, 'latch_owner')).toEqual([]);
    const notShown = notShownOf(parts, 'latch');
    expect(partsOf(parts, 'latch', 'latch_set_by_human').length + (notShown?.count ?? 0)).toBe(600);
    expect(notShown?.step).toBe(listStep.text);
  });

  it('shows the largest budget that fits even when the budget one lower does not, because keeping a source whole drops its long not-shown part', async () => {
    const wholeAtBudget = 100;
    const keptWhole: DoctorPartSource = {
      rows: [
        {
          partKind: 'latch',
          cause: 'latch_set',
          needsAction: false,
          step: null,
          agent: { kind: 'any' },
        },
        {
          partKind: 'tiny',
          cause: 'tiny_set',
          needsAction: false,
          step: null,
          agent: { kind: 'any' },
        },
      ],
      notShown: {
        latch: { text: 'Run `stendar latch list`.', secret: false, reverses: false },
        tiny: {
          text: `Run \`stendar tiny list\` ${'x'.repeat(900)}.`,
          secret: false,
          reverses: false,
        },
      },
      read: async () => [
        ...Array.from({ length: wholeAtBudget - 1 }, (_unused, index) => ({
          cause: 'latch_set',
          state: 'set',
          subjectId: `a-${index}`.padEnd(229, 'a'),
        })),
        { cause: 'tiny_set', state: 'set' },
      ],
    };
    const trimmed: DoctorPartSource = {
      rows: [
        {
          partKind: 'bulk',
          cause: 'bulk_set',
          needsAction: false,
          step: null,
          agent: { kind: 'any' },
        },
      ],
      notShown: { bulk: { text: 'Run `stendar bulk list`.', secret: false, reverses: false } },
      read: async () =>
        Array.from({ length: 2 * wholeAtBudget - 2 }, (_unused, index) => ({
          cause: 'bulk_set',
          state: 'set',
          subjectId: `b-${index}`.padEnd(256, 'b'),
        })),
    };
    const { result } = await readDoctor([keptWhole, trimmed]);
    const report = reportOf(result);
    expect(partsOf(report.parts, 'latch', 'latch_set')).toHaveLength(wholeAtBudget - 1);
    expect(partsOf(report.parts, 'tiny', 'tiny_set')).toHaveLength(1);
    expect(partsOf(report.parts, 'latch', 'not_shown')).toEqual([]);
    expect(partsOf(report.parts, 'tiny', 'not_shown')).toEqual([]);
    const shownBulk = partsOf(report.parts, 'bulk', 'bulk_set');
    expect(shownBulk).toHaveLength(wholeAtBudget);
    expect(notShownOf(report.parts, 'bulk')?.count).toBe(wholeAtBudget - 2);
    const encoded = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    expect(encoded(report)).toBeLessThanOrEqual(reportLimits.bytes);
    expect(encoded(report) + encoded(shownBulk[0]) + 1).toBeGreaterThan(reportLimits.bytes);
  });

  it.each([1, 71, 72, 73])(
    'selects the largest serialized report budget with %i multibyte characters per latch',
    async (width) => {
      const quiet = latches({ count: 97, prefix: '界'.repeat(width) });
      const owner = { cause: 'latch_owner_known', state: 'set' };
      const urgent = latches({ count: 2, cause: 'latch_set_by_agent', prefix: 'urgent' });
      const ownerStep = { ...listStep, text: 'x'.repeat(900) };
      const gauges = latches({
        count: 198,
        cause: 'gauge_steady',
        prefix: 'gauge',
        subjectLength: 256,
      });
      const { result } = await readDoctor([
        {
          ...latchSource([...quiet, owner, ...urgent]),
          notShown: { latch: listStep, latch_owner: ownerStep },
        },
        { ...healthySource, read: async () => gauges },
      ]);

      const summary = { cause: 'not_shown', state: 'not_shown', needsAction: false };
      const candidates = Array.from({ length: gauges.length }, (_, index) => {
        const budget = index + 1;
        const shown = quiet.slice(0, Math.max(0, budget - urgent.length));
        const showOwner = budget > quiet.length + urgent.length;
        const parts: DoctorPart[] = [
          ...shown.map((part) => ({ ...part, kind: 'latch', needsAction: false })),
          ...(showOwner ? [{ ...owner, kind: 'latch_owner', needsAction: false }] : []),
          ...urgent.slice(0, budget).map((part) => ({ ...part, kind: 'latch', needsAction: true })),
        ];
        const hidden =
          quiet.length + urgent.length - Math.min(budget, urgent.length) - shown.length;
        if (hidden > 0)
          parts.push({
            ...summary,
            kind: 'latch',
            count: hidden,
            needsAction: budget < urgent.length,
            step: listStep.text,
          });
        if (!showOwner)
          parts.push({ ...summary, kind: 'latch_owner', count: 1, step: ownerStep.text });
        parts.push(
          ...gauges
            .slice(0, budget)
            .map((part) => ({ ...part, kind: 'gauge', needsAction: false })),
        );
        if (budget < gauges.length)
          parts.push({ ...summary, kind: 'gauge', count: gauges.length - budget });
        return { view: 'human', parts };
      });
      const expected = candidates.findLast(
        (candidate) =>
          candidate.parts.length <= reportLimits.parts &&
          new TextEncoder().encode(JSON.stringify(candidate)).length <= reportLimits.bytes,
      );
      expect(reportOf(result)).toEqual(expected);
    },
  );

  it('rejects the read as invalid output, without echoing the value, when the malformed part is one the budget would leave out', async () => {
    const malformed = { cause: 'latch_set_by_human', state: 'set', subjectId: 'malformed' };
    Object.defineProperty(malformed, 'subjectLabel', {
      enumerable: true,
      value: { venue: 'nested' },
    });
    const { result } = await readDoctor([latchSource([...latches({ count: 300 }), malformed])]);
    expect(result).toMatchObject({ kind: 'invocation-rejected', code: 'OUTPUT_INVALID' });
    expect(JSON.stringify(result)).not.toContain('nested');
  });

  it('refuses to build doctor.read from a source that leaves out the not-shown step of one of its part kinds', () => {
    expect(() =>
      makeDoctorReadOperation({
        clock: fixedDoctorClock,
        sources: [{ rows: latchRows, notShown: { latch: listStep }, read: async () => [] }],
      }),
    ).toThrow(/missing latch_owner/);
  });

  it('refuses to build doctor.read from a source that declares the not-shown cause as its own', () => {
    expect(() =>
      makeDoctorReadOperation({
        clock: fixedDoctorClock,
        sources: [
          {
            rows: [{ ...steadyRow, cause: 'not_shown' }],
            notShown: { gauge: null },
            read: async () => [],
          },
        ],
      }),
    ).toThrow(/not_shown/);
  });
});
