import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  outcomesAlwaysSucceeded,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
} from '@stendar/control/contracts';
import {
  assessOperationAvailability,
  listScopedOperations,
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type OperationReference,
} from '@stendar/control/contracts/domain-envelopes';
import { LIFECYCLE_CAPABILITY_ACTIVATION } from '@stendar/control/lifecycle';
import {
  lifecyclePlaceholderOperations,
  makeLifecycleStatusOperation,
} from '@stendar/control/lifecycle/assembly';

const humanPrincipal = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-09-24T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'workspace_01',
  scopes: [],
});

const agentPrincipal = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2026-09-25T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'workspace_01',
  scopes: ['fixture.read'],
});

const limitedPrincipal = NonHumanCredentialPrincipalContextSchema.parse({
  ...agentPrincipal,
  scopes: [],
});

const contractFor = (capabilityFamily?: string) =>
  defineOperation({
    contract: {
      operationId: OperationIdSchema.parse('fixture.account.read'),
      owner: 'control.fixture',
      contractVersion: 1,
      input: z.object({}).strict(),
      output: z.object({ seen: z.boolean() }).strict(),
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
        disclosureProfile: 'fixture.result.summary',
        sizeBounds: { inputBytes: 1024, outputBytes: 1024 },
      },
      lifecycle: {
        recovery: { kind: 'not-applicable' },
        wait: { kind: 'not-applicable' },
        pagination: { kind: 'not-applicable' },
        freshness: { kind: 'not-applicable' },
        cancellationRequest: { kind: 'not-applicable' },
        stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
      },
      ...(capabilityFamily === undefined ? {} : { capabilityFamily }),
    },
    handler: async () => ({ seen: true }),
  });

const referenceFor = (
  registry: ReturnType<typeof makeOperationRegistry>,
  operationId: string,
): OperationReference => {
  const operation = registry.snapshot.operations.find((entry) => entry.operationId === operationId);
  if (operation === undefined) throw new Error(`missing operation ${operationId}`);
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

const inactive = [{ family: 'books', restoringUnit: 'M3', status: 'unavailable' as const }];

describe('operation availability', () => {
  it('treats an inactive or missing family as unavailable and a missing scope as limited', () => {
    const operation = contractFor('books');
    expect(assessOperationAvailability(agentPrincipal, operation.contract, inactive).kind).toBe(
      'unavailable',
    );
    expect(
      assessOperationAvailability(agentPrincipal, operation.contract, inactive).restoringUnit,
    ).toBe('M3');
    expect(assessOperationAvailability(agentPrincipal, operation.contract, []).kind).toBe(
      'unavailable',
    );
    expect(
      assessOperationAvailability(limitedPrincipal, contractFor('audit').contract, [
        { family: 'audit', restoringUnit: null, status: 'active' },
      ]).kind,
    ).toBe('limited');
    expect(
      assessOperationAvailability(
        agentPrincipal,
        lifecyclePlaceholderOperations[0]!.contract,
        LIFECYCLE_CAPABILITY_ACTIVATION,
      ).kind,
    ).toBe('hidden');
  });

  it('rejects an unavailable invocation before the handler and preserves dispatcher behavior without activations', async () => {
    let calls = 0;
    const operation = defineOperation({
      ...contractFor('books'),
      handler: async () => {
        calls += 1;
        return { seen: true };
      },
    });
    const registry = makeOperationRegistry([operation]);
    const blocked = await Effect.runPromise(
      makeOperationDispatcher({
        capabilityActivations: inactive,
        disclosureProfiles: { 'fixture.result.summary': (output) => output },
        registry,
      }).dispatch({
        input: {},
        operation: referenceFor(registry, 'fixture.account.read'),
        principal: agentPrincipal,
        trace: TraceCorrelationSchema.parse({
          kind: 'trace-correlation',
          requestId: 'request_01',
          revision: 'trace-correlation.v1',
          traceId: 'trace_01',
        }),
      }),
    );
    expect(blocked).toMatchObject({ code: 'OPERATION_UNAVAILABLE', kind: 'invocation-rejected' });
    expect(calls).toBe(0);
    const allowed = await Effect.runPromise(
      makeOperationDispatcher({
        disclosureProfiles: { 'fixture.result.summary': (output) => output },
        registry,
      }).dispatch({
        input: {},
        operation: referenceFor(registry, 'fixture.account.read'),
        principal: agentPrincipal,
        trace: TraceCorrelationSchema.parse({
          kind: 'trace-correlation',
          requestId: 'request_02',
          revision: 'trace-correlation.v1',
          traceId: 'trace_02',
        }),
      }),
    );
    expect(allowed).toMatchObject({ kind: 'normalized-result', output: { seen: true } });
    expect(calls).toBe(1);
  });

  it('lists inactive families to a human and only audience-visible families to a non-human', () => {
    const registry = makeOperationRegistry([
      makeLifecycleStatusOperation({
        activations: LIFECYCLE_CAPABILITY_ACTIVATION,
        occupancyHeld: () => false,
        readClock: () => 'trusted',
        readEnrollment: () => 'uninitialized',
      }),
      ...lifecyclePlaceholderOperations,
    ]);
    const human = listScopedOperations(registry, humanPrincipal, LIFECYCLE_CAPABILITY_ACTIVATION);
    const agent = listScopedOperations(registry, agentPrincipal, LIFECYCLE_CAPABILITY_ACTIVATION);
    const humanById = new Map<string, (typeof human)[number]>(
      human.map((operation) => [operation.operationId, operation]),
    );
    expect(humanById.get('workflow.run')?.restoringUnit).toBe('M6');
    expect(humanById.get('wallet.custody')?.restoringUnit).toBe('M7');
    expect(humanById.get('governance.review')?.restoringUnit).toBe('M15');
    expect(humanById.get('lifecycle.status')?.availability).toBe('available');
    expect(agent.map((operation) => operation.operationId)).toEqual(['lifecycle.status']);
  });
});
