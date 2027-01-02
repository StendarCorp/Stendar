import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Data, Effect, Logger } from 'effect';
import { z } from 'zod';
import {
  outcomesAlwaysSucceeded,
  outcomesByKind,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE,
  LISTENER_INVOCATION_REJECTION_CODES,
  POST_HANDLER_INVOCATION_REJECTION_CODES,
  defineOperation,
  requireGrantEvidence,
  rejectionChangedNothing,
  type OperationContract,
  type OperationDefinition,
} from '@stendar/control/contracts';
import {
  disclosureDiagnosticLogger,
  OperationRegistryValidationError,
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  type DisclosureDiagnostic,
  DisclosureDiagnosticSchema,
  DurableRecordReferenceSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
  type OperationReference,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { OwnerGrantWithdrawn } from '@stendar/control/identity/owner/assembly';
import { storageTransactionError } from '@stendar/control/resources';
import { ownerDecidesEveryGrant } from './support/owner-decision.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pemPrivateKeyFixture = [
  '-----BEGIN',
  ' PRIVATE KEY-----\nabc\n-----END',
  ' PRIVATE KEY-----',
].join('');

const traceFor = (requestId: string) =>
  TraceCorrelationSchema.parse({
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: `trace_${requestId}`,
    requestId,
  });

const humanPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: {
    methodClass: 'secret-knowledge',
    strength: 'single-factor',
  },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-09-20T18:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'workspace_01',
  scopes: ['fixture.read', 'fixture.human'],
});

const agentPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2026-09-21T18:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'workspace_01',
  scopes: ['fixture.read'],
});

const withDiagnostics = async <A>(
  effect: Effect.Effect<A>,
): Promise<{ readonly result: A; readonly diagnostics: readonly DisclosureDiagnostic[] }> => {
  const diagnostics: DisclosureDiagnostic[] = [];
  const recorder = disclosureDiagnosticLogger((diagnostic) => {
    diagnostics.push(diagnostic);
  });
  const result = await Effect.runPromise(effect.pipe(Effect.provide(Logger.layer([recorder]))));
  return { result, diagnostics };
};

const referenceFor = (
  registry: ReturnType<typeof makeOperationRegistry>,
  operationId: string,
): OperationReference => {
  const operation = registry.snapshot.operations.find((entry) => entry.operationId === operationId);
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

const contractFor = (input: {
  readonly operationId: string;
  readonly audience: 'human' | 'non-human' | 'any';
  readonly principalClass: 'verified' | 'human-session' | 'agent-or-automation';
  readonly scopes: readonly string[];
  readonly output: z.ZodType;
  readonly inputBytes?: number;
  readonly outputBytes?: number;
  readonly resultOutcomes?: OperationContract['resultOutcomes'];
}) => ({
  operationId: OperationIdSchema.parse(input.operationId),
  owner: 'control.fixture',
  contractVersion: 1,
  input: z.object({ value: z.string().optional() }).strict(),
  output: input.output,
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  resultOutcomes: input.resultOutcomes ?? outcomesAlwaysSucceeded(),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: {
    audience: input.audience,
    principalClass: input.principalClass,
    requiredScopes: [...input.scopes],
    presence: 'none' as const,
    disclosureProfile: 'fixture.result.summary',
    sizeBounds: {
      inputBytes: input.inputBytes ?? 1024,
      outputBytes: input.outputBytes ?? 1024,
    },
  },
  lifecycle: {
    recovery: { kind: 'not-applicable' as const },
    wait: { kind: 'not-applicable' as const },
    pagination: { kind: 'not-applicable' as const },
    freshness: { kind: 'not-applicable' as const },
    cancellationRequest: { kind: 'not-applicable' as const },
    stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
  },
});

const passThroughDisclosure = {
  'fixture.result.summary': (output: unknown) => output,
} as const;

const admissionFixture = (admitsPrincipal?: (principal: VerifiedPrincipalContext) => boolean) => {
  let invocations = 0;
  const registry = makeOperationRegistry([
    defineOperation({
      contract: contractFor({
        operationId: 'fixture.admitted.read',
        audience: 'any',
        principalClass: 'verified',
        scopes: ['fixture.read'],
        output: z.object({ admitted: z.boolean() }).strict(),
      }),
      handler: async () => {
        invocations += 1;
        return { admitted: true };
      },
    }),
  ] as readonly OperationDefinition[]);
  const dispatcher = makeOperationDispatcher({
    registry,
    disclosureProfiles: passThroughDisclosure,
    ...(admitsPrincipal === undefined ? {} : { admitsPrincipal }),
  });
  const operation = referenceFor(registry, 'fixture.admitted.read');
  const queryAs = (principal: VerifiedPrincipalContext) =>
    Effect.runPromise(
      dispatcher.query({
        principal,
        queryKind: operation.operationId,
        contractVersion: operation.contractVersion,
        contractDigest: operation.contractDigest,
        arguments: {},
        trace: traceFor('admission-query'),
      }),
    );
  return { dispatcher, operation, queryAs, invocations: () => invocations };
};

describe('trusted-principal dispatcher seam', () => {
  it('compiles with a trivial Effect implementation and fixture principal context', () => {
    const project = resolve(packageRoot, 'tests/fixtures/tsconfig.json');
    const result = spawnSync(
      process.execPath,
      [resolve(packageRoot, '../node_modules/typescript/bin/tsc'), '-p', project],
      {
        cwd: packageRoot,
        encoding: 'utf8',
        timeout: 30_000,
      },
    );

    expect(result.status, result.stdout).toBe(0);
  }, 35_000);

  it('hides a human operation from non-human describe and invoke while allowing a human session', async () => {
    let invocations = 0;
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.human.read',
          audience: 'human',
          principalClass: 'human-session',
          scopes: ['fixture.human'],
          output: z.object({ visible: z.boolean() }).strict(),
        }),
        handler: async () => {
          invocations += 1;
          return { visible: true };
        },
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: passThroughDisclosure,
    });
    const operation = referenceFor(registry, 'fixture.human.read');

    expect(dispatcher.describe(operation.operationId, agentPrincipal)).toBeUndefined();
    expect(dispatcher.describe(operation.operationId, humanPrincipal)?.operationId).toBe(
      operation.operationId,
    );
    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation,
          input: {},
          trace: traceFor('hidden-agent'),
        }),
      ),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: humanPrincipal,
          operation,
          input: {},
          trace: traceFor('visible-human'),
        }),
      ),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { visible: true },
    });
    expect(invocations).toBe(1);
  });

  it('rejects a principal its admission check refuses as an unknown operation without running the handler', async () => {
    let invocations = 0;
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.admitted.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ admitted: z.boolean() }).strict(),
        }),
        handler: async () => {
          invocations += 1;
          return { admitted: true };
        },
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: passThroughDisclosure,
      admitsPrincipal: (principal) => principal === humanPrincipal,
    });
    const operation = referenceFor(registry, 'fixture.admitted.read');

    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation,
          input: {},
          trace: traceFor('unadmitted-agent'),
        }),
      ),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
    expect(invocations).toBe(0);
    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: humanPrincipal,
          operation,
          input: {},
          trace: traceFor('admitted-human'),
        }),
      ),
    ).resolves.toMatchObject({ kind: 'normalized-result', output: { admitted: true } });
    expect(invocations).toBe(1);
  });

  it('admits exactly the principals its injected admission check accepts', () => {
    const { dispatcher } = admissionFixture((principal) => principal === humanPrincipal);

    expect(dispatcher.admits(humanPrincipal)).toBe(true);
    expect(dispatcher.admits(agentPrincipal)).toBe(false);
  });

  it('rejects a query from a principal its admission check refuses as an unknown query kind without running the handler', async () => {
    const { queryAs, invocations } = admissionFixture((principal) => principal === humanPrincipal);

    await expect(queryAs(agentPrincipal)).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_UNKNOWN',
      fieldIssues: [{ path: ['queryKind'] }],
    });
    expect(invocations()).toBe(0);
    await expect(queryAs(humanPrincipal)).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { admitted: true },
    });
    expect(invocations()).toBe(1);
  });

  it('serves a hand-built principal at every principal-taking member when built without an admission check', async () => {
    const { dispatcher, operation, queryAs } = admissionFixture();

    expect(dispatcher.admits(agentPrincipal)).toBe(true);
    expect(dispatcher.describe(operation.operationId, agentPrincipal)?.operationId).toBe(
      operation.operationId,
    );
    expect(dispatcher.invocationExecutionShape(operation, agentPrincipal)).toBe('immediate');
    await expect(queryAs(agentPrincipal)).resolves.toMatchObject({ kind: 'normalized-result' });
    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation,
          input: {},
          trace: traceFor('unchecked-dispatch'),
        }),
      ),
    ).resolves.toMatchObject({ kind: 'normalized-result' });
  });

  it('reports no execution shape to a principal its admission check refuses', () => {
    const { dispatcher, operation } = admissionFixture((principal) => principal === humanPrincipal);

    expect(dispatcher.invocationExecutionShape(operation, agentPrincipal)).toBeUndefined();
    expect(dispatcher.invocationExecutionShape(operation, humanPrincipal)).toBe('immediate');
  });

  it('describes nothing to a principal its admission check refuses', () => {
    const { dispatcher, operation } = admissionFixture((principal) => principal === humanPrincipal);

    expect(dispatcher.describe(operation.operationId, agentPrincipal)).toBeUndefined();
    expect(dispatcher.describe(operation.operationId, humanPrincipal)?.operationId).toBe(
      operation.operationId,
    );
  });

  it('rejects missing scope before invoking the owner handler', async () => {
    let invocations = 0;
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.scoped.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.admin'],
          output: z.object({ visible: z.boolean() }).strict(),
        }),
        handler: async () => {
          invocations += 1;
          return { visible: true };
        },
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: passThroughDisclosure,
    });

    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation: referenceFor(registry, 'fixture.scoped.read'),
          input: {},
          trace: traceFor('missing-scope'),
        }),
      ),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'MISSING_SCOPE' });
    expect(invocations).toBe(0);
  });

  const validationDispatcher = () => {
    let invocations = 0;
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.validation.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ value: z.string() }).strict(),
          outputBytes: 30,
        }),
        handler: async (input) => {
          invocations += 1;
          return { value: input.value ?? 'x'.repeat(40) };
        },
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: passThroughDisclosure,
    });
    const operation = referenceFor(registry, 'fixture.validation.read');
    const dispatch = (candidate: OperationReference, input: unknown, requestId: string) =>
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation: candidate,
          input,
          trace: traceFor(requestId),
        }),
      );
    return { dispatch, operation, invocations: () => invocations };
  };

  it('rejects a stale contract version with the current contract reference', async () => {
    const { dispatch, operation } = validationDispatcher();

    await expect(
      dispatch({ ...operation, contractVersion: 2 }, {}, 'stale-version'),
    ).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_VERSION_STALE',
      currentContract: operation,
    });
  });

  it('rejects a stale contract digest with the current contract reference', async () => {
    const { dispatch, operation } = validationDispatcher();

    await expect(
      dispatch(
        OperationReferenceSchema.parse({ ...operation, contractDigest: '9'.repeat(64) }),
        {},
        'stale-digest',
      ),
    ).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_DIGEST_STALE',
      currentContract: operation,
    });
  });

  it('rejects malformed and unencodable input without invoking the handler', async () => {
    const { dispatch, operation, invocations } = validationDispatcher();

    await expect(dispatch(operation, { value: 3 }, 'invalid-input')).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'INPUT_INVALID',
    });
    await expect(dispatch(operation, undefined, 'undefined-input')).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'INPUT_INVALID',
    });
    expect(invocations()).toBe(0);
  });

  it('rejects oversized JSON input with INPUT_TOO_LARGE before invoking the handler', async () => {
    let invocations = 0;
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.input-size.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ value: z.string() }).strict(),
          inputBytes: 40,
        }),
        handler: async (input) => {
          invocations += 1;
          return { value: input.value ?? '' };
        },
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: passThroughDisclosure,
    });

    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation: referenceFor(registry, 'fixture.input-size.read'),
          input: { value: 'x'.repeat(80) },
          trace: traceFor('oversized-input'),
        }),
      ),
    ).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'INPUT_TOO_LARGE',
    });
    expect(invocations).toBe(0);
  });

  it('keeps shrinking toJSON and flipping getters from delivering handler input larger than the encoded size bound', async () => {
    const inputBytes = 40;
    const received: unknown[] = [];
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.input-snapshot.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ value: z.string() }).strict(),
          inputBytes,
        }),
        handler: async (input) => {
          received.push(input);
          return { value: input.value ?? '' };
        },
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: passThroughDisclosure,
    });
    const operation = referenceFor(registry, 'fixture.input-snapshot.read');
    class ShrinkingInput {
      value = 'x'.repeat(80);
      toJSON() {
        return { value: 'ok' };
      }
    }
    let getterReads = 0;
    const flippingGetter = {
      get value() {
        getterReads += 1;
        return getterReads === 1 ? 'ok' : 'x'.repeat(80);
      },
    };

    const shrinkingResult = await Effect.runPromise(
      dispatcher.dispatch({
        principal: agentPrincipal,
        operation,
        input: new ShrinkingInput(),
        trace: traceFor('shrinking-tojson'),
      }),
    );
    const flippingResult = await Effect.runPromise(
      dispatcher.dispatch({
        principal: agentPrincipal,
        operation,
        input: flippingGetter,
        trace: traceFor('flipping-getter'),
      }),
    );

    expect(shrinkingResult).toMatchObject({ kind: 'normalized-result' });
    expect(flippingResult).toMatchObject({ kind: 'normalized-result' });
    expect(received).toHaveLength(2);
    for (const input of received) {
      expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThanOrEqual(inputBytes);
    }
  });

  it('rejects output that exceeds the contract size bound', async () => {
    const { dispatch, operation } = validationDispatcher();

    await expect(dispatch(operation, {}, 'oversized-output')).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'OUTPUT_TOO_LARGE',
    });
  });

  const postHandlerFixture = () => {
    let invocations = 0;
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.post-handler.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ value: z.string() }).strict(),
          inputBytes: 64,
          outputBytes: 30,
        }),
        handler: async (input) => {
          invocations += 1;
          return { value: input.value ?? '' };
        },
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: {
        'fixture.result.summary': (output: unknown) =>
          z.object({ value: z.literal('reshaped') }).safeParse(output).success
            ? { value: 7 }
            : output,
      },
    });
    const operation = referenceFor(registry, 'fixture.post-handler.read');
    const dispatch = (candidate: OperationReference, input: unknown, requestId: string) =>
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation: candidate,
          input,
          trace: traceFor(requestId),
        }),
      );
    return { dispatch, operation, invocations: () => invocations };
  };

  const postHandlerCases = [
    { input: { value: 'reshaped' }, code: 'OUTPUT_INVALID' },
    { input: { value: 'x'.repeat(25) }, code: 'OUTPUT_TOO_LARGE' },
  ] as const;

  it('rejects before its handler runs with a code outside POST_HANDLER_INVOCATION_REJECTION_CODES', async () => {
    const { dispatch, operation, invocations } = postHandlerFixture();
    const preHandlerCases = [
      { candidate: operation, input: { value: 5 }, code: 'INPUT_INVALID' },
      { candidate: operation, input: { value: 'x'.repeat(80) }, code: 'INPUT_TOO_LARGE' },
      {
        candidate: { ...operation, contractVersion: 2 },
        input: {},
        code: 'OPERATION_VERSION_STALE',
      },
      {
        candidate: OperationReferenceSchema.parse({ ...operation, contractDigest: '9'.repeat(64) }),
        input: {},
        code: 'OPERATION_DIGEST_STALE',
      },
      {
        candidate: OperationReferenceSchema.parse({
          ...operation,
          operationId: 'fixture.absent.read',
        }),
        input: {},
        code: 'OPERATION_UNKNOWN',
      },
    ] as const;

    for (const { candidate, input, code } of preHandlerCases) {
      const result = await dispatch(candidate, input, `pre-handler-${code}`);

      expect(result).toMatchObject({ kind: 'invocation-rejected', code });
      expect(rejectionChangedNothing(code)).toBe(true);
    }
    expect(invocations()).toBe(0);
  });

  it.each(postHandlerCases)(
    'rejects with $code from POST_HANDLER_INVOCATION_REJECTION_CODES only after its handler ran',
    async ({ input, code }) => {
      const { dispatch, operation, invocations } = postHandlerFixture();

      const result = await dispatch(operation, input, `post-handler-${code}`);

      expect(result).toMatchObject({ kind: 'invocation-rejected', code });
      expect(rejectionChangedNothing(code)).toBe(false);
      expect(invocations()).toBe(1);
    },
  );

  it('says that a rejection changed nothing only for a code it knows, never for an unknown one', () => {
    expect(
      [
        ...DISPATCHER_INVOCATION_REJECTION_CODES,
        ...LISTENER_INVOCATION_REJECTION_CODES,
        'A_CODE_OF_A_NEWER_DAEMON',
      ].filter((code) => !rejectionChangedNothing(code)),
    ).toEqual(['OUTPUT_INVALID', 'OUTPUT_TOO_LARGE', 'A_CODE_OF_A_NEWER_DAEMON']);
  });

  it('lists in POST_HANDLER_INVOCATION_REJECTION_CODES exactly the rejection codes the dispatcher answers after its handler ran', () => {
    expect([...POST_HANDLER_INVOCATION_REJECTION_CODES].sort()).toEqual(
      postHandlerCases.map(({ code }) => code).sort(),
    );
  });

  it.each(['direct', 'wrapped'])(
    'reports a committed write that throws the withdrawal from an earlier admission (%s)',
    async (form) => {
      const contract = contractFor({
        operationId: 'fixture.owner.update',
        audience: 'human',
        principalClass: 'human-session',
        scopes: ['fixture.human'],
        output: z.object({ updated: z.boolean() }).strict(),
      });
      let withdrawn: OwnerGrantWithdrawn | undefined;
      let commits = 0;
      const registry = makeOperationRegistry([
        defineOperation({
          contract: {
            ...contract,
            stateEffect: { kind: 'mutation' },
            access: { ...contract.access, ownerDecision: 'required' },
          },
          handler: async (_input, _context, grant) => {
            if (withdrawn === undefined) {
              withdrawn = new OwnerGrantWithdrawn(requireGrantEvidence(grant), 'authority-stale');
            } else {
              commits += 1;
            }
            throw form === 'direct' ? withdrawn : storageTransactionError(withdrawn);
          },
        }),
      ]);
      const dispatcher = makeOperationDispatcher({
        registry,
        disclosureProfiles: passThroughDisclosure,
        grantAuthorization: ownerDecidesEveryGrant,
        diagnosticReference: () => 'diagnostic_update',
      });
      const operation = referenceFor(registry, contract.operationId);
      const invoke = (id: string) =>
        withDiagnostics(
          dispatcher.dispatch({
            principal: humanPrincipal,
            operation,
            input: { value: 'private update' },
            trace: traceFor(id),
          }),
        );

      expect(await invoke('first')).toMatchObject({
        result: { kind: 'invocation-rejected', code: 'OPERATION_UNAVAILABLE' },
        diagnostics: [],
      });
      expect(commits).toBe(0);

      const retry = await invoke('retry');
      expect(commits).toBe(1);
      expect(retry).toMatchObject({
        result: {
          kind: 'disclosure-failure',
          code: 'DISCLOSURE_FAILED',
          diagnosticReference: 'diagnostic_update',
        },
        diagnostics: [
          {
            diagnosticReference: 'diagnostic_update',
            operationId: 'fixture.owner.update',
            phase: 'handler',
            errorType: form === 'direct' ? 'OwnerGrantWithdrawn' : 'StorageTransactionError',
          },
        ],
      });
      expect(JSON.stringify(retry)).not.toMatch(/authority-stale|private update/u);
    },
  );

  it.each(['ordinary', 'unreadable prototype'])(
    'records a handler failure and refuses the next request if the owner decision has expired (%s)',
    async (errorKind) => {
      const contract = contractFor({
        operationId: 'fixture.owner.update',
        audience: 'human',
        principalClass: 'human-session',
        scopes: ['fixture.human'],
        output: z.object({ updated: z.boolean() }).strict(),
      });
      let authorized = true;
      let commits = 0;
      const registry = makeOperationRegistry([
        defineOperation({
          contract: {
            ...contract,
            stateEffect: { kind: 'mutation' },
            access: { ...contract.access, ownerDecision: 'required' },
          },
          handler: async () => {
            commits += 1;
            authorized = false;
            const failure = new Error('private handler detail');
            if (errorKind === 'ordinary') throw failure;
            throw new Proxy(failure, {
              getPrototypeOf: () => {
                throw new Error('private handler detail');
              },
            });
          },
        }),
      ]);
      const dispatcher = makeOperationDispatcher({
        registry,
        disclosureProfiles: passThroughDisclosure,
        diagnosticReference: () => 'diagnostic_update',
        grantAuthorization: async ({ operationId, inputDigest }) =>
          authorized
            ? { kind: 'owner-decision', operationId, inputDigest }
            : { kind: 'refused', reason: 'authority-stale' },
      });
      const operation = referenceFor(registry, contract.operationId);
      const invoke = (id: string) =>
        withDiagnostics(
          dispatcher.dispatch({
            principal: humanPrincipal,
            operation,
            input: {},
            trace: traceFor(id),
          }),
        );

      const failed = await invoke('first');
      expect(commits).toBe(1);
      expect(failed).toMatchObject({
        result: {
          kind: 'disclosure-failure',
          code: 'DISCLOSURE_FAILED',
          diagnosticReference: 'diagnostic_update',
        },
        diagnostics: [
          {
            diagnosticReference: 'diagnostic_update',
            operationId: 'fixture.owner.update',
            phase: 'handler',
            errorType: 'Error',
          },
        ],
      });
      expect(JSON.stringify(failed)).not.toContain('private handler detail');

      expect(await invoke('next')).toMatchObject({
        result: { kind: 'invocation-rejected', code: 'OPERATION_UNAVAILABLE' },
        diagnostics: [],
      });
      expect(commits).toBe(1);
    },
  );

  it.each([
    ['credential prefix', 'stendar_credential_0123456789abcdef'],
    ['PEM private key', pemPrivateKeyFixture],
    ['recovery code', 'ABCD-EFGH-JKMN-PQRS-TVWX'],
    ['Crockford recovery code', '0123-4567-89AB-CDEF-GHJK'],
    ['lowercase Crockford recovery code', '0123-4567-89ab-cdef-ghjk'],
    ['compact recovery code', 'ABCDEFGHJKMNPQRSTVWX'],
  ])('returns disclosure failure without record detail for a %s', async (_name, secret) => {
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.secret.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ recordId: z.string(), value: z.unknown() }).strict(),
        }),
        handler: async () => ({ recordId: 'record_01', value: secret }),
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: passThroughDisclosure,
    });
    const result = await Effect.runPromise(
      dispatcher.dispatch({
        principal: agentPrincipal,
        operation: referenceFor(registry, 'fixture.secret.read'),
        input: {},
        trace: traceFor('secret-output'),
      }),
    );

    expect(result).toMatchObject({
      kind: 'disclosure-failure',
      code: 'DISCLOSURE_FAILED',
    });
    expect(JSON.stringify(result)).not.toContain('record_01');
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('permits a recovery-code reveal and still rejects other secrets in that object', async () => {
    const revealed = '0123-4567-89AB-CDEF-GHJK';
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.recovery.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z
            .object({
              kind: z.literal('recovery-codes-replaced'),
              codes: z.array(z.string()).max(8),
              note: z.string().optional(),
            })
            .strict(),
          resultOutcomes: outcomesByKind({ 'recovery-codes-replaced': 'succeeded' }),
        }),
        handler: async (input) => ({
          kind: 'recovery-codes-replaced' as const,
          codes: [revealed],
          ...(input.value === undefined ? {} : { note: input.value }),
        }),
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: passThroughDisclosure,
    });
    const operation = referenceFor(registry, 'fixture.recovery.read');
    const dispatch = (value?: string) =>
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation,
          input: value === undefined ? {} : { value },
          trace: traceFor('recovery-reveal'),
        }),
      );

    await expect(dispatch()).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'recovery-codes-replaced', codes: [revealed] },
    });
    const pem = pemPrivateKeyFixture;
    const prefixed = 'stendar_credential_0123456789abcdef';
    for (const secret of [pem, prefixed]) {
      const rejected = await dispatch(secret);
      expect(rejected).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
      expect(JSON.stringify(rejected)).not.toContain(secret);
      expect(JSON.stringify(rejected)).not.toContain(revealed);
    }
    const ordinary = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.ordinary.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ kind: z.literal('record'), value: z.string() }).strict(),
          resultOutcomes: outcomesByKind({ record: 'succeeded' }),
        }),
        handler: async () => ({ kind: 'record' as const, value: revealed }),
      }),
    ] as readonly OperationDefinition[]);
    const ordinaryResult = await Effect.runPromise(
      makeOperationDispatcher({
        registry: ordinary,
        disclosureProfiles: passThroughDisclosure,
      }).dispatch({
        principal: agentPrincipal,
        operation: referenceFor(ordinary, 'fixture.ordinary.read'),
        input: {},
        trace: traceFor('ordinary-recovery-code'),
      }),
    );
    expect(ordinaryResult).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
    expect(JSON.stringify(ordinaryResult)).not.toContain(revealed);
  });

  it('rejects the passphrase marker type and permits ordinary shaped output', async () => {
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.marker.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ value: z.unknown() }).strict(),
        }),
        handler: async (input) => ({
          value:
            input.value === 'safe'
              ? 'ordinary output'
              : { kind: 'passphrase-material', value: 'not-returnable' },
        }),
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: passThroughDisclosure,
    });
    const operation = referenceFor(registry, 'fixture.marker.read');

    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation,
          input: {},
          trace: traceFor('marker-output'),
        }),
      ),
    ).resolves.toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation,
          input: { value: 'safe' },
          trace: traceFor('safe-output'),
        }),
      ),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { value: 'ordinary output' },
    });
  });

  it('validates the profile-shaped DTO rather than the owner handler result', async () => {
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.profile.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ label: z.string() }).strict(),
        }),
        handler: async () => ({ internalLabel: 'private owner shape' }),
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: {
        'fixture.result.summary': (output) => ({
          label: (output as { readonly internalLabel: string }).internalLabel,
        }),
      },
    });

    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation: referenceFor(registry, 'fixture.profile.read'),
          input: {},
          trace: traceFor('profile-output'),
        }),
      ),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { label: 'private owner shape' },
    });
  });

  it('rejects dispatcher construction when a contract disclosure profile is missing', () => {
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.missing-profile.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ value: z.string() }).strict(),
        }),
        handler: async () => ({ value: 'owner output' }),
      }),
    ] as readonly OperationDefinition[]);

    expect(() => makeOperationDispatcher({ registry, disclosureProfiles: {} })).toThrow(
      'disclosure profile is not registered',
    );
  });

  it('returns disclosure failure without owner throw text when the handler fails', async () => {
    const ownerThrowText = 'owner handler exploded with stendar_credential_0123456789abcdef';
    let disclosed = 0;
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.handler-throw.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ value: z.string() }).strict(),
        }),
        handler: async () => {
          throw new Error(ownerThrowText);
        },
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: {
        'fixture.result.summary': (output) => {
          disclosed += 1;
          return output;
        },
      },
    });

    const result = await Effect.runPromise(
      dispatcher.dispatch({
        principal: agentPrincipal,
        operation: referenceFor(registry, 'fixture.handler-throw.read'),
        input: {},
        trace: traceFor('handler-throw'),
      }),
    );

    expect(result).toMatchObject({
      kind: 'disclosure-failure',
      code: 'DISCLOSURE_FAILED',
    });
    expect(JSON.stringify(result)).not.toContain(ownerThrowText);
    expect(disclosed).toBe(0);
  });

  it('records one diagnostic for a handler failure that names its reference, operation, schema, recorded time, and error class without the throw text', async () => {
    const ownerThrowText = 'owner handler exploded with stendar_credential_0123456789abcdef';
    class ProviderTimeoutError extends Error {}
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.handler-diagnostic.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ value: z.string() }).strict(),
        }),
        handler: async () => {
          throw new ProviderTimeoutError(ownerThrowText);
        },
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: { 'fixture.result.summary': (output) => output },
      now: () => Date.parse('2026-10-29T20:15:00.000Z'),
    });
    const operation = referenceFor(registry, 'fixture.handler-diagnostic.read');

    const { result, diagnostics } = await withDiagnostics(
      dispatcher.dispatch({
        principal: agentPrincipal,
        operation,
        input: {},
        trace: traceFor('handler-diagnostic'),
      }),
    );

    expect(result.kind).toBe('disclosure-failure');
    expect(diagnostics).toEqual([
      {
        revision: 'disclosure-diagnostic.v1',
        diagnosticReference: result.kind === 'disclosure-failure' ? result.diagnosticReference : '',
        operationId: 'fixture.handler-diagnostic.read',
        contractVersion: 1,
        disclosureProfile: 'fixture.result.summary',
        outputDigest: operation.outputDigest,
        phase: 'handler',
        fieldPaths: [],
        recordedAt: '2026-10-29T20:15:00.000Z',
        errorType: 'ProviderTimeoutError',
      },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain(ownerThrowText);
    expect(JSON.stringify(diagnostics)).not.toContain('owner handler exploded');
  });

  const handlerThrowFixture = (thrown: () => unknown) => {
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.handler-type.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ value: z.string() }).strict(),
        }),
        handler: async () => {
          throw thrown();
        },
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: passThroughDisclosure,
    });
    return withDiagnostics(
      dispatcher.dispatch({
        principal: agentPrincipal,
        operation: referenceFor(registry, 'fixture.handler-type.read'),
        input: {},
        trace: traceFor('handler-type'),
      }),
    );
  };

  it("records an Effect error's tag rather than its class name as the handler failure's error type", async () => {
    class ProviderFailure extends Data.TaggedError('ProviderUnreachable')<{
      readonly detail: string;
    }> {}

    const { result, diagnostics } = await handlerThrowFixture(
      () => new ProviderFailure({ detail: 'venue at 10.0.0.7 refused' }),
    );

    expect(result.kind).toBe('disclosure-failure');
    expect(diagnostics).toMatchObject([{ phase: 'handler', errorType: 'ProviderUnreachable' }]);
    expect(JSON.stringify(diagnostics)).not.toContain('10.0.0.7');
  });

  it('records String and never the thrown text when a handler throws a string', async () => {
    const thrownText = 'owner text stendar_credential_0123456789abcdef';

    const { result, diagnostics } = await handlerThrowFixture(() => thrownText);

    expect(result.kind).toBe('disclosure-failure');
    expect(diagnostics).toMatchObject([{ phase: 'handler', errorType: 'String' }]);
    expect(JSON.stringify(diagnostics)).not.toContain('owner text');
  });

  it.each([
    ['null', () => null],
    ['undefined', () => undefined],
    [
      'a null-prototype object',
      () => {
        const thrown = { _tag: 42 };
        Reflect.setPrototypeOf(thrown, null);
        return thrown;
      },
    ],
  ])(
    'records a null error type when a handler throws %s, which has no tag or class',
    async (_label, thrown) => {
      const { result, diagnostics } = await handlerThrowFixture(thrown);

      expect(result.kind).toBe('disclosure-failure');
      expect(diagnostics).toMatchObject([{ phase: 'handler', errorType: null }]);
    },
  );

  it.each([
    [
      'a constructor getter',
      () =>
        Object.defineProperty(new Error('owner text'), 'constructor', {
          get: () => {
            throw new Error('constructor getter refused');
          },
        }),
    ],
    [
      'every property read',
      () =>
        new Proxy(
          {},
          {
            get: () => {
              throw new Error('property read refused');
            },
          },
        ),
    ],
  ])(
    'returns DISCLOSURE_FAILED with a null error type when a thrown value refuses %s',
    async (_label, thrown) => {
      const { result, diagnostics } = await handlerThrowFixture(thrown);

      expect(result).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
      expect(diagnostics).toMatchObject([{ phase: 'handler', errorType: null }]);
    },
  );

  const errorNamed = (name: string): Error => {
    class Named extends Error {}
    Object.defineProperty(Named, 'name', { value: name });
    return new Named('owner text');
  };

  it.each([
    ['a credential-shaped class name', () => errorNamed('stendar_credential_0123456789abcdef')],
    [
      'an agent-credential-shaped tag',
      () => Object.assign(new Error('owner text'), { _tag: 'stendar_agent_0123456789abcdef' }),
    ],
    [
      'a private-key-shaped tag',
      () => Object.assign(new Error('owner text'), { _tag: pemPrivateKeyFixture }),
    ],
    [
      'a 129-character tag',
      () => Object.assign(new Error('owner text'), { _tag: 'A'.repeat(129) }),
    ],
    ['an empty class name', () => errorNamed('')],
  ])('records the handler failure error type as [redacted] for %s', async (_label, thrown) => {
    const { result, diagnostics } = await handlerThrowFixture(thrown);

    expect(result.kind).toBe('disclosure-failure');
    expect(diagnostics).toMatchObject([{ phase: 'handler', errorType: '[redacted]' }]);
    expect(JSON.stringify(diagnostics)).not.toContain('0123456789abcdef');
    expect(JSON.stringify(diagnostics)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(diagnostics)).not.toContain('A'.repeat(129));
  });

  it.each([
    ['a number', 42],
    ['a symbol', Symbol('owner text')],
  ])(
    'records a null error type when the thrown class name is %s rather than text',
    async (_label, name) => {
      class Unnamed extends Error {}
      Object.defineProperty(Unnamed, 'name', { value: name });

      const { result, diagnostics } = await handlerThrowFixture(() => new Unnamed('owner text'));

      expect(result).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
      expect(diagnostics).toMatchObject([{ phase: 'handler', errorType: null }]);
    },
  );

  it('keeps a 128-character tag as the handler failure error type', async () => {
    const { diagnostics } = await handlerThrowFixture(() =>
      Object.assign(new Error('owner text'), { _tag: 'A'.repeat(128) }),
    );

    expect(diagnostics).toMatchObject([{ phase: 'handler', errorType: 'A'.repeat(128) }]);
  });

  it('returns disclosure failure when a profile builder throws', async () => {
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.failed-profile.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: z.object({ value: z.string() }).strict(),
        }),
        handler: async () => ({ recordId: 'record_01', value: 'owner output' }),
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: {
        'fixture.result.summary': () => {
          throw new Error('profile failure');
        },
      },
    });
    const result = await Effect.runPromise(
      dispatcher.dispatch({
        principal: agentPrincipal,
        operation: referenceFor(registry, 'fixture.failed-profile.read'),
        input: {},
        trace: traceFor('failed-profile'),
      }),
    );

    expect(result).toMatchObject({
      kind: 'disclosure-failure',
      code: 'DISCLOSURE_FAILED',
    });
    expect(JSON.stringify(result)).not.toContain('record_01');
  });

  const diagnosticFixture = (fixture: {
    readonly operationId: string;
    readonly output: z.ZodType;
    readonly handlerOutput: unknown;
    readonly profile?: (output: unknown) => unknown;
  }) => {
    const registry = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: fixture.operationId,
          audience: 'any',
          principalClass: 'verified',
          scopes: ['fixture.read'],
          output: fixture.output,
          outputBytes: 65_536,
        }),
        handler: async () => fixture.handlerOutput,
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: { 'fixture.result.summary': fixture.profile ?? ((output) => output) },
    });
    return withDiagnostics(
      dispatcher.dispatch({
        principal: agentPrincipal,
        operation: referenceFor(registry, fixture.operationId),
        input: {},
        trace: traceFor(fixture.operationId),
      }),
    );
  };

  it('records a profile failure diagnostic in the disclosure-profile phase', async () => {
    const { result, diagnostics } = await diagnosticFixture({
      operationId: 'fixture.profile-diagnostic.read',
      output: z.object({ value: z.string() }).strict(),
      handlerOutput: { value: 'record_01' },
      profile: () => {
        throw new Error('profile failure for record_01');
      },
    });

    expect(result.kind).toBe('disclosure-failure');
    expect(diagnostics).toMatchObject([
      {
        operationId: 'fixture.profile-diagnostic.read',
        phase: 'disclosure-profile',
        fieldPaths: [],
      },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain('record_01');
  });

  it('records the structural output path of each secret without the secret in a secret-scan diagnostic', async () => {
    const secret = 'stendar_credential_0123456789abcdef';
    const { result, diagnostics } = await diagnosticFixture({
      operationId: 'fixture.scan-diagnostic.read',
      output: z
        .object({ items: z.array(z.object({ note: z.string() }).strict()), label: z.string() })
        .strict(),
      handlerOutput: { items: [{ note: 'plain' }, { note: `see ${secret}` }], label: secret },
    });

    expect(result.kind).toBe('disclosure-failure');
    expect(diagnostics).toMatchObject([
      {
        operationId: 'fixture.scan-diagnostic.read',
        phase: 'secret-scan',
        fieldPaths: [
          ['output', 'items', 1, 'note'],
          ['output', 'label'],
        ],
      },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain(secret);
  });

  it('redacts secret-shaped and over-long output keys in diagnostic field paths while still failing disclosure', async () => {
    const secret = 'stendar_credential_0123456789abcdef';
    const secretKey = 'stendar_agent_fedcba9876543210';
    const longKey = `k${'x'.repeat(200)}`;
    const { result, diagnostics } = await diagnosticFixture({
      operationId: 'fixture.hostile-key-diagnostic.read',
      output: z.record(z.string(), z.string()),
      handlerOutput: { [secretKey]: secret, [longKey]: secret, '': secret },
    });

    expect(result).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
    expect(diagnostics).toMatchObject([
      {
        phase: 'secret-scan',
        fieldPaths: [
          ['output', '[redacted]'],
          ['output', '[redacted]'],
          ['output', '[redacted]'],
        ],
      },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain('stendar_agent_');
    expect(JSON.stringify(diagnostics)).not.toContain(longKey);
  });

  it('keeps only output property names the contract declares and redacts data keys such as account identifiers and paths', async () => {
    const secret = 'stendar_credential_0123456789abcdef';
    const { diagnostics } = await diagnosticFixture({
      operationId: 'fixture.keyed-diagnostic.read',
      output: z
        .object({
          accounts: z.record(z.string(), z.object({ note: z.string() }).strict()),
          files: z.array(z.record(z.string(), z.string())),
        })
        .strict(),
      handlerOutput: {
        accounts: { acct_7731: { note: secret } },
        files: [{ '/home/alice/.stendar/state': secret }],
      },
    });

    expect(diagnostics).toMatchObject([
      {
        phase: 'secret-scan',
        fieldPaths: [
          ['output', 'accounts', '[redacted]', 'note'],
          ['output', 'files', 0, '[redacted]'],
        ],
      },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain('acct_7731');
    expect(JSON.stringify(diagnostics)).not.toContain('/home/alice');
  });

  it('bounds diagnostic field paths to the field-issue path depth and count', async () => {
    const secret = 'stendar_credential_0123456789abcdef';
    let nested: unknown = secret;
    for (let depth = 0; depth < 20; depth += 1) nested = { level: nested };
    const { diagnostics } = await diagnosticFixture({
      operationId: 'fixture.bounded-diagnostic.read',
      output: z.object({ deep: z.unknown(), many: z.array(z.string()) }).strict(),
      handlerOutput: { deep: nested, many: Array.from({ length: 40 }, () => secret) },
    });

    expect(diagnostics).toHaveLength(1);
    const diagnostic = DisclosureDiagnosticSchema.parse(diagnostics[0]);
    expect(diagnostic.fieldPaths).toHaveLength(32);
    expect(diagnostic.fieldPaths[0]).toEqual([
      'output',
      'deep',
      ...Array.from({ length: 14 }, () => '[redacted]'),
    ]);
    expect(diagnostic.fieldPaths[1]).toEqual(['output', 'many', 0]);
  });

  const observableRecord = DurableRecordReferenceSchema.parse({
    revision: 'durable-record-reference.v1',
    kind: 'durable-record-reference',
    recordType: 'fixture-action',
    recordId: 'record_01',
  });

  it('returns the advanced version through a registered record owner', async () => {
    let polls = 0;
    const registry = makeOperationRegistry([]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: {},
      waitPollIntervalMs: 1,
    });

    await expect(
      Effect.runPromise(
        dispatcher.waitForRecordVersion({
          record: observableRecord,
          lastObservedVersion: {
            revision: 'record-version.v1',
            kind: 'record-version',
            value: 1,
          },
          durationMs: 1_000,
          observe: Effect.sync(() => {
            polls += 1;
            return polls === 1 ? 1 : 2;
          }),
        }),
      ),
    ).resolves.toMatchObject({
      kind: 'record-changed',
      version: { value: 2 },
    });
  });

  it('returns the unchanged envelope when a record owner times out', async () => {
    const dispatcher = makeOperationDispatcher({
      registry: makeOperationRegistry([]),
      disclosureProfiles: {},
      waitPollIntervalMs: 1,
    });

    await expect(
      Effect.runPromise(
        dispatcher.waitForRecordVersion({
          record: observableRecord,
          lastObservedVersion: {
            revision: 'record-version.v1',
            kind: 'record-version',
            value: 2,
          },
          durationMs: 2,
          observe: Effect.succeed(2),
        }),
      ),
    ).resolves.toMatchObject({
      kind: 'record-unchanged',
      version: { value: 2 },
    });
  });

  it('fails the wait boundary when an owner reports a regressed record version', async () => {
    const dispatcher = makeOperationDispatcher({
      registry: makeOperationRegistry([]),
      disclosureProfiles: {},
    });

    await expect(
      Effect.runPromise(
        dispatcher.waitForRecordVersion({
          record: observableRecord,
          lastObservedVersion: {
            revision: 'record-version.v1',
            kind: 'record-version',
            value: 2,
          },
          durationMs: 1,
          observe: Effect.succeed(1),
        }),
      ),
    ).rejects.toThrow('regressed version');
  });

  it('hands a failed record read to the waiting caller as its own typed failure', async () => {
    class RecordReadFailed extends Error {}
    const dispatcher = makeOperationDispatcher({
      registry: makeOperationRegistry([]),
      disclosureProfiles: {},
    });

    const failure = await Effect.runPromise(
      Effect.flip(
        dispatcher.waitForRecordVersion({
          record: observableRecord,
          lastObservedVersion: {
            revision: 'record-version.v1',
            kind: 'record-version',
            value: 2,
          },
          durationMs: 1,
          observe: Effect.fail(new RecordReadFailed('the record store is locked')),
        }),
      ),
    );

    expect(failure).toBeInstanceOf(RecordReadFailed);
  });

  it('rejects a single-reveal contract that is not an immediate human session', () => {
    const credentialId = `ncr_${'a'.repeat(32)}`;
    const base = {
      operationId: OperationIdSchema.parse('fixture.issuance.reveal'),
      owner: 'control.fixture',
      contractVersion: 1,
      input: z.object({}).strict(),
      output: z
        .object({
          kind: z.literal('revealed'),
          credentialId: z.string(),
          secret: z.string(),
        })
        .strict(),
      sharedEnvelopeRevisions: ['operation-reference.v1'],
      compatibility: { kind: 'exact' as const },
      execution: { kind: 'immediate' as const },
      resultOutcomes: outcomesByKind({ revealed: 'succeeded' as const }),
      stateEffect: { kind: 'mutation' as const },
      authorityEffect: { kind: 'neither' as const },
      access: {
        audience: 'human' as const,
        principalClass: 'human-session' as const,
        requiredScopes: [] as string[],
        presence: 'none' as const,
        disclosureProfile: ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE,
        sizeBounds: { inputBytes: 1024, outputBytes: 4096 },
      },
      lifecycle: {
        recovery: { kind: 'not-applicable' as const },
        wait: { kind: 'not-applicable' as const },
        pagination: { kind: 'not-applicable' as const },
        freshness: { kind: 'not-applicable' as const },
        cancellationRequest: { kind: 'not-applicable' as const },
        stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
      },
    };
    const cases = [
      {
        ...base,
        access: { ...base.access, audience: 'any' as const },
      },
      {
        ...base,
        execution: {
          kind: 'durable' as const,
          idempotencyKey: 'required' as const,
          callerRequestId: 'required' as const,
        },
      },
      {
        ...base,
        access: { ...base.access, principalClass: 'verified' as const, audience: 'any' as const },
      },
      {
        ...base,
        lifecycle: {
          ...base.lifecycle,
          recovery: {
            kind: 'idempotency-binding' as const,
            binding: 'principal-operation-key' as const,
            mismatch: 'reject' as const,
          },
        },
      },
      {
        ...base,
        lifecycle: {
          ...base.lifecycle,
          wait: {
            kind: 'bounded-record-observation' as const,
            maximumDurationMs: 1_000,
            disconnectEffect: 'none' as const,
          },
        },
      },
    ];
    for (const contract of cases) {
      expect(() =>
        makeOperationRegistry([
          defineOperation({
            contract,
            handler: async () => ({
              kind: 'revealed' as const,
              credentialId,
              secret: `stendar_credential_${credentialId}_${'A'.repeat(43)}`,
            }),
          }),
        ] as readonly OperationDefinition[]),
      ).toThrow(OperationRegistryValidationError);
      try {
        makeOperationRegistry([
          defineOperation({
            contract,
            handler: async () => ({
              kind: 'revealed' as const,
              credentialId,
              secret: `stendar_credential_${credentialId}_${'A'.repeat(43)}`,
            }),
          }),
        ] as readonly OperationDefinition[]);
      } catch (error) {
        expect(error).toBeInstanceOf(OperationRegistryValidationError);
        expect((error as OperationRegistryValidationError).rule).toBe(
          'single-reveal-contract-invalid',
        );
      }
    }
  });

  it('permits one matching issuance secret and still rejects every other secret shape', async () => {
    const credentialId = `ncr_${'a'.repeat(32)}`;
    const otherId = `ncr_${'b'.repeat(32)}`;
    const secret = `stendar_credential_${credentialId}_${'A'.repeat(43)}`;
    const output = z
      .object({
        kind: z.literal('revealed'),
        credentialId: z.string(),
        secret: z.string(),
        note: z.string().optional(),
      })
      .strict();
    const contract = {
      ...contractFor({
        operationId: 'fixture.issuance.reveal',
        audience: 'human' as const,
        principalClass: 'human-session' as const,
        scopes: [],
        output,
        resultOutcomes: outcomesByKind({ revealed: 'succeeded' }),
      }),
      stateEffect: { kind: 'mutation' as const },
      access: {
        audience: 'human' as const,
        principalClass: 'human-session' as const,
        requiredScopes: [] as string[],
        presence: 'none' as const,
        disclosureProfile: ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE,
        sizeBounds: { inputBytes: 1024, outputBytes: 4096 },
      },
    };
    const registry = makeOperationRegistry([
      defineOperation({
        contract,
        handler: async (input) => ({
          kind: 'revealed' as const,
          credentialId,
          secret:
            input.value === 'mismatch'
              ? `stendar_credential_${otherId}_${'A'.repeat(43)}`
              : input.value === 'pem'
                ? pemPrivateKeyFixture
                : input.value === 'recovery'
                  ? `stendar_credential_${credentialId}_-0123-4567-89AB-CDEF-GHJK-${'A'.repeat(17)}`
                  : secret,
          ...(input.value === 'other-field' ? { note: secret } : {}),
        }),
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: {
        [ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE]: (value) => value,
      },
    });
    const operation = referenceFor(registry, 'fixture.issuance.reveal');
    const dispatch = (value?: string) =>
      Effect.runPromise(
        dispatcher.dispatch({
          principal: humanPrincipal,
          operation,
          input: value === undefined ? {} : { value },
          trace: traceFor('issuance-reveal'),
        }),
      );
    await expect(dispatch()).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'revealed', credentialId, secret },
    });
    for (const value of ['mismatch', 'pem', 'recovery', 'other-field']) {
      const rejected = await dispatch(value);
      expect(rejected).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
      expect(JSON.stringify(rejected)).not.toContain(secret);
      expect(JSON.stringify(rejected)).not.toContain('PRIVATE KEY');
    }
    const ordinary = makeOperationRegistry([
      defineOperation({
        contract: contractFor({
          operationId: 'fixture.ordinary.reveal',
          audience: 'human',
          principalClass: 'human-session',
          scopes: ['fixture.human'],
          output,
          resultOutcomes: outcomesByKind({ revealed: 'succeeded' }),
        }),
        handler: async () => ({ kind: 'revealed' as const, credentialId, secret }),
      }),
    ] as readonly OperationDefinition[]);
    const ordinaryResult = await Effect.runPromise(
      makeOperationDispatcher({
        registry: ordinary,
        disclosureProfiles: passThroughDisclosure,
      }).dispatch({
        principal: humanPrincipal,
        operation: referenceFor(ordinary, 'fixture.ordinary.reveal'),
        input: {},
        trace: traceFor('ordinary-reveal'),
      }),
    );
    expect(ordinaryResult).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
    expect(JSON.stringify(ordinaryResult)).not.toContain(secret);
  });

  it('permits an issuance secret whose suffix contains a compact recovery-shaped token', async () => {
    const credentialId = 'ncr_c0166d1dd3c70d2a2db7e7bbb6f1f9e4';
    const secret =
      'stendar_credential_ncr_c0166d1dd3c70d2a2db7e7bbb6f1f9e4_Kz-JKgq8XQBnekmYQqZmdcJ-2Y_rw02EG6uzLLJ-0zo';
    const output = z
      .object({
        kind: z.literal('revealed'),
        credentialId: z.string(),
        secret: z.string(),
      })
      .strict();
    const registry = makeOperationRegistry([
      defineOperation({
        contract: {
          ...contractFor({
            operationId: 'fixture.issuance.compact-boundary',
            audience: 'human',
            principalClass: 'human-session',
            scopes: [],
            output,
            resultOutcomes: outcomesByKind({ revealed: 'succeeded' }),
          }),
          stateEffect: { kind: 'mutation' as const },
          access: {
            audience: 'human' as const,
            principalClass: 'human-session' as const,
            requiredScopes: [] as string[],
            presence: 'none' as const,
            disclosureProfile: ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE,
            sizeBounds: { inputBytes: 1024, outputBytes: 4096 },
          },
        },
        handler: async () => ({ kind: 'revealed' as const, credentialId, secret }),
      }),
    ] as readonly OperationDefinition[]);
    const result = await Effect.runPromise(
      makeOperationDispatcher({
        registry,
        disclosureProfiles: {
          [ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE]: (value) => value,
        },
      }).dispatch({
        principal: humanPrincipal,
        operation: referenceFor(registry, 'fixture.issuance.compact-boundary'),
        input: {},
        trace: traceFor('issuance-compact-boundary'),
      }),
    );
    expect(result).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'revealed', credentialId, secret },
    });
  });
});
