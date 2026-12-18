import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  listScopedOperations,
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  type OperationReference,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type VerifiedPrincipalContext,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import type { DoctorCauseRow, DoctorPartObservation } from '@stendar/control/doctor';
import { fixedDoctorClock } from '../../tests/fixtures/doctor-clock.js';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';

const secretText =
  'Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';
const finalLine =
  'Some parts are visible only to a human. A human runs `stendar doctor` to see them.';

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

const agentPrincipal = (scopes: readonly string[]): VerifiedPrincipalContext =>
  VerifiedPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: 'agent_01',
    principalKind: 'agent',
    credentialId: 'credential_01',
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: [...scopes],
  });

const row = (fields: Partial<DoctorCauseRow> & Pick<DoctorCauseRow, 'partKind' | 'cause'>) =>
  ({
    needsAction: false,
    step: null,
    agent: { kind: 'any' },
    ...fields,
  }) satisfies DoctorCauseRow;

const gaugeRows = [
  row({ partKind: 'gauge', cause: 'gauge_steady' }),
  row({
    partKind: 'gauge',
    cause: 'gauge_drifting',
    needsAction: true,
    step: { text: 'Run `stendar gauge reset`.', secret: true, reverses: false },
  }),
];
const ledgerRows = [
  row({
    partKind: 'ledger',
    cause: 'ledger_waiting',
    step: { text: 'Run `stendar ledger list`.', secret: false, reverses: false },
    agent: { kind: 'scope', scope: 'ledger:read' },
  }),
  row({ partKind: 'ledger', cause: 'ledger_sealed', agent: { kind: 'none' } }),
];
const latchRows = [
  row({
    partKind: 'latch',
    cause: 'latch_set_by_human',
    step: {
      text: 'Run `stendar latch release --scope <scope>` when you want work to continue.',
      secret: false,
      reverses: true,
      placeholders: { '<scope>': 'subjectId' },
    },
  }),
];
const bellRows = [
  row({
    partKind: 'bell',
    cause: 'bell_silent',
    step: { text: 'Run `stendar bell setup <client>` again.', secret: false, reverses: false },
    agent: { kind: 'none' },
  }),
];

const source = (
  rows: readonly DoctorCauseRow[],
  observations: readonly DoctorPartObservation[],
  seen: VerifiedPrincipalContext[] = [],
) => ({
  rows,
  notShown: Object.fromEntries(rows.map((row) => [row.partKind, null])),
  read: async (principal: VerifiedPrincipalContext) => {
    seen.push(principal);
    return observations;
  },
});

const exampleSources = (seen: VerifiedPrincipalContext[] = []) => [
  source(
    gaugeRows,
    [
      { cause: 'gauge_steady', state: 'steady', subjectId: 'gauge-a' },
      { cause: 'gauge_drifting', state: 'drifting', subjectId: 'gauge-b' },
    ],
    seen,
  ),
  source(ledgerRows, [{ cause: 'ledger_waiting', state: 'waiting', count: 3 }], seen),
  source(latchRows, [{ cause: 'latch_set_by_human', state: 'set', subjectId: 'global' }], seen),
  source(bellRows, [{ cause: 'bell_silent', state: 'silent', ageSeconds: 120 }], seen),
];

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
  principal: VerifiedPrincipalContext,
  sources = exampleSources(),
  activations: Parameters<
    typeof makeOperationDispatcher
  >[0]['capabilityActivations'] = exampleActivations,
) => {
  const registry = makeOperationRegistry([
    makeDoctorReadOperation({ clock: fixedDoctorClock, sources }),
  ] as readonly OperationDefinition[]);
  return Effect.runPromise(
    makeOperationDispatcher({
      capabilityActivations: activations,
      disclosureProfiles: { 'doctor.read.view': (output) => output },
      registry,
    }).dispatch({
      input: {},
      operation: referenceFor(registry),
      principal,
      trace: TraceCorrelationSchema.parse({
        kind: 'trace-correlation',
        requestId: 'request_doctor',
        revision: 'trace-correlation.v1',
        traceId: 'trace_doctor',
      }),
    }),
  );
};

const recordOf = (value: unknown): Readonly<Record<string, unknown>> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`expected a record, received ${JSON.stringify(value)}`);
  }
  return Object.fromEntries(Object.entries(value));
};

const outputOf = (result: unknown): Readonly<Record<string, unknown>> => {
  expect(result).toMatchObject({ kind: 'normalized-result' });
  return recordOf(recordOf(result).output);
};

const partsOf = (result: unknown): readonly Readonly<Record<string, unknown>>[] => {
  const { parts } = outputOf(result);
  if (!Array.isArray(parts)) throw new Error('doctor.read returned no parts');
  return parts.map(recordOf);
};

describe('doctor.read views', () => {
  it('gives a human session the human view with every part each source reports, and no final line', async () => {
    const result = await readDoctor(humanPrincipal);
    const output = outputOf(result);
    expect(output.view).toBe('human');
    expect(Object.hasOwn(output, 'finalLine')).toBe(false);
    expect(partsOf(result).map((part) => part.cause)).toEqual([
      'gauge_steady',
      'gauge_drifting',
      'ledger_waiting',
      'latch_set_by_human',
      'bell_silent',
    ]);
  });

  it('asks every part source for the parts of the calling principal', async () => {
    const agent = agentPrincipal(['ledger:read']);
    for (const principal of [humanPrincipal, agent]) {
      const seen: VerifiedPrincipalContext[] = [];
      await readDoctor(principal, exampleSources(seen));
      expect(seen.length).toBeGreaterThan(0);
      expect(seen).toEqual(seen.map(() => principal));
    }
  });

  it('gives a non-human credential the agent view whose last top-level field is the fixed final line', async () => {
    const output = outputOf(await readDoctor(agentPrincipal([])));
    expect(output.view).toBe('agent');
    expect(output.finalLine).toBe(finalLine);
    expect(Object.keys(output).at(-1)).toBe('finalLine');
  });

  it('shows an agent a part only when its row is open to any agent or names a scope the agent holds', async () => {
    const withoutScope = partsOf(await readDoctor(agentPrincipal([])));
    const withScope = partsOf(await readDoctor(agentPrincipal(['ledger:read'])));
    expect(withoutScope.map((part) => part.cause)).toEqual([
      'gauge_steady',
      'gauge_drifting',
      'latch_set_by_human',
    ]);
    expect(withScope.map((part) => part.cause)).toEqual([
      'gauge_steady',
      'gauge_drifting',
      'ledger_waiting',
      'latch_set_by_human',
    ]);
  });

  it('puts each part directly in the parts list with only scalar fields named by the part contract', async () => {
    const allowed = [
      'kind',
      'subjectId',
      'subjectLabel',
      'state',
      'cause',
      'needsAction',
      'count',
      'ageSeconds',
      'step',
    ];
    for (const principal of [humanPrincipal, agentPrincipal(['ledger:read'])]) {
      const parts = partsOf(await readDoctor(principal));
      expect(parts.length).toBeGreaterThan(0);
      for (const part of parts) {
        for (const [name, value] of Object.entries(part)) {
          expect(allowed).toContain(name);
          expect(['string', 'number', 'boolean']).toContain(typeof value);
        }
      }
    }
    expect(partsOf(await readDoctor(humanPrincipal))).toContainEqual({
      kind: 'ledger',
      state: 'waiting',
      cause: 'ledger_waiting',
      needsAction: false,
      count: 3,
      step: 'Run `stendar ledger list`.',
    });
  });

  it('ends a step that takes a secret with the fixed secret text in both views', async () => {
    for (const principal of [humanPrincipal, agentPrincipal([])]) {
      const drifting = partsOf(await readDoctor(principal)).find(
        (part) => part.cause === 'gauge_drifting',
      );
      expect(drifting).toEqual({
        kind: 'gauge',
        subjectId: 'gauge-b',
        state: 'drifting',
        cause: 'gauge_drifting',
        needsAction: true,
        step: `Run \`stendar gauge reset\`. ${secretText}`,
      });
    }
  });

  it('shows an agent a part whose step reverses a deliberate state without its step', async () => {
    const agentLatch = partsOf(await readDoctor(agentPrincipal([]))).find(
      (part) => part.kind === 'latch',
    );
    expect(agentLatch).toEqual({
      kind: 'latch',
      subjectId: 'global',
      state: 'set',
      cause: 'latch_set_by_human',
      needsAction: false,
    });
  });

  it("fills a step's declared placeholders from the part's own values and leaves <client> literal", async () => {
    const parts = partsOf(await readDoctor(humanPrincipal));
    expect(parts.find((part) => part.kind === 'latch')?.step).toBe(
      'Run `stendar latch release --scope global` when you want work to continue.',
    );
    expect(parts.find((part) => part.kind === 'bell')?.step).toBe(
      'Run `stendar bell setup <client>` again.',
    );
  });

  it('inserts each placeholder value literally, without expanding replacement patterns or filling a token the value contains', async () => {
    const tagRows = [
      row({
        partKind: 'tag',
        cause: 'tag_unnamed',
        step: {
          text: 'Run `stendar tag rename --scope <scope> --label <label>`, then `stendar tag setup <client>`.',
          secret: false,
          reverses: false,
          placeholders: { '<scope>': 'subjectId', '<label>': 'subjectLabel' },
        },
      }),
    ];
    const tagObservation = {
      cause: 'tag_unnamed',
      state: 'unnamed',
      subjectId: "a$&b$`c$'d$$e<label>",
      subjectLabel: 'Front desk',
    };
    const [tag] = partsOf(await readDoctor(humanPrincipal, [source(tagRows, [tagObservation])]));
    expect(tag?.step).toBe(
      "Run `stendar tag rename --scope a$&b$`c$'d$$e<label> --label Front desk`, then `stendar tag setup <client>`.",
    );
  });

  it('fills the longer declared token where one declared token is a prefix of another', async () => {
    const prefixRows = [
      row({
        partKind: 'tag',
        cause: 'tag_prefixed',
        step: {
          text: 'Run `stendar tag rename {a} {a}b`.',
          secret: false,
          reverses: false,
          placeholders: { '{a}': 'subjectId', '{a}b': 'subjectLabel' },
        },
      }),
    ];
    const prefixObservation = {
      cause: 'tag_prefixed',
      state: 'prefixed',
      subjectId: 'short',
      subjectLabel: 'long',
    };
    const [tag] = partsOf(
      await readDoctor(humanPrincipal, [source(prefixRows, [prefixObservation])]),
    );
    expect(tag?.step).toBe('Run `stendar tag rename short long`.');
  });

  it('matches each declared token literally, including regular-expression syntax', async () => {
    const syntaxRows = [
      row({
        partKind: 'tag',
        cause: 'tag_syntax',
        step: {
          text: 'Run `stendar tag rename (a) [a] $a` for a.',
          secret: false,
          reverses: false,
          placeholders: { '(a)': 'subjectId', '[a]': 'subjectLabel', $a: 'count' },
        },
      }),
    ];
    const syntaxObservation = {
      cause: 'tag_syntax',
      state: 'syntax',
      subjectId: 'short',
      subjectLabel: 'long',
      count: 7,
    };
    const [tag] = partsOf(
      await readDoctor(humanPrincipal, [source(syntaxRows, [syntaxObservation])]),
    );
    expect(tag?.step).toBe('Run `stendar tag rename short long 7` for a.');
  });

  it('publishes an output schema that rejects an agent view carrying a part kind the agent column excludes or a changed final line', () => {
    const { contract } = makeDoctorReadOperation({
      clock: fixedDoctorClock,
      sources: exampleSources(),
    });
    const agentPart = {
      kind: 'gauge',
      state: 'steady',
      cause: 'gauge_steady',
      needsAction: false,
    };
    const bellPart = { kind: 'bell', state: 'silent', cause: 'bell_silent', needsAction: false };
    expect(
      contract.output.safeParse({ view: 'agent', parts: [agentPart], finalLine }).success,
    ).toBe(true);
    expect(contract.output.safeParse({ view: 'agent', parts: [bellPart], finalLine }).success).toBe(
      false,
    );
    expect(
      contract.output.safeParse({ view: 'agent', parts: [agentPart], finalLine: 'All clear.' })
        .success,
    ).toBe(false);
    expect(contract.output.safeParse({ view: 'agent', parts: [agentPart] }).success).toBe(false);
    expect(contract.output.safeParse({ view: 'human', parts: [bellPart] }).success).toBe(true);
  });

  it("publishes an output schema that accepts a cause only with its own row's part kind, and in the agent view only when that row is open to agents", () => {
    const { contract } = makeDoctorReadOperation({
      clock: fixedDoctorClock,
      sources: exampleSources(),
    });
    const part = (kind: string, cause: string) => ({
      kind,
      state: 'observed',
      cause,
      needsAction: false,
    });
    const agentView = (parts: readonly unknown[]) => ({ view: 'agent', parts, finalLine });
    expect(contract.output.safeParse(agentView([part('ledger', 'ledger_waiting')])).success).toBe(
      true,
    );
    expect(contract.output.safeParse(agentView([part('gauge', 'ledger_waiting')])).success).toBe(
      false,
    );
    expect(contract.output.safeParse(agentView([part('ledger', 'ledger_sealed')])).success).toBe(
      false,
    );
    expect(
      contract.output.safeParse({ view: 'human', parts: [part('ledger', 'ledger_sealed')] })
        .success,
    ).toBe(true);
    expect(
      contract.output.safeParse({ view: 'human', parts: [part('gauge', 'latch_set_by_human')] })
        .success,
    ).toBe(false);
  });
});

describe('doctor.read access', () => {
  it('requires no scope, so an agent holding no scope can list and call it', async () => {
    const registry = makeOperationRegistry([
      makeDoctorReadOperation({ clock: fixedDoctorClock, sources: exampleSources() }),
    ] as readonly OperationDefinition[]);
    expect(
      listScopedOperations(registry, agentPrincipal([]), exampleActivations).map((operation) => [
        operation.operationId,
        operation.availability,
      ]),
    ).toEqual([['doctor.read', 'available']]);
    expect(outputOf(await readDoctor(agentPrincipal([]))).view).toBe('agent');
  });

  it('stays listed and callable when every capability family is unavailable', async () => {
    const unavailable = exampleActivations.map((activation) => ({
      family: activation.family,
      status: 'unavailable' as const,
      restoringUnit: 'M2',
    }));
    const registry = makeOperationRegistry([
      makeDoctorReadOperation({ clock: fixedDoctorClock, sources: exampleSources() }),
    ] as readonly OperationDefinition[]);
    for (const principal of [humanPrincipal, agentPrincipal([])]) {
      expect(
        listScopedOperations(registry, principal, unavailable).map((operation) => [
          operation.operationId,
          operation.availability,
        ]),
      ).toEqual([['doctor.read', 'available']]);
      expect(
        outputOf(await readDoctor(principal, exampleSources(), unavailable)).parts,
      ).not.toEqual([]);
    }
  });
});
