import { describe, expect, it } from 'vitest';
import { Effect, Logger, References } from 'effect';
import { z } from 'zod';
import { DISPATCHER_INVOCATION_REJECTION_CODES, defineOperation } from '@stendar/control/contracts';
import {
  DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION,
  makeOperationDispatcher,
  makeOperationRegistry,
  type DisclosureProfileBuilder,
} from '@stendar/control/contracts/assembly';
import {
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type OperationReference,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';

const traceFor = (requestId: string) =>
  TraceCorrelationSchema.parse({
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: `trace_${requestId}`,
    requestId,
  });

const agentPrincipal = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2026-10-09T18:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'workspace_01',
  scopes: ['fixture.read'],
});

const unscopedPrincipal = NonHumanCredentialPrincipalContextSchema.parse({
  ...agentPrincipal,
  scopes: [],
});

const READ_KIND = 'fixture.entries.read';
const PAGED_KIND = 'fixture.entries.list';
const MUTATION_KIND = 'fixture.entries.replace';
const HUMAN_KIND = 'fixture.human.read';
const FAMILY_KIND = 'fixture.books.read';
const unencodableInput: { self?: unknown } = {};
unencodableInput.self = unencodableInput;

const outputSchema = z.object({ label: z.string(), echoed: z.unknown().optional() }).strict();

const contractFor = (input: {
  readonly operationId: string;
  readonly stateEffect?: 'read' | 'mutation';
  readonly paginated?: boolean;
  readonly audience?: 'human' | 'any';
  readonly principalClass?: 'human-session' | 'verified';
  readonly capabilityFamily?: string;
}) => ({
  operationId: OperationIdSchema.parse(input.operationId),
  owner: 'control.fixture',
  contractVersion: 1,
  input: z
    .object({
      value: z.string().max(64).optional(),
      ...(input.paginated === true ? { cursor: z.string().min(1).max(256).optional() } : {}),
    })
    .strict(),
  output: outputSchema,
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  stateEffect: { kind: input.stateEffect ?? ('read' as const) },
  authorityEffect: { kind: 'neither' as const },
  access: {
    audience: input.audience ?? ('any' as const),
    principalClass: input.principalClass ?? ('verified' as const),
    requiredScopes: ['fixture.read'],
    presence: 'none' as const,
    disclosureProfile: 'fixture.entries.summary',
    sizeBounds: { inputBytes: 96, outputBytes: 1024 },
  },
  lifecycle: {
    recovery: { kind: 'not-applicable' as const },
    wait: { kind: 'not-applicable' as const },
    pagination:
      input.paginated === true
        ? {
            kind: 'opaque-cursor' as const,
            scopedToPrincipal: true as const,
            expiring: true as const,
          }
        : { kind: 'not-applicable' as const },
    freshness: { kind: 'not-applicable' as const },
    cancellationRequest: { kind: 'not-applicable' as const },
    stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
  },
  ...(input.capabilityFamily === undefined ? {} : { capabilityFamily: input.capabilityFamily }),
});

const shapingProfile: DisclosureProfileBuilder = (output) => {
  const owned = output as { readonly ownerLabel: string; readonly echoed?: unknown };
  return { label: `shaped:${owned.ownerLabel}`, echoed: owned.echoed };
};

const fixture = (
  options: {
    readonly disclosure?: DisclosureProfileBuilder;
    readonly ownerLabel?: string;
    readonly capabilityActivations?: Parameters<
      typeof makeOperationDispatcher
    >[0]['capabilityActivations'];
  } = {},
) => {
  const received: { readonly operationId: string; readonly input: unknown }[] = [];
  const diagnostics: unknown[] = [];
  const recorder = Logger.make(({ fiber }) => {
    const annotations = fiber.getRef(References.CurrentLogAnnotations);
    if (Object.hasOwn(annotations, DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION)) {
      diagnostics.push(annotations[DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION]);
    }
  });
  const runWith = <A>(effect: Effect.Effect<A>): Promise<A> =>
    Effect.runPromise(effect.pipe(Effect.provide(Logger.layer([recorder]))));
  const handlerFor =
    (operationId: string) =>
    async (input: unknown): Promise<unknown> => {
      received.push({ operationId, input });
      return { ownerLabel: options.ownerLabel ?? 'owner', echoed: input };
    };
  const definitions = [
    contractFor({ operationId: READ_KIND }),
    contractFor({ operationId: PAGED_KIND, paginated: true }),
    contractFor({ operationId: MUTATION_KIND, stateEffect: 'mutation' }),
    contractFor({ operationId: HUMAN_KIND, audience: 'human', principalClass: 'human-session' }),
    contractFor({ operationId: FAMILY_KIND, capabilityFamily: 'books' }),
  ].map((contract) => defineOperation({ contract, handler: handlerFor(contract.operationId) }));
  const registry = makeOperationRegistry(definitions);
  const dispatcher = makeOperationDispatcher({
    registry,
    disclosureProfiles: { 'fixture.entries.summary': options.disclosure ?? shapingProfile },
    ...(options.capabilityActivations === undefined
      ? {}
      : { capabilityActivations: options.capabilityActivations }),
  });
  const referenceFor = (operationId: string): OperationReference => {
    const operation = registry.snapshot.operations.find(
      (entry) => entry.operationId === operationId,
    );
    if (operation === undefined) throw new Error(`missing operation ${operationId}`);
    return OperationReferenceSchema.parse({
      revision: 'operation-reference.v1',
      kind: 'operation-reference',
      operationId: operation.operationId,
      contractVersion: operation.contractVersion,
      inputDigest: operation.inputDigest,
      outputDigest: operation.outputDigest,
      contractDigest: operation.contractDigest,
    });
  };
  const query = (request: {
    readonly queryKind: string;
    readonly arguments: unknown;
    readonly cursor?: string;
    readonly contractVersion?: number;
    readonly contractDigest?: string;
    readonly principal?: VerifiedPrincipalContext;
  }) => {
    const current = registry.snapshot.operations.find(
      (entry) => entry.operationId === request.queryKind,
    );
    return runWith(
      dispatcher.query({
        principal: request.principal ?? agentPrincipal,
        queryKind: request.queryKind,
        contractVersion: request.contractVersion ?? current?.contractVersion ?? 1,
        contractDigest: request.contractDigest ?? current?.contractDigest ?? 'a'.repeat(64),
        arguments: request.arguments,
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
        trace: traceFor('query'),
      }),
    );
  };
  const invoke = (request: {
    readonly operation: OperationReference;
    readonly input: unknown;
    readonly principal?: VerifiedPrincipalContext;
  }) =>
    Effect.runPromise(
      dispatcher.dispatch({
        principal: request.principal ?? agentPrincipal,
        operation: request.operation,
        input: request.input,
        trace: traceFor('invoke'),
      }),
    );
  return { query, invoke, referenceFor, received, diagnostics };
};

describe('operation dispatcher query facility', () => {
  it('rejects a query naming a mutation contract as OPERATION_UNKNOWN without running its handler', async () => {
    const { query, invoke, referenceFor, received } = fixture();

    await expect(query({ queryKind: MUTATION_KIND, arguments: {} })).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_UNKNOWN',
      fieldIssues: [{ path: ['queryKind'] }],
    });
    expect(received).toEqual([]);
    await expect(
      invoke({ operation: referenceFor(MUTATION_KIND), input: {} }),
    ).resolves.toMatchObject({ kind: 'normalized-result' });
  });

  it.each([
    ['an unregistered query kind', 'fixture.entries.missing'],
    ['a malformed query kind', 'Not An Operation'],
    ['a human-only contract queried by an agent', HUMAN_KIND],
  ])('rejects %s as OPERATION_UNKNOWN without a current contract', async (_name, queryKind) => {
    const { query, received } = fixture();

    const result = await query({ queryKind, arguments: {} });

    expect(result).toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_UNKNOWN',
      nextActions: [],
    });
    expect(result.kind === 'invocation-rejected' && result.currentContract).toBeUndefined();
    expect(received).toEqual([]);
  });

  it.each([
    { name: 'a stale contract version', code: 'OPERATION_VERSION_STALE', contractVersion: 2 },
    {
      name: 'a stale contract digest',
      code: 'OPERATION_DIGEST_STALE',
      contractDigest: 'f'.repeat(64),
    },
    { name: 'a missing scope', code: 'MISSING_SCOPE', principal: unscopedPrincipal },
    {
      name: 'an oversized input',
      code: 'INPUT_TOO_LARGE',
      payload: { value: 'x'.repeat(120) },
    },
    { name: 'an invalid input', code: 'INPUT_INVALID', payload: { value: 7 } },
  ])('rejects $name with the code a matching invocation returns', async (row) => {
    const { query, invoke, referenceFor, received } = fixture();
    const payload = 'payload' in row ? row.payload : {};
    const principal = 'principal' in row ? row.principal : agentPrincipal;
    const pinned = {
      ...('contractVersion' in row ? { contractVersion: row.contractVersion } : {}),
      ...('contractDigest' in row ? { contractDigest: row.contractDigest } : {}),
    };

    const queried = await query({ queryKind: READ_KIND, arguments: payload, principal, ...pinned });
    const invoked = await invoke({
      operation: OperationReferenceSchema.parse({ ...referenceFor(READ_KIND), ...pinned }),
      input: payload,
      principal,
    });

    expect(queried).toMatchObject({ kind: 'invocation-rejected', code: row.code });
    expect(invoked).toMatchObject({ kind: 'invocation-rejected', code: row.code });
    expect(received).toEqual([]);
  });

  it.each([
    {
      name: 'an invalid input',
      code: 'INPUT_INVALID',
      payload: { value: 7 },
      queryPath: ['arguments'],
      invocationPath: ['input'],
    },
    {
      name: 'an oversized input',
      code: 'INPUT_TOO_LARGE',
      payload: { value: 'x'.repeat(120) },
      queryPath: ['arguments'],
      invocationPath: ['input'],
    },
    {
      name: 'an unencodable input',
      code: 'INPUT_INVALID',
      payload: unencodableInput,
      queryPath: ['arguments'],
      invocationPath: ['input'],
    },
    {
      name: 'a missing scope',
      code: 'MISSING_SCOPE',
      principal: unscopedPrincipal,
      queryPath: ['principal', 'scopes'],
      invocationPath: ['principal', 'scopes'],
    },
    {
      name: 'an unavailable capability family',
      code: 'OPERATION_UNAVAILABLE',
      queryKind: FAMILY_KIND,
      capabilityActivations: [
        { family: 'books', restoringUnit: 'M3', status: 'unavailable' as const },
      ],
      queryPath: ['queryKind'],
      invocationPath: ['operation'],
    },
  ])('points a shared $name rejection at the caller request field', async (row) => {
    const { query, invoke, referenceFor, received } = fixture(
      'capabilityActivations' in row ? { capabilityActivations: row.capabilityActivations } : {},
    );
    const queryKind = row.queryKind ?? READ_KIND;
    const payload = 'payload' in row ? row.payload : {};
    const principal = row.principal ?? agentPrincipal;

    const queried = await query({ queryKind, arguments: payload, principal });
    const invoked = await invoke({
      operation: referenceFor(queryKind),
      input: payload,
      principal,
    });

    expect(queried).toMatchObject({
      kind: 'invocation-rejected',
      code: row.code,
      fieldIssues: [{ path: row.queryPath }],
    });
    expect(invoked).toMatchObject({
      kind: 'invocation-rejected',
      code: row.code,
      fieldIssues: [{ path: row.invocationPath }],
    });
    expect(received).toEqual([]);
  });

  it('returns the current contract reference with a stale query version or digest', async () => {
    const { query, referenceFor } = fixture();
    const current = referenceFor(READ_KIND);

    for (const stale of [{ contractVersion: 2 }, { contractDigest: '0'.repeat(64) }]) {
      await expect(query({ queryKind: READ_KIND, arguments: {}, ...stale })).resolves.toMatchObject(
        {
          currentContract: current,
          nextActions: [{ kind: 'refresh-contract', operation: current }],
        },
      );
    }
  });

  it('rejects an unavailable capability family as OPERATION_UNAVAILABLE like a matching invocation', async () => {
    const { query, invoke, referenceFor, received } = fixture({
      capabilityActivations: [{ family: 'books', restoringUnit: 'M3', status: 'unavailable' }],
    });

    await expect(query({ queryKind: FAMILY_KIND, arguments: {} })).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_UNAVAILABLE',
    });
    await expect(
      invoke({ operation: referenceFor(FAMILY_KIND), input: {} }),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNAVAILABLE' });
    expect(received).toEqual([]);
  });

  it('applies the query contract checks in order: kind, version, digest, then cursor, all before scopes', async () => {
    const { query } = fixture();
    const staleVersion = 2;
    const staleDigest = 'e'.repeat(64);

    await expect(
      query({
        queryKind: MUTATION_KIND,
        contractVersion: staleVersion,
        contractDigest: staleDigest,
        arguments: {},
        cursor: 'cursor_01',
      }),
    ).resolves.toMatchObject({ code: 'OPERATION_UNKNOWN' });
    await expect(
      query({
        queryKind: READ_KIND,
        contractVersion: staleVersion,
        contractDigest: staleDigest,
        arguments: {},
        cursor: 'cursor_01',
      }),
    ).resolves.toMatchObject({ code: 'OPERATION_VERSION_STALE' });
    await expect(
      query({
        queryKind: READ_KIND,
        contractDigest: staleDigest,
        arguments: {},
        cursor: 'cursor_01',
      }),
    ).resolves.toMatchObject({ code: 'OPERATION_DIGEST_STALE' });
    await expect(
      query({
        queryKind: READ_KIND,
        arguments: {},
        cursor: 'cursor_01',
        principal: unscopedPrincipal,
      }),
    ).resolves.toMatchObject({ code: 'INPUT_INVALID', fieldIssues: [{ path: ['cursor'] }] });
  });

  it('delivers the request cursor to an opaque-cursor handler as input.cursor beside the arguments', async () => {
    const { query, received } = fixture();

    const result = await query({
      queryKind: PAGED_KIND,
      arguments: { value: 'needle' },
      cursor: 'cursor_page-02',
    });

    expect(result).toMatchObject({ kind: 'normalized-result' });
    expect(received).toEqual([
      { operationId: PAGED_KIND, input: { value: 'needle', cursor: 'cursor_page-02' } },
    ]);
  });

  it('delivers an opaque-cursor query without a cursor as the arguments alone', async () => {
    const { query, received } = fixture();

    await expect(
      query({ queryKind: PAGED_KIND, arguments: { value: 'first-page' } }),
    ).resolves.toMatchObject({ kind: 'normalized-result' });
    expect(received).toEqual([{ operationId: PAGED_KIND, input: { value: 'first-page' } }]);
  });

  it('rejects a cursor for a contract without opaque-cursor pagination as INPUT_INVALID', async () => {
    const { query, received } = fixture();

    await expect(
      query({ queryKind: READ_KIND, arguments: {}, cursor: 'cursor_01' }),
    ).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'INPUT_INVALID',
      fieldIssues: [{ path: ['cursor'] }],
    });
    expect(received).toEqual([]);
  });

  it('rejects a request cursor when the arguments already carry a cursor field', async () => {
    const { query, received } = fixture();

    await expect(
      query({ queryKind: PAGED_KIND, arguments: { cursor: 'cursor_forged' }, cursor: 'cursor_01' }),
    ).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'INPUT_INVALID',
      fieldIssues: [{ path: ['arguments', 'cursor'] }],
    });
    expect(received).toEqual([]);
  });

  it.each([
    ['null', null],
    ['an array', [{ value: 'x' }]],
    ['a string', 'value'],
    ['absent', undefined],
  ])('rejects a request cursor when the arguments are %s as INPUT_INVALID', async (_name, args) => {
    const { query, received } = fixture();

    await expect(
      query({ queryKind: PAGED_KIND, arguments: args, cursor: 'cursor_01' }),
    ).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'INPUT_INVALID',
      fieldIssues: [{ path: ['arguments'] }],
    });
    expect(received).toEqual([]);
  });

  it('shapes query output through the disclosure profile exactly as invocation output', async () => {
    const { query, invoke, referenceFor } = fixture();

    const shaped = {
      kind: 'normalized-result',
      output: { label: 'shaped:owner', echoed: { value: 'v' } },
    };

    await expect(query({ queryKind: READ_KIND, arguments: { value: 'v' } })).resolves.toEqual({
      ...shaped,
      revision: 'normalized-invocation-result.v1',
      trace: traceFor('query'),
    });
    await expect(
      invoke({ operation: referenceFor(READ_KIND), input: { value: 'v' } }),
    ).resolves.toMatchObject(shaped);
  });

  it('returns DISCLOSURE_FAILED without the secret when a query output carries secret material', async () => {
    const secret = 'stendar_credential_0123456789abcdef';
    const { query } = fixture({ ownerLabel: secret });

    const result = await query({ queryKind: READ_KIND, arguments: {} });

    expect(result).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('records the query disclosure failure under the reference the query returned', async () => {
    const secret = 'stendar_credential_0123456789abcdef';
    const { query, diagnostics } = fixture({ ownerLabel: secret });

    const result = await query({ queryKind: READ_KIND, arguments: {} });

    expect(diagnostics).toMatchObject([
      {
        diagnosticReference:
          result.kind === 'disclosure-failure' ? result.diagnosticReference : 'missing',
        operationId: READ_KIND,
        phase: 'secret-scan',
        fieldPaths: [['output', 'label']],
      },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain(secret);
  });

  it('rejects a query output that the disclosure profile leaves outside the contract as OUTPUT_INVALID', async () => {
    const { query } = fixture({ disclosure: (output) => output });

    await expect(query({ queryKind: READ_KIND, arguments: {} })).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'OUTPUT_INVALID',
    });
  });
});
