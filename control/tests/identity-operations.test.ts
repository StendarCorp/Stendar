import { describe, expect, it } from 'vitest';
import { Effect } from 'effect';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { createIdentityCeremonyHandler } from '@stendar/control/identity/ceremony';
import {
  createIdentityOperations,
  identityOperationScopeSources,
  type IdentityOperationDependencies,
} from '@stendar/control/identity/operations';
import { credentialId, type CredentialOwner } from '@stendar/control/identity/credentials/assembly';
import type { HumanSessionService } from '@stendar/control/identity/sessions/assembly';
import type { TransactionContext } from '@stendar/control/resources';
import { matching } from '../../tests/matchers.js';

const expectedOperations = [
  ['identity.self.read', 'any', 'verified', 'immediate', 'read'],
  ['identity.principals.list', 'human', 'human-session', 'immediate', 'read'],
  ['identity.credentials.list', 'human', 'human-session', 'immediate', 'read'],
  ['identity.credential.revoke', 'any', 'verified', 'immediate', 'mutation'],
  ['identity.recovery-codes.replace', 'human', 'human-session', 'immediate', 'authority-change'],
  ['identity.recovery-codes.invalidate', 'human', 'human-session', 'immediate', 'mutation'],
  ['identity.session-lifetime.read', 'human', 'human-session', 'immediate', 'read'],
  ['identity.session-lifetime.change', 'human', 'human-session', 'immediate', 'mutation'],
] as const;

const humanPrincipal = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-1',
  sessionId: 'session-1',
  authenticatedAt: '2026-09-23T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const agentPrincipal = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'nhp_0123456789abcdef0123456789abcdef',
  principalKind: 'agent',
  credentialId: 'ncr_0123456789abcdef0123456789abcdef',
  expiresAt: '2026-12-23T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: [],
});

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object';

const propertyNames = (value: unknown, found = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) {
    for (const entry of value) propertyNames(entry, found);
    return found;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'properties' && isRecord(entry)) {
        for (const property of Object.keys(entry)) found.add(property);
      }
      propertyNames(entry, found);
    }
  }
  return found;
};

const wellFormedRecoverPayload = (human: string) => ({
  humanId: human,
  namedAuthenticatorId: 'authenticator-1',
  attemptId: 'attempt-1',
  expectedCredentialVersion: 1,
  expectedRevocationVersion: 0,
  challenge: Buffer.alloc(32, 7).toString('base64url'),
  challengeId: 'hch_0123456789abcdef0123456789abcdef',
  clientPublicKey: Buffer.alloc(32, 3).toString('base64url'),
  signature: Buffer.alloc(64, 5).toString('base64url'),
  codeSignature: Buffer.alloc(64, 6).toString('base64url'),
  code: '0'.repeat(20),
  replacementPassphrase: 'abcdefghijklmno',
});

const unusedCeremony = (
  recoverAuthenticator: () => Promise<unknown>,
): Parameters<typeof createIdentityCeremonyHandler>[0] => ({
  readEnrollmentState: async () => ({ kind: 'uninitialized' }),
  completeEnrollment: async () => ({ kind: 'enrolled' }),
  readEnrollmentReceipt: async () => ({ kind: 'none' }),
  cancelEnrollment: async () => ({ kind: 'none' }),
  sessions: {} as HumanSessionService,
  beginAuthenticatorRecovery: async () => ({ kind: 'rejected', reason: 'malformed' }),
  recoverAuthenticator,
  readAuthenticatorRecoveryReceipt: async () => ({ kind: 'rejected', reason: 'malformed' }),
  selectOwner: async () => ({ kind: 'rejected', reason: 'malformed' }),
});

const unusedDependencies = (): IdentityOperationDependencies => {
  const unused = () => {
    throw new Error('identity operation registration does not call this dependency');
  };
  return {
    credentials: new Proxy({} as object, { get: () => unused }) as CredentialOwner,
    sessions: new Proxy({} as object, { get: () => unused }) as HumanSessionService,
    readRecoveryCodeSet: async () => unused(),
    replaceRecoveryCodes: async () => unused(),
    invalidateRecoveryCodes: async () => unused(),
    readHuman: async () => unused(),
    readPrincipal: async () => unused(),
    write: async () => unused(),
    read: async () => unused(),
    now: () => unused(),
    appendAudit: () => unused(),
  };
};

const referenceFor = (registry: ReturnType<typeof makeOperationRegistry>, operationId: string) => {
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

describe('identity operation contracts', () => {
  it('registers every identity operation with its audience and execution shape', () => {
    const registry = makeOperationRegistry(createIdentityOperations(unusedDependencies()), {
      mintCatalogRevision: () => 'catalog_identity_operations',
    });
    expect(registry.snapshot.operations.map((operation) => operation.operationId)).toEqual(
      [...expectedOperations.map(([operationId]) => operationId)].sort(),
    );
    for (const [
      operationId,
      audience,
      principalClass,
      execution,
      stateEffect,
    ] of expectedOperations) {
      const published = registry.describe(OperationIdSchema.parse(operationId));
      const artifact = published?.artifact;
      expect(artifact).toMatchObject({
        operationId,
        execution: { kind: execution },
        stateEffect: { kind: stateEffect },
        access: { audience, principalClass },
      });
    }
    expect(identityOperationScopeSources.map((contract) => contract.operationId)).toEqual(
      expectedOperations.map(([operationId]) => operationId),
    );
  });

  it('hides a human-only operation from a non-human describe and invoke', async () => {
    const registry = makeOperationRegistry(createIdentityOperations(unusedDependencies()), {
      mintCatalogRevision: () => 'catalog_identity_visibility',
    });
    const profiles = Object.fromEntries(
      identityOperationScopeSources.map((contract) => [
        contract.access.disclosureProfile,
        (output: unknown) => output,
      ]),
    );
    const dispatcher = makeOperationDispatcher({
      registry,
      disclosureProfiles: profiles,
    });
    expect(
      dispatcher.describe(OperationIdSchema.parse('identity.principals.list'), humanPrincipal),
    ).toBeDefined();
    expect(
      dispatcher.describe(OperationIdSchema.parse('identity.principals.list'), agentPrincipal),
    ).toBeUndefined();
    expect(
      dispatcher.describe(OperationIdSchema.parse('identity.missing'), agentPrincipal),
    ).toBeUndefined();
    await expect(
      Effect.runPromise(
        dispatcher.dispatch({
          principal: agentPrincipal,
          operation: referenceFor(registry, 'identity.principals.list'),
          input: {},
          trace: TraceCorrelationSchema.parse({
            revision: 'trace-correlation.v1',
            kind: 'trace-correlation',
            traceId: 'trace_hidden',
            requestId: 'hidden',
          }),
        }),
      ),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
  });

  it('publishes list output schemas with no verifier, salt, or secret fields', () => {
    const registry = makeOperationRegistry(createIdentityOperations(unusedDependencies()), {
      mintCatalogRevision: () => 'catalog_identity_disclosure',
    });
    for (const operationId of ['identity.principals.list', 'identity.credentials.list']) {
      const names = propertyNames(
        registry.describe(OperationIdSchema.parse(operationId))?.outputJsonSchema,
      );
      expect(names.has('verifier')).toBe(false);
      expect(names.has('salt')).toBe(false);
      expect(names.has('secret')).toBe(false);
    }
  });

  it('returns the active recovery set identity for a human and null for a non-human', async () => {
    const dependencies = unusedDependencies();
    const operations = createIdentityOperations({
      ...dependencies,
      readRecoveryCodeSet: async () => ({
        setId: `rcs_${'ab'.repeat(16)}`,
        version: 3,
        remainingCodeCount: 6,
      }),
      readHuman: async () => ({ displayName: 'Avery' }),
      readPrincipal: async () => ({ displayName: 'Agent', kind: 'agent' }),
    });
    const read: OperationDefinition | undefined = operations.find(
      (operation) => operation.contract.operationId === 'identity.self.read',
    );
    if (read === undefined) throw new Error('missing identity self read');
    await expect(read.handler({}, humanPrincipal)).resolves.toMatchObject({
      kind: 'self',
      recoveryCodeSet: {
        setId: `rcs_${'ab'.repeat(16)}`,
        version: 3,
        remainingCodeCount: 6,
      },
    });
    await expect(read.handler({}, agentPrincipal)).resolves.toMatchObject({
      kind: 'self',
      recoveryCodeSet: null,
    });
  });

  it('records a credential revocation with the credential as the audit subject', async () => {
    const dependencies = unusedDependencies();
    const records: unknown[] = [];
    const id = `ncr_${'ab'.repeat(16)}`;
    const operations = createIdentityOperations({
      ...dependencies,
      credentials: {
        ...dependencies.credentials,
        revokeCredential: () => ({
          kind: 'revoked',
          credentialId: credentialId(id),
          revocationVersion: 2,
          replacedBy: null,
        }),
      },
      write: async (run) => run({} as TransactionContext),
      now: () => '2026-09-27T00:00:00.000Z',
      appendAudit: (_context, record) => {
        records.push(record);
      },
    });
    const revoke: OperationDefinition | undefined = operations.find(
      (operation) => operation.contract.operationId === 'identity.credential.revoke',
    );
    if (revoke === undefined) throw new Error('missing credential revoke');
    await expect(revoke.handler({ credentialId: id }, humanPrincipal)).resolves.toMatchObject({
      kind: 'revoked',
      revocationVersion: 2,
    });
    expect(records).toEqual([
      matching.objectContaining({
        eventType: 'identity.credential.revoked',
        actorId: humanPrincipal.humanId,
        subjectCredentialIds: [id],
      }),
    ]);
  });

  it('hands the named replacement to the credential owner and records the one that was accepted', async () => {
    const dependencies = unusedDependencies();
    const records: unknown[] = [];
    const reasons: unknown[] = [];
    const id = `ncr_${'ab'.repeat(16)}`;
    const replacement = `ncr_${'cd'.repeat(16)}`;
    const operations = createIdentityOperations({
      ...dependencies,
      credentials: {
        ...dependencies.credentials,
        revokeCredential: (_context, request) => {
          reasons.push(request.reason);
          return {
            kind: 'revoked',
            credentialId: credentialId(id),
            revocationVersion: 2,
            replacedBy: request.reason.kind === 'replaced' ? request.reason.by : null,
          };
        },
      },
      write: async (run) => run({} as TransactionContext),
      now: () => '2026-09-27T00:00:00.000Z',
      appendAudit: (_context, record) => {
        records.push(record);
      },
    });
    const revoke: OperationDefinition | undefined = operations.find(
      (operation) => operation.contract.operationId === 'identity.credential.revoke',
    );
    if (revoke === undefined) throw new Error('missing credential revoke');
    await expect(
      revoke.handler({ credentialId: id, replacedBy: replacement }, humanPrincipal),
    ).resolves.toMatchObject({ kind: 'revoked', replacedBy: replacement });
    await revoke.handler({ credentialId: id }, humanPrincipal);
    expect(reasons).toEqual([{ kind: 'replaced', by: replacement }, { kind: 'cut-off' }]);
    expect(records).toEqual([
      matching.objectContaining({
        evidence: { credentialId: id, revocationVersion: 2, replacedBy: replacement },
      }),
      matching.objectContaining({
        evidence: { credentialId: id, revocationVersion: 2, replacedBy: null },
      }),
    ]);
  });

  it('returns revoked without appending audit when the credential is already revoked', async () => {
    const dependencies = unusedDependencies();
    const records: unknown[] = [];
    const id = `ncr_${'cd'.repeat(16)}`;
    const operations = createIdentityOperations({
      ...dependencies,
      credentials: {
        ...dependencies.credentials,
        revokeCredential: () => ({
          kind: 'already-revoked',
          credentialId: credentialId(id),
          revocationVersion: 2,
          replacedBy: null,
        }),
      },
      write: async (run) => run({} as TransactionContext),
      now: () => '2026-09-27T00:00:00.000Z',
      appendAudit: (_context, record) => {
        records.push(record);
      },
    });
    const revoke: OperationDefinition | undefined = operations.find(
      (operation) => operation.contract.operationId === 'identity.credential.revoke',
    );
    if (revoke === undefined) throw new Error('missing credential revoke');
    await expect(revoke.handler({ credentialId: id }, humanPrincipal)).resolves.toEqual({
      kind: 'revoked',
      credentialId: id,
      revocationVersion: 2,
      replacedBy: null,
    });
    expect(records).toEqual([]);
  });

  it('returns authentication_required for recovery replacement without a challenge', async () => {
    let replacements = 0;
    const dependencies = unusedDependencies();
    const operations = createIdentityOperations({
      ...dependencies,
      replaceRecoveryCodes: async () => {
        replacements += 1;
        return { kind: 'authentication_required' };
      },
    });
    const replace: OperationDefinition | undefined = operations.find(
      (operation) => operation.contract.operationId === 'identity.recovery-codes.replace',
    );
    if (replace === undefined) throw new Error('missing recovery replacement');
    await expect(
      replace.handler({ expectedVersion: 0 }, humanPrincipal satisfies VerifiedPrincipalContext),
    ).resolves.toEqual({ kind: 'authentication_required' });
    expect(replacements).toBe(0);
  });

  it('reads enrollment state on begin without completing enrollment', async () => {
    let reads = 0;
    let completions = 0;
    const handler = createIdentityCeremonyHandler({
      readEnrollmentState: async () => {
        reads += 1;
        return { kind: 'uninitialized' };
      },
      completeEnrollment: async () => {
        completions += 1;
        return { kind: 'enrolled' };
      },
      readEnrollmentReceipt: async () => ({ kind: 'none' }),
      cancelEnrollment: async () => ({ kind: 'none' }),
      sessions: new Proxy({} as object, {
        get: () => () => {
          throw new Error('enrollment begin called a session method');
        },
      }) as HumanSessionService,
      beginAuthenticatorRecovery: async () => ({ kind: 'rejected', reason: 'malformed' }),
      recoverAuthenticator: async () => ({ kind: 'rejected', reason: 'malformed' }),
      readAuthenticatorRecoveryReceipt: async () => ({ kind: 'rejected', reason: 'malformed' }),
      selectOwner: async () => ({ kind: 'rejected', reason: 'malformed' }),
    });
    await expect(
      handler({ method: 'identity.enrollment.begin', payload: { clientPublicKey: 'planted' } }),
    ).resolves.toEqual({
      method: 'identity.enrollment.begin',
      payload: { kind: 'uninitialized' },
    });
    expect(reads).toBe(1);
    expect(completions).toBe(0);
  });

  it('does not echo authenticator recovery secrets', async () => {
    const planted = 'ABCD-EFGH-JKMN-PQRS-TVWX';
    const handler = createIdentityCeremonyHandler(
      unusedCeremony(async () => ({ kind: 'rejected', reason: 'malformed' })),
    );
    const recovered = await handler({
      method: 'identity.authenticator.recover',
      payload: { code: planted, replacementPassphrase: planted },
    });
    expect(recovered.payload).toEqual({ kind: 'rejected', reason: 'malformed' });
    expect(JSON.stringify(recovered)).not.toContain(planted);
  });

  it('begins authenticator recovery without versions and discloses only challenge metadata', async () => {
    const plantedCode = 'ABCD-EFGH-JKMN-PQRS-TVWX';
    const plantedPassphrase = 'replacement-passphrase';
    let proposed: unknown;
    const handler = createIdentityCeremonyHandler({
      ...unusedCeremony(async () => ({ kind: 'rejected', reason: 'malformed' })),
      beginAuthenticatorRecovery: async (request) => {
        proposed = request;
        return {
          kind: 'challenge',
          challengeId: 'hch_0123456789abcdef0123456789abcdef',
          challenge: new Uint8Array(32).fill(7),
          expiresAt: '2026-09-23T00:02:00.000Z',
          credentialVersion: 4,
          revocationVersion: 2,
        };
      },
    });
    const begun = await handler({
      method: 'identity.authenticator.recovery.begin',
      payload: {
        humanId: 'human-1',
        namedAuthenticatorId: 'authenticator-1',
        attemptId: 'attempt-1',
        clientPublicKey: Buffer.alloc(32, 3).toString('base64url'),
        replacementPassphrase: plantedPassphrase,
      },
    });
    expect(begun).toEqual({
      method: 'identity.authenticator.recovery.begin',
      payload: {
        kind: 'challenge',
        challengeId: 'hch_0123456789abcdef0123456789abcdef',
        challenge: Buffer.alloc(32, 7).toString('base64url'),
        expiresAt: '2026-09-23T00:02:00.000Z',
        credentialVersion: 4,
        revocationVersion: 2,
      },
    });
    expect(proposed).toMatchObject({
      humanId: 'human-1',
      replacementPassphrase: plantedPassphrase,
    });
    expect(JSON.stringify(begun)).not.toContain(plantedCode);
    expect(JSON.stringify(begun)).not.toContain(plantedPassphrase);
  });

  it('passes an enrollment cancel attempt and signature to the enrollment owner', async () => {
    const requests: { readonly attemptId: string; readonly signature: Uint8Array }[] = [];
    const handler = createIdentityCeremonyHandler({
      ...unusedCeremony(async () => ({ kind: 'rejected', reason: 'malformed' })),
      cancelEnrollment: async (request) => {
        requests.push(request);
        return { kind: 'cancelled', attemptId: request.attemptId };
      },
    });
    await expect(
      handler({
        method: 'identity.enrollment.cancel',
        payload: { attemptId: 'enr_1', signature: Buffer.alloc(64, 9).toString('base64url') },
      }),
    ).resolves.toEqual({
      method: 'identity.enrollment.cancel',
      payload: { kind: 'cancelled', attemptId: 'enr_1' },
    });
    expect(requests).toEqual([{ attemptId: 'enr_1', signature: new Uint8Array(64).fill(9) }]);
  });

  it('rejects a malformed enrollment cancel without calling the enrollment owner', async () => {
    let cancels = 0;
    const handler = createIdentityCeremonyHandler({
      ...unusedCeremony(async () => ({ kind: 'rejected', reason: 'malformed' })),
      cancelEnrollment: async () => {
        cancels += 1;
        return { kind: 'none' };
      },
    });
    for (const payload of [
      { attemptId: 'enr_1', signature: Buffer.alloc(63, 9).toString('base64url') },
      { signature: Buffer.alloc(64, 9).toString('base64url') },
      { attemptId: 'x'.repeat(129), signature: Buffer.alloc(64, 9).toString('base64url') },
      'enr_1',
    ]) {
      await expect(handler({ method: 'identity.enrollment.cancel', payload })).resolves.toEqual({
        method: 'identity.enrollment.cancel',
        payload: { kind: 'rejected', reason: 'malformed' },
      });
    }
    expect(cancels).toBe(0);
  });

  it('rejects malformed authenticator recovery begin without calling its owner', async () => {
    let beginnings = 0;
    const handler = createIdentityCeremonyHandler({
      ...unusedCeremony(async () => ({ kind: 'rejected', reason: 'malformed' })),
      beginAuthenticatorRecovery: async () => {
        beginnings += 1;
        return { kind: 'rejected', reason: 'malformed' };
      },
    });
    await expect(
      handler({
        method: 'identity.authenticator.recovery.begin',
        payload: {
          humanId: 'human-1',
          attemptId: 'attempt-1',
          namedAuthenticatorId: 'authenticator-1',
          clientPublicKey: Buffer.alloc(31).toString('base64url'),
          replacementPassphrase: 'replacement-passphrase',
        },
      }),
    ).resolves.toEqual({
      method: 'identity.authenticator.recovery.begin',
      payload: { kind: 'rejected', reason: 'malformed' },
    });
    expect(beginnings).toBe(0);
  });

  it('rejects authenticator recovery whose human ID contains a control character', async () => {
    let recoveries = 0;
    const handler = createIdentityCeremonyHandler(
      unusedCeremony(async () => {
        recoveries += 1;
        throw new TypeError(
          'human ID must be a nonempty printable value of at most 128 characters',
        );
      }),
    );
    const recovered = await handler({
      method: 'identity.authenticator.recover',
      payload: wellFormedRecoverPayload('human\n1'),
    });
    expect(recovered).toEqual({
      method: 'identity.authenticator.recover',
      payload: { kind: 'rejected', reason: 'malformed' },
    });
    expect(JSON.stringify(recovered)).not.toContain(
      'human ID must be a nonempty printable value of at most 128 characters',
    );
    expect(recoveries).toBe(0);
  });

  it('maps authenticator recovery owner failure to a ceremony payload', async () => {
    const handler = createIdentityCeremonyHandler(
      unusedCeremony(async () => {
        throw new TypeError('authenticator recovery versions are stale');
      }),
    );
    const recovered = await handler({
      method: 'identity.authenticator.recover',
      payload: wellFormedRecoverPayload('human-1'),
    });
    expect(recovered).toEqual({
      method: 'identity.authenticator.recover',
      payload: { kind: 'dependency-failure' },
    });
    expect(JSON.stringify(recovered)).not.toContain('authenticator recovery versions are stale');
  });
});
