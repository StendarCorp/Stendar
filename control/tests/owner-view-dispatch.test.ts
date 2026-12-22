import { describe, expect, it } from 'vitest';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  outcomesAlwaysSucceeded,
  type OperationDefinition,
} from '@stendar/control/contracts';
import {
  OperationRegistryValidationError,
  makeOperationDispatcher,
  makeOperationRegistry,
  type GrantAuthorization,
  type OwnerRepresentationCheck,
} from '@stendar/control/contracts/assembly';
import {
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { matching } from '../../tests/matchers.js';

const member = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-09-20T18:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'workspace_01',
  scopes: [],
});

const agent = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2026-09-21T18:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'workspace_01',
  scopes: ['fixture:read'],
});

const representing = {
  kind: 'owner-association' as const,
  associationId: `cra_${'a'.repeat(32)}`,
  ownerId: 'human_01',
  version: 1,
};

const contract = (input: {
  readonly operationId: string;
  readonly audience: 'human' | 'any';
  readonly principalClass: 'verified' | 'human-session';
  readonly scopes: readonly string[];
  readonly ownerView?: true;
  readonly ownerDecision?: true;
}) => ({
  operationId: OperationIdSchema.parse(input.operationId),
  owner: 'control.fixture',
  contractVersion: 1,
  input: z.object({}).strict(),
  output: z.object({ seen: z.string() }).strict(),
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesAlwaysSucceeded(),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: {
    audience: input.audience,
    principalClass: input.principalClass,
    requiredScopes: [...input.scopes],
    presence: 'none' as const,
    disclosureProfile: 'fixture.seen',
    sizeBounds: { inputBytes: 1024, outputBytes: 1024 },
    ...(input.ownerView === true ? { ownerView: 'workspace' as const } : {}),
    ...(input.ownerDecision === true ? { ownerDecision: 'required' as const } : {}),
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

const seenBy = (principal: unknown) => {
  const parsed = VerifiedPrincipalContextSchema.parse(principal);
  return {
    seen:
      parsed.kind === 'non-human-credential' && parsed.representing !== undefined
        ? `owner:${parsed.representing.associationId}`
        : 'self',
  };
};

const fixture = (options: {
  readonly ownerRepresentation?: OwnerRepresentationCheck;
  readonly grantAuthorization?: GrantAuthorization;
}) => {
  const grants: unknown[] = [];
  const registry = makeOperationRegistry([
    defineOperation({
      contract: contract({
        operationId: 'fixture.workspace.read',
        audience: 'any',
        principalClass: 'verified',
        scopes: ['fixture:read'],
        ownerView: true,
      }),
      handler: async (_input, principal) => seenBy(principal),
    }),
    defineOperation({
      contract: contract({
        operationId: 'fixture.plain.read',
        audience: 'any',
        principalClass: 'verified',
        scopes: ['fixture:read'],
      }),
      handler: async (_input, principal) => seenBy(principal),
    }),
    defineOperation({
      contract: contract({
        operationId: 'fixture.owner.inspect',
        audience: 'human',
        principalClass: 'human-session',
        scopes: [],
        ownerDecision: true,
      }),
      handler: async (_input, _principal, grant) => {
        grants.push(grant);
        return { seen: 'owner' };
      },
    }),
  ] as readonly OperationDefinition[]);
  const dispatcher = makeOperationDispatcher({
    registry,
    disclosureProfiles: { 'fixture.seen': (output: unknown) => output },
    ...options,
  });
  const invoke = (principal: VerifiedPrincipalContext, operationId: string) => {
    const published = registry.describe(operationId);
    if (published === undefined) throw new Error(`missing ${operationId}`);
    return Effect.runPromise(
      dispatcher.dispatch({
        principal,
        operation: OperationReferenceSchema.parse({
          revision: 'operation-reference.v1',
          kind: 'operation-reference',
          operationId: published.operationId,
          contractVersion: published.contractVersion,
          inputDigest: published.inputDigest,
          outputDigest: published.outputDigest,
          contractDigest: published.contractDigest,
        }),
        input: {},
        trace: TraceCorrelationSchema.parse({
          revision: 'trace-correlation.v1',
          kind: 'trace-correlation',
          traceId: `trace_${operationId}`,
          requestId: `request_${operationId}`,
        }),
      }),
    );
  };
  return { invoke, grants };
};

const outputOf = (result: unknown) =>
  (result as { readonly kind: string; readonly output?: unknown }).kind === 'normalized-result'
    ? (result as { readonly output: unknown }).output
    : result;

describe('owner view and owner decision in the dispatcher', () => {
  it("gives an agent the owner's view only on an operation that declares it, only when the owner associated the credential, and asks with the operation and its scopes", async () => {
    const asked: unknown[] = [];
    const { invoke } = fixture({
      ownerRepresentation: async (request) => {
        asked.push(request);
        return representing;
      },
    });
    expect(outputOf(await invoke(agent, 'fixture.workspace.read'))).toEqual({
      seen: `owner:${representing.associationId}`,
    });
    expect(outputOf(await invoke(agent, 'fixture.plain.read'))).toEqual({ seen: 'self' });
    expect(asked).toEqual([
      { principal: agent, operationId: 'fixture.workspace.read', requiredScopes: ['fixture:read'] },
    ]);
  });

  it("keeps the agent's own view when the owner did not associate the credential, and strips a representation the dispatcher did not set", async () => {
    const forged = VerifiedPrincipalContextSchema.parse({ ...agent, representing });
    const { invoke } = fixture({ ownerRepresentation: async () => null });
    expect(outputOf(await invoke(forged, 'fixture.workspace.read'))).toEqual({ seen: 'self' });
    expect(outputOf(await invoke(forged, 'fixture.plain.read'))).toEqual({ seen: 'self' });
    const withoutCheck = fixture({});
    expect(outputOf(await withoutCheck.invoke(forged, 'fixture.workspace.read'))).toEqual({
      seen: 'self',
    });
  });

  it("refuses the read rather than answering in the agent's own view when the association can't be checked", async () => {
    const { invoke } = fixture({
      ownerRepresentation: async () => {
        throw new Error('association store unreadable');
      },
    });
    expect(await invoke(agent, 'fixture.workspace.read')).toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_UNAVAILABLE',
    });
  });

  it('runs an operation that requires the owner decision only for the owner, and hands its handler the evidence it was admitted with', async () => {
    const refused = fixture({
      grantAuthorization: async () => ({ kind: 'refused', reason: 'not-the-owner' }),
    });
    const refusal = await refused.invoke(member, 'fixture.owner.inspect');
    expect(refusal).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNAVAILABLE' });
    expect(JSON.stringify(refusal)).toContain(
      'only the installation owner can do this (not-the-owner)',
    );
    expect(refused.grants).toEqual([]);

    const owner = fixture({
      grantAuthorization: async (request) => ({
        kind: 'owner-decision',
        operationId: request.operationId,
        inputDigest: request.inputDigest,
      }),
    });
    expect(outputOf(await owner.invoke(member, 'fixture.owner.inspect'))).toEqual({
      seen: 'owner',
    });
    expect(owner.grants).toEqual([
      matching.objectContaining({ principal: member, operationId: 'fixture.owner.inspect' }),
    ]);
  });

  it('refuses to register an owner view on a member-only or unscoped read, and an owner decision on an operation agents can call', () => {
    const register = (definition: ReturnType<typeof contract>) => () =>
      makeOperationRegistry([
        defineOperation({ contract: definition, handler: async () => ({ seen: 'x' }) }),
      ] as readonly OperationDefinition[]);
    expect(
      register(
        contract({
          operationId: 'fixture.member.read',
          audience: 'human',
          principalClass: 'human-session',
          scopes: ['fixture:read'],
          ownerView: true,
        }),
      ),
    ).toThrow(OperationRegistryValidationError);
    expect(
      register(
        contract({
          operationId: 'fixture.unscoped.read',
          audience: 'any',
          principalClass: 'verified',
          scopes: [],
          ownerView: true,
        }),
      ),
    ).toThrow(OperationRegistryValidationError);
    expect(
      register(
        contract({
          operationId: 'fixture.any.inspect',
          audience: 'any',
          principalClass: 'verified',
          scopes: [],
          ownerDecision: true,
        }),
      ),
    ).toThrow(OperationRegistryValidationError);
  });
});
