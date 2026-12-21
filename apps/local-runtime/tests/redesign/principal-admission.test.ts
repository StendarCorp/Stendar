import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  outcomesAlwaysSucceeded,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  type OperationDefinition,
} from '@stendar/control/contracts';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
  type OperationDispatcher,
} from '@stendar/control/contracts/assembly';
import {
  DurableRecordReferenceSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  RecordVersionSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
  type DurableRecordReference,
  type OperationReference,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { durableRecordFacilities } from '../../src/composition/daemon.js';
import {
  authenticateClientProtocolCredential,
  makeAuthenticatedOperationDispatcher,
  type ClientProtocolAuthenticationEvidence,
  type CredentialAccountRefusal,
} from '../../src/composition/identity-governance-operations.js';
import { fixturePrincipal } from '../fixtures/redesign/client-protocol-fixture.js';
import { matching } from '../../../../tests/matchers.js';

const registry = makeOperationRegistry([
  defineOperation({
    contract: {
      operationId: OperationIdSchema.parse('fixture.account.read'),
      owner: 'control.fixture',
      contractVersion: 1,
      input: z.object({}).strict(),
      output: z.object({ account: z.string() }).strict(),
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
    },
    handler: async () => ({ account: 'admitted-account' }),
  }),
] as readonly OperationDefinition[]);

const productionAdmissionDispatcher = makeAuthenticatedOperationDispatcher({
  registry,
  disclosureProfiles: { 'fixture.account.summary': (output: unknown) => output },
  grantAuthorization: async () => ({ kind: 'refused', reason: 'no grant operations' }),
  ownerRepresentation: async () => null,
});

const accountRead = (): OperationReference => {
  const operation = registry.snapshot.operations[0];
  if (operation === undefined) throw new Error('expected the account read operation');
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

const traceFor = (requestId: string) =>
  TraceCorrelationSchema.parse({
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: `trace_${requestId}`,
    requestId,
  });

const dispatchAs = (principal: VerifiedPrincipalContext) =>
  Effect.runPromise(
    productionAdmissionDispatcher.dispatch({
      principal,
      operation: accountRead(),
      input: {},
      trace: traceFor('principal-admission'),
    }),
  );

const queryAs = (principal: VerifiedPrincipalContext) => {
  const operation = accountRead();
  return Effect.runPromise(
    productionAdmissionDispatcher.query({
      principal,
      queryKind: operation.operationId,
      contractVersion: operation.contractVersion,
      contractDigest: operation.contractDigest,
      arguments: {},
      trace: traceFor('principal-admission-query'),
    }),
  );
};

const authenticateAgent = async (): Promise<VerifiedPrincipalContext> => {
  const authenticate = authenticateClientProtocolCredential({
    sessions: {
      verifySessionProof: () => Effect.die(new Error('no human session is presented')),
    },
    verifyCredential: async () => ({
      kind: 'verified',
      principalId: fixturePrincipal.principalId,
      principalKind: 'agent',
      credentialId: fixturePrincipal.credentialId,
      expiresAt: fixturePrincipal.expiresAt,
      revocationVersion: fixturePrincipal.revocationVersion,
      workspaceId: fixturePrincipal.workspaceId,
      scopes: [...fixturePrincipal.scopes],
    }),
    refuseAccount: () => Promise.reject(new Error('no account is checked')),
  });
  const principal = await authenticate(
    { kind: 'non-human-credential', secret: 'agent credential secret' },
    { method: 'invoke', payloadDigest: '', payload: new Uint8Array(), requestId: undefined },
  );
  if (principal === undefined) throw new Error('expected the credential to authenticate');
  return principal;
};

const unmarkedFixturePrincipal = (): VerifiedPrincipalContext =>
  VerifiedPrincipalContextSchema.parse(fixturePrincipal);

describe('production principal admission', () => {
  it('rejects a fixture principal at dispatch as an unknown operation', async () => {
    await expect(
      dispatchAs(VerifiedPrincipalContextSchema.parse(fixturePrincipal)),
    ).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_UNKNOWN',
    });
  });

  it('dispatches a principal that the client protocol authenticator built', async () => {
    await expect(dispatchAs(await authenticateAgent())).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { account: 'admitted-account' },
    });
  });

  it('rejects a field-for-field copy of an authenticated principal as an unknown operation', async () => {
    const copied: VerifiedPrincipalContext = { ...(await authenticateAgent()) };

    await expect(dispatchAs(copied)).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_UNKNOWN',
    });
  });

  it('admits only the principal object that the client protocol authenticator built', async () => {
    const authenticated = await authenticateAgent();

    expect(productionAdmissionDispatcher.admits(authenticated)).toBe(true);
    expect(productionAdmissionDispatcher.admits(unmarkedFixturePrincipal())).toBe(false);
    expect(productionAdmissionDispatcher.admits(structuredClone(authenticated))).toBe(false);
  });

  it('answers a query only for the principal object that the client protocol authenticator built', async () => {
    const authenticated = await authenticateAgent();

    await expect(queryAs(authenticated)).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { account: 'admitted-account' },
    });
    for (const principal of [unmarkedFixturePrincipal(), structuredClone(authenticated)]) {
      await expect(queryAs(principal)).resolves.toMatchObject({
        kind: 'invocation-rejected',
        code: 'OPERATION_UNKNOWN',
      });
    }
  });

  it('reports an execution shape only to the principal object that the client protocol authenticator built', async () => {
    const authenticated = await authenticateAgent();
    const operation = accountRead();

    expect(productionAdmissionDispatcher.invocationExecutionShape(operation, authenticated)).toBe(
      'immediate',
    );
    expect(
      productionAdmissionDispatcher.invocationExecutionShape(operation, unmarkedFixturePrincipal()),
    ).toBeUndefined();
    expect(
      productionAdmissionDispatcher.invocationExecutionShape(
        operation,
        structuredClone(authenticated),
      ),
    ).toBeUndefined();
  });

  it('describes an operation only to the principal object that the client protocol authenticator built', async () => {
    const authenticated = await authenticateAgent();
    const { operationId } = accountRead();

    expect(productionAdmissionDispatcher.describe(operationId, authenticated)?.operationId).toBe(
      operationId,
    );
    expect(
      productionAdmissionDispatcher.describe(operationId, unmarkedFixturePrincipal()),
    ).toBeUndefined();
    expect(
      productionAdmissionDispatcher.describe(operationId, structuredClone(authenticated)),
    ).toBeUndefined();
  });
});

const humanSessionContext = (methodClass: string): unknown => ({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass, strength: 'single-factor' },
  runtimeInstanceId: 'runtime-admission',
  sessionId: 'hse_0123456789abcdef0123456789abcdef',
  authenticatedAt: '2026-10-08T12:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

describe('human session principal method class', () => {
  it('parses a human session context that a secret-knowledge session authenticated and refuses the same context carrying messaging-activation', () => {
    expect(
      VerifiedPrincipalContextSchema.safeParse(humanSessionContext('secret-knowledge')).success,
    ).toBe(true);
    expect(
      VerifiedPrincipalContextSchema.safeParse(humanSessionContext('messaging-activation')).success,
    ).toBe(false);
  });
});

const recordVersion = (value: number) =>
  RecordVersionSchema.parse({ revision: 'record-version.v1', kind: 'record-version', value });

const actionRecord = DurableRecordReferenceSchema.parse({
  revision: 'durable-record-reference.v1',
  kind: 'durable-record-reference',
  recordType: 'action',
  recordId: 'action_admission',
});

const controlChangeRecord = DurableRecordReferenceSchema.parse({
  revision: 'durable-record-reference.v1',
  kind: 'durable-record-reference',
  recordType: 'authority.control-change-request',
  recordId: 'control_change_admission',
});

const waitOn = (record: DurableRecordReference) => ({
  record,
  lastObservedVersion: recordVersion(1),
  durationMs: 0,
  requestId: 'wait-admission',
});

const recoverableOperation = (operationId: string) =>
  defineOperation({
    contract: {
      operationId: OperationIdSchema.parse(operationId),
      owner: 'control.fixture',
      contractVersion: 1,
      input: z.object({}).strict(),
      output: z.object({}).strict(),
      sharedEnvelopeRevisions: ['operation-reference.v1'],
      compatibility: { kind: 'exact' },
      execution: { kind: 'durable', idempotencyKey: 'required', callerRequestId: 'required' },
      resultOutcomes: outcomesAlwaysSucceeded(),
      stateEffect: { kind: 'inert-create' },
      authorityEffect: { kind: 'neither' },
      access: {
        audience: 'any',
        principalClass: 'verified',
        requiredScopes: ['fixture.create'],
        presence: 'none',
        disclosureProfile: 'fixture.record.created',
        sizeBounds: { inputBytes: 1024, outputBytes: 1024 },
      },
      lifecycle: {
        recovery: {
          kind: 'idempotency-binding',
          binding: 'principal-operation-key',
          mismatch: 'reject',
        },
        wait: { kind: 'not-applicable' },
        pagination: { kind: 'not-applicable' },
        freshness: { kind: 'not-applicable' },
        cancellationRequest: { kind: 'not-applicable' },
        stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
      },
    },
    handler: async () => ({}),
  });

const ACTION_PROPOSE = 'action.fixture.propose';
const CONTROL_CHANGE_CREATE = 'fixture.control-change.create';

const recoverableRegistry = makeOperationRegistry([
  recoverableOperation(ACTION_PROPOSE),
  recoverableOperation(CONTROL_CHANGE_CREATE),
] as readonly OperationDefinition[]);

const recoverByKey = (operationId: string) => ({
  operationId: OperationIdSchema.parse(operationId),
  idempotencyKey: 'idempotency-admission',
  requestId: 'recover-admission',
});

const recoveryDisclosure = { 'fixture.record.created': (output: unknown) => output };

const durableRecordFixture = (
  dispatcher: OperationDispatcher = makeAuthenticatedOperationDispatcher({
    registry: recoverableRegistry,
    disclosureProfiles: recoveryDisclosure,
    grantAuthorization: async () => ({ kind: 'refused', reason: 'no grant operations' }),
    ownerRepresentation: async () => null,
  }),
) => {
  const reached: string[] = [];
  const changed = (record: DurableRecordReference) =>
    Effect.succeed({ kind: 'record-changed' as const, record, version: recordVersion(2) });
  const recovered = <Reference>(record: Reference) =>
    Effect.succeed({ kind: 'recovered' as const, record, version: recordVersion(1) });
  const facilities = durableRecordFacilities({
    registry: recoverableRegistry,
    dispatcher,
    actions: {
      recover: () => {
        reached.push('actions.recover');
        return recovered({ ...actionRecord, recordType: 'action' as const });
      },
      wait: () => {
        reached.push('actions.wait');
        return changed(actionRecord);
      },
    },
    authority: {
      recover: () => {
        reached.push('authority.recover');
        return recovered(controlChangeRecord);
      },
      wait: () => {
        reached.push('authority.wait');
        return changed(controlChangeRecord);
      },
    },
    connections: {
      recover: () => {
        reached.push('connections.recover');
        return Effect.succeed({ kind: 'unknown' as const });
      },
      wait: () => {
        reached.push('connections.wait');
        return Effect.succeed({ kind: 'unknown' as const });
      },
    },
  });
  return { facilities, reached };
};

describe('production durable record facilities', () => {
  it('refuses a wait from a principal the authenticator did not build as an unknown operation before any wait runs', async () => {
    const { facilities, reached } = durableRecordFixture();
    const signal = new AbortController().signal;

    for (const principal of [
      unmarkedFixturePrincipal(),
      structuredClone(await authenticateAgent()),
    ]) {
      for (const record of [actionRecord, controlChangeRecord]) {
        await expect(facilities.wait(waitOn(record), principal, signal)).resolves.toMatchObject({
          kind: 'invocation-rejected',
          code: 'OPERATION_UNKNOWN',
        });
      }
    }
    expect(reached).toEqual([]);
  });

  it('waits on action and control-change records for a principal the authenticator built', async () => {
    const { facilities, reached } = durableRecordFixture();
    const signal = new AbortController().signal;
    const principal = await authenticateAgent();

    await expect(facilities.wait(waitOn(actionRecord), principal, signal)).resolves.toMatchObject({
      kind: 'record-changed',
      record: { recordId: actionRecord.recordId },
      version: { value: 2 },
    });
    await expect(
      facilities.wait(waitOn(controlChangeRecord), principal, signal),
    ).resolves.toMatchObject({
      kind: 'record-changed',
      record: { recordId: controlChangeRecord.recordId },
      version: { value: 2 },
    });
    expect(reached).toEqual(['actions.wait', 'authority.wait']);
  });

  it('refuses a recovery from a principal the authenticator did not build as an unknown record before any lookup runs', async () => {
    const { facilities, reached } = durableRecordFixture();

    for (const principal of [
      unmarkedFixturePrincipal(),
      structuredClone(await authenticateAgent()),
    ]) {
      for (const operationId of [ACTION_PROPOSE, CONTROL_CHANGE_CREATE]) {
        await expect(facilities.recover(recoverByKey(operationId), principal)).resolves.toEqual({
          kind: 'record-unknown',
        });
      }
    }
    expect(reached).toEqual([]);
  });

  it('recovers action and control-change records by idempotency key for a principal the authenticator built', async () => {
    const { facilities, reached } = durableRecordFixture();
    const principal = await authenticateAgent();

    await expect(
      facilities.recover(recoverByKey(ACTION_PROPOSE), principal),
    ).resolves.toMatchObject({
      kind: 'record-recovered',
      record: { recordId: actionRecord.recordId },
      version: { value: 1 },
    });
    await expect(
      facilities.recover(recoverByKey(CONTROL_CHANGE_CREATE), principal),
    ).resolves.toMatchObject({
      kind: 'record-recovered',
      record: { recordId: controlChangeRecord.recordId },
      version: { value: 1 },
    });
    expect(reached).toEqual(['actions.recover', 'authority.recover']);
  });

  it('serves a hand-built principal for waits and recoveries over a dispatcher built without an admission check', async () => {
    const { facilities, reached } = durableRecordFixture(
      makeOperationDispatcher({
        registry: recoverableRegistry,
        disclosureProfiles: recoveryDisclosure,
      }),
    );
    const principal = unmarkedFixturePrincipal();

    await expect(
      facilities.wait(waitOn(actionRecord), principal, new AbortController().signal),
    ).resolves.toMatchObject({ kind: 'record-changed' });
    await expect(
      facilities.recover(recoverByKey(CONTROL_CHANGE_CREATE), principal),
    ).resolves.toMatchObject({ kind: 'record-recovered' });
    expect(reached).toEqual(['actions.wait', 'authority.recover']);
  });
});

describe('agent credentials bound to an OS account', () => {
  const agentBoundTo = (osAccountUid: number | undefined) => {
    const refusals: CredentialAccountRefusal[] = [];
    const authenticate = authenticateClientProtocolCredential({
      sessions: {
        verifySessionProof: () => Effect.die(new Error('no human session is presented')),
      },
      verifyCredential: async () => ({
        kind: 'verified',
        principalId: fixturePrincipal.principalId,
        principalKind: 'agent',
        credentialId: fixturePrincipal.credentialId,
        expiresAt: fixturePrincipal.expiresAt,
        revocationVersion: fixturePrincipal.revocationVersion,
        workspaceId: fixturePrincipal.workspaceId,
        scopes: [...fixturePrincipal.scopes],
        ...(osAccountUid === undefined ? {} : { osAccountUid }),
      }),
      refuseAccount: async (refusal) => {
        refusals.push(refusal);
      },
    });
    const present = (peer: ClientProtocolAuthenticationEvidence['peer']) =>
      authenticate(
        { kind: 'non-human-credential', secret: 'agent credential secret' },
        {
          method: 'invoke',
          payloadDigest: '',
          payload: new Uint8Array(),
          requestId: undefined,
          ...(peer === undefined ? {} : { peer }),
        },
      );
    return { present, refusals };
  };

  it('admits the credential from the account it was issued for and names that account', async () => {
    const agent = agentBoundTo(1001);
    await expect(agent.present({ kind: 'account', uid: 1001 })).resolves.toMatchObject({
      kind: 'non-human-credential',
      osAccountUid: 1001,
    });
    expect(agent.refusals).toEqual([]);
  });

  it('refuses the credential from another account and records who connected', async () => {
    const agent = agentBoundTo(1001);
    await expect(agent.present({ kind: 'account', uid: 1002 })).resolves.toBeUndefined();
    expect(agent.refusals).toEqual([
      {
        principalId: fixturePrincipal.principalId,
        credentialId: fixturePrincipal.credentialId,
        issuedForUid: 1001,
        connecting: { kind: 'account', uid: 1002 },
      },
    ]);
  });

  it('refuses the credential when the connecting account is unknown', async () => {
    const agent = agentBoundTo(1001);
    await expect(agent.present({ kind: 'unknown' })).resolves.toBeUndefined();
    expect(agent.refusals).toMatchObject([{ issuedForUid: 1001, connecting: { kind: 'unknown' } }]);
  });

  it('refuses a credential bound to no account on a listener that checks accounts', async () => {
    const agent = agentBoundTo(undefined);
    await expect(agent.present({ kind: 'account', uid: 1001 })).resolves.toBeUndefined();
    expect(agent.refusals).toEqual([
      matching.objectContaining({
        issuedForUid: undefined,
        connecting: { kind: 'account', uid: 1001 },
      }),
    ]);
  });

  it('admits an unbound credential where the listener checks no account', async () => {
    const agent = agentBoundTo(undefined);
    await expect(agent.present(undefined)).resolves.toMatchObject({
      kind: 'non-human-credential',
    });
  });
});
