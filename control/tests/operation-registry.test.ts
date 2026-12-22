import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { assert, describe, expect, expectTypeOf, it } from 'vitest';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  OWNER_CONFIRMATION_REJECTION_CODE,
  defineOperation,
  grantsReversedBy,
  invocationOutcome,
  operationOrigin,
  outcomesAlwaysSucceeded,
  outcomesByAcceptedFlag,
  outcomesByKind,
  reversedBySelf,
  type OperationContract,
  type OperationDefinition,
  type ResultOutcomes,
} from '@stendar/control/contracts';
import { auditReadContract } from '@stendar/control/audit/operations';
import {
  agentCardApprovalsSetContract,
  emergencyResumeContract,
} from '@stendar/control/authority/financial-operations';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  OperationRegistryValidationError,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import { matching } from '../../tests/matchers.js';

type JsonSchema = Readonly<Record<string, unknown>>;

const validatesRestrictedJsonSchema = (schema: JsonSchema, value: unknown): boolean => {
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const record = value as Readonly<Record<string, unknown>>;
    const properties =
      typeof schema.properties === 'object' && schema.properties !== null
        ? (schema.properties as Readonly<Record<string, JsonSchema>>)
        : {};
    const required = Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === 'string')
      : [];
    if (required.some((key) => !(key in record))) return false;
    if (schema.additionalProperties === false) {
      if (Object.keys(record).some((key) => !(key in properties))) return false;
    }
    return Object.entries(properties).every(
      ([key, child]) => !(key in record) || validatesRestrictedJsonSchema(child, record[key]),
    );
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return false;
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) return false;
    return true;
  }
  if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false;
    if (typeof schema.minimum === 'number' && value < schema.minimum) return false;
    return true;
  }
  return false;
};

const immediateRead = () =>
  defineOperation({
    contract: {
      operationId: OperationIdSchema.parse('fixture.account.read'),
      owner: 'control.fixture',
      contractVersion: 1,
      description: 'Read a fixture account',
      input: z.object({ accountId: z.string().min(1) }).strict(),
      output: z.object({ balance: z.number().nonnegative() }).strict(),
      sharedEnvelopeRevisions: ['operation-reference.v1'],
      compatibility: { kind: 'exact' },
      execution: { kind: 'immediate' },
      resultOutcomes: outcomesAlwaysSucceeded(),
      stateEffect: { kind: 'read' },
      authorityEffect: { kind: 'neither' },
      access: {
        audience: 'any',
        principalClass: 'verified',
        requiredScopes: ['fixture.read'],
        presence: 'none',
        disclosureProfile: 'fixture.account.summary',
        sizeBounds: { inputBytes: 1024, outputBytes: 2048 },
      },
      lifecycle: {
        recovery: { kind: 'not-applicable' },
        wait: { kind: 'not-applicable' },
        pagination: { kind: 'not-applicable' },
        freshness: { kind: 'observed-at', staleAfter: 'not-applicable' },
        cancellationRequest: { kind: 'not-applicable' },
        stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
      },
    },
    handler: async (input: { readonly accountId: string }, _context: undefined) => ({
      balance: input.accountId.length,
    }),
  });

const durableCreate = () =>
  defineOperation({
    contract: {
      operationId: OperationIdSchema.parse('fixture.action.create'),
      owner: 'control.fixture',
      contractVersion: 1,
      input: z.object({ amount: z.number().positive() }).strict(),
      output: z.object({ recordId: z.string().min(1) }).strict(),
      sharedEnvelopeRevisions: ['durable-record-reference.v1', 'record-version.v1'],
      compatibility: { kind: 'exact' },
      execution: {
        kind: 'durable',
        idempotencyKey: 'required',
        callerRequestId: 'required',
      },
      resultOutcomes: outcomesAlwaysSucceeded(),
      stateEffect: { kind: 'inert-create' },
      authorityEffect: { kind: 'neither' },
      access: {
        audience: 'non-human',
        principalClass: 'agent-or-automation',
        requiredScopes: ['fixture.create'],
        presence: 'none',
        disclosureProfile: 'fixture.action.acceptance',
        sizeBounds: { inputBytes: 1024, outputBytes: 2048 },
      },
      lifecycle: {
        recovery: {
          kind: 'idempotency-binding',
          binding: 'principal-operation-key',
          mismatch: 'reject',
        },
        wait: {
          kind: 'bounded-record-observation',
          maximumDurationMs: 5000,
          disconnectEffect: 'none',
        },
        pagination: { kind: 'not-applicable' },
        freshness: { kind: 'not-applicable' },
        cancellationRequest: {
          kind: 'request-only',
          providerConfirmationRequired: true,
        },
        stableInvocationRejectionCodes: [
          'DURABLE_IDENTITY_REQUIRED',
          'IDEMPOTENCY_KEY_REUSED',
          ...DISPATCHER_INVOCATION_REJECTION_CODES,
        ],
      },
    },
    handler: async (_input, _context: undefined) => ({ recordId: 'record-1' }),
  });

const declaring = <Input, Output, Context>(
  definition: OperationDefinition<Input, Output, Context>,
  resultOutcomes: OperationContract['resultOutcomes'],
): OperationDefinition<Input, Output, Context> => ({
  ...definition,
  contract: { ...definition.contract, resultOutcomes },
});

const kindedRead = (resultOutcomes: Readonly<Record<string, 'succeeded' | 'refused'>>) => {
  const operation = immediateRead();
  return defineOperation({
    contract: {
      ...operation.contract,
      output: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('found'), balance: z.number() }).strict(),
        z.object({ kind: z.literal('blocked'), reason: z.string() }).strict(),
      ]),
      resultOutcomes: outcomesByKind(resultOutcomes),
    },
    handler: async () => ({ kind: 'found' as const, balance: 1 }),
  });
};

const mixedKindOutputs: readonly (readonly [string, z.ZodType])[] = [
  [
    'an object without a kind',
    z.union([
      z.object({ kind: z.literal('found'), balance: z.number() }).strict(),
      z.object({ balance: z.number() }).strict(),
    ]),
  ],
  [
    'a null result',
    z
      .object({ kind: z.literal('found') })
      .strict()
      .nullable(),
  ],
];

const expectRule = (
  operationId: string,
  rule: OperationRegistryValidationError['rule'],
  action: () => unknown,
): OperationRegistryValidationError => {
  expect.hasAssertions();
  let captured: unknown;
  try {
    action();
  } catch (cause) {
    captured = cause;
  }
  expect(captured).toBeInstanceOf(OperationRegistryValidationError);
  expect(captured).toEqual(
    matching.objectContaining({
      operationId,
      rule,
    }),
  );
  if (!(captured instanceof OperationRegistryValidationError)) {
    throw new Error('expected an operation registry validation error');
  }
  return captured;
};

describe('operation registry', () => {
  it('publishes immutable references and stable schema and contract digests', () => {
    const first = makeOperationRegistry([immediateRead()], {
      mintCatalogRevision: () => 'catalog-first',
    });
    const second = makeOperationRegistry([immediateRead()], {
      mintCatalogRevision: () => 'catalog-second',
    });

    expect(first.snapshot.operations).toHaveLength(1);
    expect(first.snapshot.operations[0]).toMatchObject({
      operationId: OperationIdSchema.parse('fixture.account.read'),
      contractVersion: 1,
      inputDigest: matching.stringMatching(/^[a-f0-9]{64}$/),
      outputDigest: matching.stringMatching(/^[a-f0-9]{64}$/),
      contractDigest: matching.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(second.snapshot.operations[0]).toEqual(first.snapshot.operations[0]);
    expect(first.snapshot.catalogRevision).not.toBe(second.snapshot.catalogRevision);
    expect(Object.isFrozen(first.snapshot)).toBe(true);
    expect(Object.isFrozen(first.snapshot.operations)).toBe(true);
    expect(Object.isFrozen(first.snapshot.operations[0])).toBe(true);
  });

  it('rejects malformed runtime-minted catalog revisions', () => {
    expect(() =>
      makeOperationRegistry([immediateRead()], {
        mintCatalogRevision: () => 'invalid revision',
      }),
    ).toThrow();
  });

  it('keeps descriptions outside every digest', () => {
    const original = immediateRead();
    const renamed = defineOperation({
      contract: {
        ...original.contract,
        description: 'A different non-normative description',
      },
      handler: original.handler,
    });

    const first = makeOperationRegistry([original]).snapshot.operations[0];
    const second = makeOperationRegistry([renamed]).snapshot.operations[0];

    expect(second).toEqual(first);
  });

  it('canonicalizes set-like contract fields before digesting', () => {
    const original = immediateRead();
    const reordered = defineOperation({
      contract: {
        ...original.contract,
        sharedEnvelopeRevisions: ['trace-correlation.v1', 'operation-reference.v1'],
        access: {
          ...original.contract.access,
          requiredScopes: ['fixture.write', 'fixture.read'],
        },
        lifecycle: {
          ...original.contract.lifecycle,
          stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES].reverse(),
        },
      },
      handler: original.handler,
    });
    const equivalent = defineOperation({
      contract: {
        ...reordered.contract,
        sharedEnvelopeRevisions: ['operation-reference.v1', 'trace-correlation.v1'],
        access: {
          ...reordered.contract.access,
          requiredScopes: ['fixture.read', 'fixture.write'],
        },
        lifecycle: {
          ...reordered.contract.lifecycle,
          stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
        },
      },
      handler: original.handler,
    });

    expect(makeOperationRegistry([equivalent]).snapshot.operations[0]).toEqual(
      makeOperationRegistry([reordered]).snapshot.operations[0],
    );
  });

  it('rejects duplicate values in set-like contract fields', () => {
    const original = immediateRead();
    const duplicateScope = defineOperation({
      contract: {
        ...original.contract,
        access: {
          ...original.contract.access,
          requiredScopes: ['fixture.read', 'fixture.read'],
        },
      },
      handler: original.handler,
    });
    const error = expectRule('fixture.account.read', 'duplicate-required-scope', () =>
      makeOperationRegistry([duplicateScope]),
    );

    expect(error.rule).toBe('duplicate-required-scope');
  });

  it('rejects a contract that omits a dispatcher-owned stable rejection code', () => {
    const original = immediateRead();
    const missingOutputBound = defineOperation({
      contract: {
        ...original.contract,
        lifecycle: {
          ...original.contract.lifecycle,
          stableInvocationRejectionCodes:
            original.contract.lifecycle.stableInvocationRejectionCodes.filter(
              (code) => code !== 'OUTPUT_TOO_LARGE',
            ),
        },
      },
      handler: original.handler,
    });
    const error = expectRule('fixture.account.read', 'missing-dispatcher-rejection-code', () =>
      makeOperationRegistry([missingOutputBound]),
    );

    expect(error.rule).toBe('missing-dispatcher-rejection-code');
  });

  it('accepts the owner-confirmation rejection code exactly on a contract whose owner confirms it through a linked credential', () => {
    const unused = async (): Promise<never> => {
      throw new Error('handler not invoked');
    };
    expect(() =>
      makeOperationRegistry([
        defineOperation({ contract: emergencyResumeContract, handler: unused }),
        defineOperation({ contract: agentCardApprovalsSetContract, handler: unused }),
      ]),
    ).not.toThrow();
    const withoutCode = defineOperation({
      contract: {
        ...emergencyResumeContract,
        lifecycle: {
          ...emergencyResumeContract.lifecycle,
          stableInvocationRejectionCodes:
            emergencyResumeContract.lifecycle.stableInvocationRejectionCodes.filter(
              (code) => code !== OWNER_CONFIRMATION_REJECTION_CODE,
            ),
        },
      },
      handler: unused,
    });
    expectRule('authority.emergency.resume', 'owner-confirmation-code-mismatch', () =>
      makeOperationRegistry([withoutCode]),
    );
    const original = immediateRead();
    const codeWithoutConfirmation = defineOperation({
      contract: {
        ...original.contract,
        lifecycle: {
          ...original.contract.lifecycle,
          stableInvocationRejectionCodes: [
            ...original.contract.lifecycle.stableInvocationRejectionCodes,
            OWNER_CONFIRMATION_REJECTION_CODE,
          ],
        },
      },
      handler: original.handler,
    });
    expectRule('fixture.account.read', 'owner-confirmation-code-mismatch', () =>
      makeOperationRegistry([codeWithoutConfirmation]),
    );
  });

  it("accepts a read through the owner's unrestricted link only on a scoped read that the owner and an agent can call", () => {
    const original = immediateRead();
    const scoped = {
      ...original.contract,
      access: {
        ...original.contract.access,
        audience: 'any' as const,
        principalClass: 'verified' as const,
        requiredScopes: ['fixture:read'],
        linkedAgentRead: 'unrestricted' as const,
      },
    };
    expect(() =>
      makeOperationRegistry([defineOperation({ contract: scoped, handler: original.handler })]),
    ).not.toThrow();
    expectRule('fixture.account.read', 'linked-credential-read-invalid', () =>
      makeOperationRegistry([
        defineOperation({
          contract: { ...scoped, access: { ...scoped.access, requiredScopes: [] } },
          handler: original.handler,
        }),
      ]),
    );
  });

  it('retains accepted handler and contract behavior after registration', async () => {
    const definition = immediateRead();
    const registry = makeOperationRegistry([definition]);
    const accepted = registry.resolve(OperationIdSchema.parse('fixture.account.read'));

    expect(accepted).not.toBe(definition);
    expect(Object.isFrozen(accepted)).toBe(true);
    await expect(accepted?.handler({ accountId: 'abcd' }, undefined)).resolves.toEqual({
      balance: 4,
    });
  });

  it.each([
    [
      'audience',
      (original: ReturnType<typeof immediateRead>) =>
        defineOperation({
          contract: {
            ...original.contract,
            access: { ...original.contract.access, audience: 'human' },
          },
          handler: original.handler,
        }),
    ],
    [
      'authority',
      (original: ReturnType<typeof immediateRead>) =>
        defineOperation({
          contract: {
            ...original.contract,
            access: { ...original.contract.access, requiredScopes: ['fixture.admin'] },
          },
          handler: original.handler,
        }),
    ],
    [
      'execution shape',
      (original: ReturnType<typeof immediateRead>) =>
        defineOperation({
          contract: {
            ...original.contract,
            execution: {
              kind: 'durable',
              idempotencyKey: 'required',
              callerRequestId: 'required',
            },
            stateEffect: { kind: 'inert-create' },
          },
          handler: original.handler,
        }),
    ],
  ])('changes the complete digest when %s changes', (_, change) => {
    const original = immediateRead();
    const changed = change(original);
    const first = makeOperationRegistry([original]).snapshot.operations[0];
    const second = makeOperationRegistry([changed]).snapshot.operations[0];
    assert(first !== undefined && second !== undefined);

    expect(second.contractDigest).not.toBe(first.contractDigest);
  });

  it('changes input and complete digests when the input schema changes', () => {
    const original = immediateRead();
    const changed = defineOperation({
      contract: {
        ...original.contract,
        input: z.object({ accountId: z.string().min(2) }).strict(),
      },
      handler: original.handler,
    });

    const first = makeOperationRegistry([original]).snapshot.operations[0];
    const second = makeOperationRegistry([changed]).snapshot.operations[0];
    assert(first !== undefined && second !== undefined);

    expect(second.inputDigest).not.toBe(first.inputDigest);
    expect(second.outputDigest).toBe(first.outputDigest);
    expect(second.contractDigest).not.toBe(first.contractDigest);
  });

  it('changes the complete digest when lifecycle semantics change', () => {
    const original = durableCreate();
    const changed = defineOperation({
      contract: {
        ...original.contract,
        lifecycle: {
          ...original.contract.lifecycle,
          wait: {
            kind: 'bounded-record-observation',
            maximumDurationMs: 10_000,
            disconnectEffect: 'none',
          },
        },
      },
      handler: original.handler,
    });

    expect(makeOperationRegistry([changed]).snapshot.operations[0]?.contractDigest).not.toBe(
      makeOperationRegistry([original]).snapshot.operations[0]?.contractDigest,
    );
  });

  it('emits JSON Schema that accepts and rejects the fixture inputs with Zod', () => {
    const operation = immediateRead();
    const published = makeOperationRegistry([operation]).describe(
      OperationIdSchema.parse('fixture.account.read'),
    );
    expect(published).toBeDefined();
    const valid = { accountId: 'account-1' };
    const invalid = { accountId: '' };

    expect(operation.contract.input.safeParse(valid).success).toBe(true);
    expect(operation.contract.input.safeParse(invalid).success).toBe(false);
    expect(validatesRestrictedJsonSchema(published!.inputJsonSchema, valid)).toBe(true);
    expect(validatesRestrictedJsonSchema(published!.inputJsonSchema, invalid)).toBe(false);
    expect(published!.inputJsonSchema).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      required: ['accountId'],
      additionalProperties: false,
      properties: {
        accountId: { type: 'string', minLength: 1 },
      },
    });
  });

  it('resolves the typed handler without publishing it in the snapshot', async () => {
    const registry = makeOperationRegistry([immediateRead()]);
    const registered = registry.resolve(OperationIdSchema.parse('fixture.account.read'));

    await expect(registered?.handler({ accountId: 'abc' }, undefined)).resolves.toEqual({
      balance: 3,
    });
    expect(JSON.stringify(registry.snapshot)).not.toContain('handler');
    expect(JSON.stringify(registry.snapshot)).not.toContain('inputJsonSchema');
    expect(JSON.stringify(registry.snapshot)).not.toContain('artifact');
  });

  it('keeps the path of the module that defined each operation as its origin through registration', () => {
    const definition = immediateRead();
    const registry = makeOperationRegistry([definition] as readonly OperationDefinition[]);

    expect(operationOrigin(definition)).toBe(fileURLToPath(import.meta.url));
    const registered = registry.resolve(OperationIdSchema.parse('fixture.account.read'));
    expect(registered === undefined ? undefined : operationOrigin(registered)).toBe(
      fileURLToPath(import.meta.url),
    );
  });

  it('records no origin for a definition copy that substitutes an undefined handler', () => {
    const substituted = { ...immediateRead(), handler: async () => ({ balance: 0 }) };

    expect(operationOrigin(substituted)).toBeUndefined();
  });

  it('registers the durable fixture contract', () => {
    expect(makeOperationRegistry([durableCreate()]).snapshot.operations[0]).toMatchObject({
      operationId: OperationIdSchema.parse('fixture.action.create'),
      contractVersion: 1,
    });
  });

  it('rejects duplicate IDs with the offending operation and rule', () => {
    const duplicate = immediateRead();
    const duplicateError = expectRule('fixture.account.read', 'duplicate-operation-id', () =>
      makeOperationRegistry([duplicate, duplicate]),
    );
    expect(duplicateError.rule).toBe('duplicate-operation-id');
  });

  it('rejects owner conflicts with the offending operation and rule', () => {
    const duplicate = immediateRead();
    const conflictingOwner = defineOperation({
      contract: { ...duplicate.contract, owner: 'control.other' },
      handler: duplicate.handler,
    });
    const ownerError = expectRule('fixture.account.read', 'owner-conflict', () =>
      makeOperationRegistry([duplicate, conflictingOwner]),
    );
    expect(ownerError.rule).toBe('owner-conflict');
  });

  it('rejects aliases', () => {
    const operation = immediateRead();
    const error = expectRule('fixture.account.read', 'aliases-forbidden', () =>
      makeOperationRegistry([
        {
          ...operation,
          contract: {
            ...operation.contract,
            aliases: [OperationIdSchema.parse('fixture.account.get')],
          },
        },
      ]),
    );
    expect(error.rule).toBe('aliases-forbidden');
  });

  it('rejects missing handlers', () => {
    const operation = { ...immediateRead() };
    assert(Reflect.deleteProperty(operation, 'handler'));
    const error = expectRule('fixture.account.read', 'handler-required', () =>
      makeOperationRegistry([operation]),
    );
    expect(error.rule).toBe('handler-required');
  });

  it('rejects malformed contracts', () => {
    const operation = immediateRead();
    const error = expectRule('fixture.account.read', 'malformed-contract', () =>
      makeOperationRegistry([
        {
          ...operation,
          contract: { ...operation.contract, contractVersion: 0 },
        },
      ]),
    );
    expect(error.rule).toBe('malformed-contract');
  });

  it('rejects durable read operations', () => {
    const operation = immediateRead();
    const error = expectRule('fixture.account.read', 'read-must-be-immediate', () =>
      makeOperationRegistry([
        defineOperation({
          contract: {
            ...operation.contract,
            execution: {
              kind: 'durable',
              idempotencyKey: 'required',
              callerRequestId: 'required',
            },
          },
          handler: operation.handler,
        }),
      ]),
    );
    expect(error.rule).toBe('read-must-be-immediate');
  });

  it('rejects a state-changing operation that requires a read scope, so a change cannot pass as a read', () => {
    const operation = durableCreate();
    const error = expectRule('fixture.action.create', 'read-scope-requires-read-effect', () =>
      makeOperationRegistry([
        defineOperation({
          contract: {
            ...operation.contract,
            access: { ...operation.contract.access, requiredScopes: ['fixture:read'] },
          },
          handler: operation.handler,
        }),
      ]),
    );
    expect(error.rule).toBe('read-scope-requires-read-effect');
  });

  it('accepts a read operation that requires a read scope', () => {
    const operation = immediateRead();
    const registry = makeOperationRegistry([
      defineOperation({
        contract: {
          ...operation.contract,
          access: { ...operation.contract.access, requiredScopes: ['fixture:read'] },
        },
        handler: operation.handler,
      }),
    ]);
    expect(registry.resolve('fixture.account.read')?.contract.access.requiredScopes).toEqual([
      'fixture:read',
    ]);
  });

  it('rejects an output kind that the result outcomes leave unclassified', () => {
    const error = expectRule('fixture.account.read', 'result-outcomes-mismatch', () =>
      makeOperationRegistry([kindedRead({ found: 'succeeded' })]),
    );
    expect(error.message).toContain('unclassified: blocked');
  });

  it('rejects a result outcome for a kind that the output never has', () => {
    const error = expectRule('fixture.account.read', 'result-outcomes-mismatch', () =>
      makeOperationRegistry([
        kindedRead({ found: 'succeeded', blocked: 'refused', gone: 'refused' }),
      ]),
    );
    expect(error.message).toContain('not an output kind: gone');
  });

  it.each([
    ['leaves a kind out', { found: 'succeeded' }, 'unclassified: blocked'],
    [
      'names a kind the output never has',
      { found: 'succeeded', blocked: 'refused', gone: 'refused' },
      'not an output kind: gone',
    ],
  ] as const)(
    'rejects a result outcome map supplied through a variable that %s',
    (_mismatch, outcomes, detail) => {
      const error = expectRule('fixture.account.read', 'result-outcomes-mismatch', () =>
        makeOperationRegistry([kindedRead(outcomes)]),
      );
      expect(error.message).toContain(detail);
    },
  );

  it('rejects an output whose kind is not a literal, so every result can be classified', () => {
    const operation = immediateRead();
    const error = expectRule('fixture.account.read', 'result-outcomes-mismatch', () =>
      makeOperationRegistry([
        declaring(
          defineOperation({
            contract: {
              ...operation.contract,
              output: z.object({ kind: z.string() }).strict(),
              resultOutcomes: outcomesByKind({ found: 'succeeded' }),
            },
            handler: async () => ({ kind: 'found' }),
          }),
          outcomesByKind({}),
        ),
      ]),
    );
    expect(error.message).toContain('must be a literal');
  });

  it.each(mixedKindOutputs)(
    'rejects an output that mixes kinds with %s, because that result could not be classified',
    (_shape, output) => {
      const operation = immediateRead();
      const error = expectRule('fixture.account.read', 'result-outcomes-mismatch', () =>
        makeOperationRegistry([
          declaring(
            defineOperation({
              contract: { ...operation.contract, output },
              handler: async () => ({ kind: 'found' as const, balance: 1 }),
            }),
            outcomesByKind({ found: 'succeeded' }),
          ),
        ]),
      );
      expect(error.message).toContain('must have a kind');
    },
  );

  it('rejects an output whose kind is optional, because a result without it could not be classified', () => {
    const operation = immediateRead();
    const error = expectRule('fixture.account.read', 'result-outcomes-mismatch', () =>
      makeOperationRegistry([
        declaring(
          defineOperation({
            contract: {
              ...operation.contract,
              output: z.object({ kind: z.literal('found').optional() }).strict(),
            },
            handler: async () => ({ kind: 'found' as const }),
          }),
          outcomesByKind({ found: 'succeeded' }),
        ),
      ]),
    );
    expect(error.message).toContain('must be required');
  });

  it('admits an operation whose result outcomes classify exactly its output kinds', () => {
    const registry = makeOperationRegistry([
      kindedRead({ found: 'succeeded', blocked: 'refused' }),
    ]);
    expect(registry.resolve('fixture.account.read')?.contract.operationId).toBe(
      'fixture.account.read',
    );
  });

  it('rejects an output without kinds classified by result kind, so a refusal cannot read as success', () => {
    const operation = immediateRead();
    const error = expectRule('fixture.account.read', 'result-outcomes-mismatch', () =>
      makeOperationRegistry([declaring(operation, outcomesByKind({}))]),
    );
    expect(error.message).toContain('always succeeded or by its accepted flag');
  });

  it('rejects an output with kinds declared to always succeed', () => {
    const operation = kindedRead({ found: 'succeeded', blocked: 'refused' });
    const error = expectRule('fixture.account.read', 'result-outcomes-mismatch', () =>
      makeOperationRegistry([declaring(operation, outcomesAlwaysSucceeded())]),
    );
    expect(error.message).toContain('must be classified by its result kind');
  });

  it('rejects an accepted-flag classification for an output that does not require a boolean accepted field', () => {
    const operation = immediateRead();
    const error = expectRule('fixture.account.read', 'result-outcomes-mismatch', () =>
      makeOperationRegistry([
        declaring(
          defineOperation({
            contract: {
              ...operation.contract,
              output: z.object({ accepted: z.boolean().optional() }).strict(),
            },
            handler: async () => ({ accepted: true }),
          }),
          outcomesByAcceptedFlag('rejected'),
        ),
      ]),
    );
    expect(error.message).toContain('must require a boolean accepted field');
  });

  it('rejects an output with an accepted field declared to always succeed, so a refused read cannot read as success', () => {
    const operation = immediateRead();
    const error = expectRule('fixture.account.read', 'result-outcomes-mismatch', () =>
      makeOperationRegistry([
        declaring(
          defineOperation({
            contract: {
              ...operation.contract,
              output: z.object({ accepted: z.boolean(), records: z.array(z.string()) }).strict(),
            },
            handler: async () => ({ accepted: false, records: [] }),
          }),
          outcomesAlwaysSucceeded(),
        ),
      ]),
    );
    expect(error.message).toContain('must be classified by its accepted flag');
  });

  it('admits the audit read contract as declared and rejects it declared to always succeed, so a refused audit read cannot read as success', () => {
    const auditRead = defineOperation({
      contract: auditReadContract,
      handler: async () => ({ accepted: false, records: [], nextCursor: null }),
    });

    expect(
      makeOperationRegistry([auditRead]).resolve(auditReadContract.operationId)?.contract
        .operationId,
    ).toBe(auditReadContract.operationId);
    const error = expectRule(auditReadContract.operationId, 'result-outcomes-mismatch', () =>
      makeOperationRegistry([declaring(auditRead, outcomesAlwaysSucceeded())]),
    );
    expect(error.message).toContain('must be classified by its accepted flag');
  });

  it('rejects a durable operation with a bounded record wait without idempotency-binding recovery', () => {
    const operation = durableCreate();
    const error = expectRule(
      'fixture.action.create',
      'durable-bounded-wait-requires-recovery',
      () =>
        makeOperationRegistry([
          defineOperation({
            contract: {
              ...operation.contract,
              lifecycle: { ...operation.contract.lifecycle, recovery: { kind: 'not-applicable' } },
            },
            handler: operation.handler,
          }),
        ]),
    );
    expect(error.rule).toBe('durable-bounded-wait-requires-recovery');
  });

  it('rejects non-human decision audiences', () => {
    const operation = immediateRead();
    const error = expectRule(
      'fixture.decision.make',
      'human-decision-requires-human-audience',
      () =>
        makeOperationRegistry([
          defineOperation({
            contract: {
              ...operation.contract,
              operationId: OperationIdSchema.parse('fixture.decision.make'),
              stateEffect: { kind: 'human-decision' },
              access: { ...operation.contract.access, audience: 'non-human' },
            },
            handler: operation.handler,
          }),
        ]),
    );
    expect(error.rule).toBe('human-decision-requires-human-audience');
  });

  describe('authority effect rule', () => {
    const classified = (
      stateEffect: OperationContract['stateEffect'],
      authorityEffect: OperationContract['authorityEffect'],
      audience: OperationContract['access']['audience'],
    ) => {
      const operation = immediateRead();
      return defineOperation({
        contract: {
          ...operation.contract,
          operationId: OperationIdSchema.parse('fixture.authority.change'),
          stateEffect,
          authorityEffect,
          access: { ...operation.contract.access, audience },
        },
        handler: operation.handler,
      });
    };

    it.each([
      [
        'read-must-declare-neither',
        'a read that declares uses',
        classified({ kind: 'read' }, { kind: 'uses' }, 'any'),
      ],
      [
        'human-decision-must-declare-authority',
        'a human decision that declares neither',
        classified({ kind: 'human-decision' }, { kind: 'neither' }, 'human'),
      ],
      [
        'authority-change-must-grant',
        'an authority change that declares reduces',
        classified({ kind: 'authority-change' }, { kind: 'reduces' }, 'human'),
      ],
      [
        'grant-requires-human-audience',
        'a grant open to any audience',
        classified({ kind: 'mutation' }, grantsReversedBy(reversedBySelf), 'any'),
      ],
      [
        'grant-requires-human-audience',
        'a grant for a non-human audience',
        classified({ kind: 'authority-change' }, grantsReversedBy(reversedBySelf), 'non-human'),
      ],
    ] as const)('refuses with %s to register %s', (rule, _case, operation) => {
      const error = expectRule('fixture.authority.change', rule, () =>
        makeOperationRegistry([operation]),
      );
      expect(error.rule).toBe(rule);
    });

    it.each([
      ['a read that declares neither', classified({ kind: 'read' }, { kind: 'neither' }, 'any')],
      [
        'a human decision that uses authority',
        classified({ kind: 'human-decision' }, { kind: 'uses' }, 'human'),
      ],
      [
        'a human authority change that grants',
        classified({ kind: 'authority-change' }, grantsReversedBy(reversedBySelf), 'human'),
      ],
      [
        'an agent mutation that reduces authority',
        classified({ kind: 'mutation' }, { kind: 'reduces' }, 'non-human'),
      ],
    ] as const)('registers %s', (_case, operation) => {
      const published = makeOperationRegistry([operation]).describe('fixture.authority.change');
      expect(published?.artifact['authorityEffect']).toEqual(operation.contract.authorityEffect);
    });
  });

  it('rejects reversed compatibility ranges', () => {
    const operation = immediateRead();
    const error = expectRule('fixture.account.read', 'compatibility-range-invalid', () =>
      makeOperationRegistry([
        defineOperation({
          contract: {
            ...operation.contract,
            compatibility: {
              kind: 'reviewed-range',
              minimumVersion: 2,
              maximumVersion: 1,
            },
          },
          handler: operation.handler,
        }),
      ]),
    );
    expect(error.rule).toBe('compatibility-range-invalid');
  });

  it('rejects transforms without a lossless restricted JSON Schema form', () => {
    const operation = immediateRead();
    const transformed = defineOperation({
      contract: {
        ...operation.contract,
        input: z.object({ accountId: z.string().transform((value) => value.trim()) }).strict(),
      },
      handler: operation.handler,
    });

    const transformError = expectRule('fixture.account.read', 'unsupported-input-schema', () =>
      makeOperationRegistry([transformed]),
    );
    expect(transformError.rule).toBe('unsupported-input-schema');
  });

  it('rejects custom refinements without a lossless restricted JSON Schema form', () => {
    const operation = immediateRead();
    const refined = defineOperation({
      contract: {
        ...operation.contract,
        input: z.object({ accountId: z.string().refine((value) => value.length > 1) }).strict(),
      },
      handler: operation.handler,
    });
    const refinementError = expectRule('fixture.account.read', 'unsupported-input-schema', () =>
      makeOperationRegistry([refined]),
    );
    expect(refinementError.rule).toBe('unsupported-input-schema');
  });

  it('rejects coercion without a lossless restricted JSON Schema form', () => {
    const operation = immediateRead();
    const coerced = defineOperation({
      contract: {
        ...operation.contract,
        input: z.object({ accountId: z.coerce.string() }).strict(),
      },
      handler: operation.handler,
    });
    const coercionError = expectRule('fixture.account.read', 'unsupported-input-schema', () =>
      makeOperationRegistry([coerced]),
    );
    expect(coercionError.rule).toBe('unsupported-input-schema');
  });

  it('rejects overwrites without a lossless restricted JSON Schema form', () => {
    const operation = immediateRead();
    const trimmed = defineOperation({
      contract: {
        ...operation.contract,
        input: z.object({ accountId: z.string().trim() }).strict(),
      },
      handler: operation.handler,
    });
    const trimError = expectRule('fixture.account.read', 'unsupported-input-schema', () =>
      makeOperationRegistry([trimmed]),
    );
    expect(trimError.rule).toBe('unsupported-input-schema');
  });

  it('rejects defaults without a lossless restricted JSON Schema form', () => {
    const operation = immediateRead();
    const defaulted = defineOperation({
      contract: {
        ...operation.contract,
        input: z.object({ accountId: z.string().default('account-1') }).strict(),
      },
      handler: operation.handler,
    });
    const error = expectRule('fixture.account.read', 'unsupported-input-schema', () =>
      makeOperationRegistry([defaulted]),
    );

    expect(error.rule).toBe('unsupported-input-schema');
  });
});

describe('invocation outcome', () => {
  const outcomes = outcomesByKind({
    planned: 'succeeded',
    blocked: 'refused',
    rejected: 'refused',
  });

  it('accepts only a classification that names every kind of a union output, and a flag classification only for an output that has the flag', () => {
    type Output =
      | { readonly kind: 'planned' }
      | { readonly kind: 'blocked'; readonly code: string };
    expectTypeOf(outcomesByKind({ planned: 'succeeded', blocked: 'refused' })).toExtend<
      ResultOutcomes<Output>
    >();
    expectTypeOf(outcomesByKind({ planned: 'succeeded' })).not.toExtend<ResultOutcomes<Output>>();
    expectTypeOf(outcomesAlwaysSucceeded()).not.toExtend<ResultOutcomes<Output>>();
    expectTypeOf(outcomesByAcceptedFlag('rejected')).toExtend<
      ResultOutcomes<{ readonly accepted: boolean }>
    >();
    expectTypeOf(outcomesByAcceptedFlag('rejected')).not.toExtend<
      ResultOutcomes<{ readonly balance: number }>
    >();
    expectTypeOf(outcomesAlwaysSucceeded()).toExtend<
      ResultOutcomes<{ readonly balance: number }>
    >();
    expectTypeOf(outcomesAlwaysSucceeded()).not.toExtend<
      ResultOutcomes<{ readonly accepted: boolean }>
    >();
  });

  it('treats a result whose kind is classified as succeeded as a success', () => {
    expect(invocationOutcome(outcomes, { kind: 'planned', planId: 'plan-1' })).toEqual({
      kind: 'succeeded',
    });
  });

  it.each([null, 'blocked', {}, { code: 42 }])(
    'keeps a succeeded kind a success whatever its diagnostic detail holds (blocker %j)',
    (blocker) => {
      expect(invocationOutcome(outcomes, { kind: 'planned', blocker, reason: null })).toEqual({
        kind: 'succeeded',
      });
    },
  );

  it('names a refusal by the reason the operation gave', () => {
    expect(
      invocationOutcome(outcomes, { kind: 'rejected', reason: 'rail_not_allowed_in_lineage' }),
    ).toEqual({ kind: 'refused', code: 'rail_not_allowed_in_lineage' });
  });

  it('names a refusal by its blocker code when it gives no reason', () => {
    expect(
      invocationOutcome(outcomes, {
        kind: 'blocked',
        blocker: { code: 'EXECUTION_BINDING_UNKNOWN', message: 'unknown connection' },
      }),
    ).toEqual({ kind: 'refused', code: 'EXECUTION_BINDING_UNKNOWN' });
  });

  it('names a refusal by any blocker code an operation may give, up to 128 characters, and by its kind past that', () => {
    const longest = `B${'_'.repeat(127)}`;
    expect(invocationOutcome(outcomes, { kind: 'blocked', blocker: { code: longest } })).toEqual({
      kind: 'refused',
      code: longest,
    });
    expect(
      invocationOutcome(outcomes, { kind: 'blocked', blocker: { code: `${longest}X` } }),
    ).toEqual({ kind: 'refused', code: 'blocked' });
  });

  it('names a refusal by its kind when its reason is not a code, or its blocker is malformed', () => {
    expect(
      invocationOutcome(outcomes, { kind: 'rejected', reason: 'a sentence, not a code' }),
    ).toEqual({ kind: 'refused', code: 'rejected' });
    expect(invocationOutcome(outcomes, { kind: 'blocked', blocker: null })).toEqual({
      kind: 'refused',
      code: 'blocked',
    });
  });

  it('refuses a result whose kind no outcome classifies', () => {
    expect(invocationOutcome(outcomes, { kind: 'surprise' })).toEqual({
      kind: 'refused',
      code: 'surprise',
    });
    expect(invocationOutcome(outcomes, { balance: 1 })).toEqual({
      kind: 'refused',
      code: 'OUTPUT_INVALID',
    });
  });

  it('refuses a result under the declared code when its accepted flag is false, and treats it as a success when true', () => {
    const flagged = outcomesByAcceptedFlag('rejected');
    expect(invocationOutcome(flagged, { accepted: false, records: [] })).toEqual({
      kind: 'refused',
      code: 'rejected',
    });
    expect(invocationOutcome(flagged, { accepted: true, records: [] })).toEqual({
      kind: 'succeeded',
    });
    expect(invocationOutcome(flagged, { records: [] })).toEqual({
      kind: 'refused',
      code: 'OUTPUT_INVALID',
    });
  });

  it('treats every result of an operation declared to always succeed as a success', () => {
    expect(invocationOutcome(outcomesAlwaysSucceeded(), { balance: 1 })).toEqual({
      kind: 'succeeded',
    });
  });
});
