import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { commitEnrollmentHuman } from '@stendar/control/identity/assembly';
import { humanId } from '@stendar/control/identity';
import { decisionReference } from '@stendar/control/identity/credentials/assembly';
import {
  RECOVERY_CODE_SET_INVALIDATE_OPERATION,
  recoveryCodeSetInvalidationMaterial,
  RECOVERY_CODE_SET_REPLACE_OPERATION,
} from '@stendar/control/identity/recovery/assembly';
import {
  CHALLENGE_BEGIN_METHOD,
  SESSION_END_METHOD,
  SESSION_LIFETIME_OPERATION,
  SESSION_USE_METHOD,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
  type HumanSession,
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  createClientProtocolAuthorizationHeader,
  createClientProtocolClient,
  type ClientProtocolCredential,
} from '@stendar/client-protocol';
import {
  monotonicEpoch,
  type PassphraseDerivationResource,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { exportSignedAuditLines } from '../../../../control/tests/support/audit-chain.js';
import {
  startTlsLocalIpcTestListener,
  type TlsLocalIpcTestListener,
} from '../fixtures/redesign/tls-local-ipc-listener.js';
import {
  AUDIT_READ_SCOPE,
  AUDIT_VERIFY_SCOPE,
  makeAuditReadOperation,
  makeAuditVerifyOperation,
} from '@stendar/control/audit/assembly';
import type { AuditService } from '@stendar/control/audit';
import {
  assembleM2CredentialScopes,
  createIdentityGovernanceSurface,
  identityGovernancePersistenceStatements,
} from '../../src/composition/identity-governance-operations.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import { matching } from '../../../../tests/matchers.js';
import {
  ownerDecidesEveryGrant,
  recordFixtureOwner,
} from '../../../../control/tests/support/owner-decision.js';
import { withClockCheckpoint } from '../../../../tests/fixtures/clock-checkpoint-access.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 8, 23);
const runtime = 'runtime-1';
const issuedAt = '2026-09-23T00:00:00.000Z';

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const digest = (payload: Uint8Array): string => createHash('sha256').update(payload).digest('hex');

const wellFormedRecoverPayload = (human: string) => ({
  humanId: human,
  namedAuthenticatorId: 'authenticator-1',
  attemptId: 'attempt-1',
  expectedCredentialVersion: 1,
  expectedRevocationVersion: 0,
  clientPublicKey: Buffer.alloc(32, 3).toString('base64url'),
  signature: Buffer.alloc(64, 5).toString('base64url'),
  code: '0'.repeat(20),
  replacementPassphrase: 'abcdefghijklmno',
});

const proofFor = (input: {
  readonly privateKey: KeyObject;
  readonly session: { readonly runtimeInstanceId: string; readonly sessionId: string };
  readonly methodId: string;
  readonly payload: Uint8Array;
  readonly requestId: string;
}): SessionProof => {
  const fields = {
    runtimeInstanceId: input.session.runtimeInstanceId,
    sessionId: input.session.sessionId,
    use: { kind: 'method' as const, methodId: input.methodId },
    payloadDigest: digest(input.payload),
    requestId: input.requestId,
    clientTimestamp: issuedAt,
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), input.privateKey) };
};

const credentialFor = (proof: SessionProof): ClientProtocolCredential => ({
  kind: 'human-session-proof',
  sessionId: proof.sessionId,
  signature: Buffer.from(proof.signature).toString('base64url'),
  transcript: {
    revision: 'human-session-transcript.v1',
    runtimeInstanceId: proof.runtimeInstanceId,
    sessionId: proof.sessionId,
    method: proof.use.kind === 'method' ? proof.use.methodId : SESSION_USE_METHOD,
    payloadDigest: proof.payloadDigest,
    requestId: proof.requestId,
    timestamp: proof.clientTimestamp,
  },
});

const trace = (requestId: string) =>
  TraceCorrelationSchema.parse({
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: `trace_${requestId}`,
    requestId,
  });

const humanContext = (session: HumanSession): VerifiedPrincipalContext =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: session.humanId,
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: session.runtimeInstanceId,
    sessionId: session.sessionId,
    authenticatedAt: session.authenticatedAt,
    authorityEpoch: session.authorityEpoch,
    workspaceId: 'default',
    scopes: [...session.scopes],
  });

type Surface = Effect.Success<ReturnType<typeof createIdentityGovernanceSurface>>;

const withSurface = async <A>(
  run: (input: {
    readonly surface: Surface;
    readonly setClock: (milliseconds: number) => void;
    readonly openReplacement: () => Promise<Surface>;
    readonly countAttempts: () => Promise<number>;
    readonly queryRows: (
      sql: string,
      parameters?: readonly unknown[],
    ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
    readonly exportSignedAudit: (scope: string) => ReturnType<typeof exportSignedAuditLines>;
  }) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-identity-operations-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  let wallClockMilliseconds = start;
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('identity-operations-epoch')),
    monotonicNow: () => Effect.succeed(wallClockMilliseconds),
    wallClockNow: () => Effect.succeed(wallClockMilliseconds),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds,
        monotonicMilliseconds: wallClockMilliseconds,
        monotonicEpoch: monotonicEpoch('identity-operations-epoch'),
        status: 'trusted' as const,
        lastTrustedWallClockMilliseconds: wallClockMilliseconds,
      }),
  };
  const derivation: PassphraseDerivationResource = {
    derive: ({ normalizedSecret, salt }) =>
      Effect.succeed({
        kind: 'derived' as const,
        verifier: new Uint8Array(
          createHash('sha256').update(normalizedSecret).update(salt).digest(),
        ),
      }),
  };
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        const access = withClockCheckpoint(clock, {
          queryRows: (
            context: Parameters<typeof commitEnrollmentHuman>[0],
            sql: string,
            parameters?: readonly unknown[],
          ) => resource.readTransaction(context).queryRows(sql, parameters),
          execute: (
            context: Parameters<typeof commitEnrollmentHuman>[0],
            sql: string,
            parameters?: readonly unknown[],
          ) => resource.writeTransaction(context).execute(sql, parameters),
        });
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const statement of identityGovernancePersistenceStatements) {
              resource.writeTransaction(context).execute(statement);
            }
            commitEnrollmentHuman(context, {
              access,
              human: { id: humanId('human-1'), displayName: 'Avery', createdAt: issuedAt },
            });
            recordFixtureOwner(context, { access, ownerId: humanId('human-1') });
          }),
        );
        const admission = yield* acquireAuthenticationAdmissionController();
        yield* commitEnrolledPassphrase({
          resource,
          access,
          derivation,
          humanId: humanId('human-1'),
          secret,
        });
        const input = {
          resource,
          access,
          derivation,
          clock,
          admission,
          runtimeInstanceId: runtime,
          admissionEpoch: { epoch: 1, instanceId: runtime },
          grantAuthorization: ownerDecidesEveryGrant,
          prepareEvidenceSigningLineage: async () => ({
            keyId: 'a'.repeat(64),
            purpose: 'evidence-signing' as const,
            generation: 1 as const,
            createdAt: new Date(wallClockMilliseconds).toISOString(),
            publicKeyPem:
              '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n-----END PUBLIC KEY-----\n',
          }),
        };
        const surface = yield* createIdentityGovernanceSurface(input);
        const replacement = yield* createIdentityGovernanceSurface(input);
        return yield* Effect.promise(() =>
          run({
            surface,
            setClock: (milliseconds) => {
              wallClockMilliseconds = milliseconds;
            },
            openReplacement: async () => replacement,
            exportSignedAudit: (scope) =>
              exportSignedAuditLines({ resource, access, stateDirectory: directory, scope }),
            queryRows: (sql, parameters) =>
              Effect.runPromise(
                resource.read((context) =>
                  Effect.sync(() => resource.readTransaction(context).queryRows(sql, parameters)),
                ),
              ),
            countAttempts: () =>
              Effect.runPromise(
                resource.read((context) =>
                  Effect.sync(() => {
                    const row = resource
                      .readTransaction(context)
                      .queryRows(
                        'SELECT COUNT(*) AS count FROM stendar_identity_enrollment_attempts',
                      )[0];
                    return Number(row?.count ?? 0);
                  }),
                ),
              ),
          }),
        );
      }),
    ),
  );
};

const referenceFor = (surface: Surface, operationId: string) => {
  const operation = surface.registry.snapshot.operations.find(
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

const dispatch = async (
  surface: Surface,
  principal: VerifiedPrincipalContext,
  operationId: string,
  input: unknown,
) =>
  Effect.runPromise(
    surface.dispatcher.dispatch({
      principal,
      operation: referenceFor(surface, operationId),
      input,
      trace: trace(operationId),
    }),
  );

const authenticate = async (surface: Surface) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const clientPublicKey = rawPublicKey(publicKey);
  const begun = await Effect.runPromise(
    surface.sessions.beginAuthentication({ humanId: humanId('human-1'), clientPublicKey }),
  );
  if (begun.kind !== 'challenge')
    throw new Error(`expected authentication challenge ${JSON.stringify(begun)}`);
  const completed = await Effect.runPromise(
    surface.sessions.completeAuthentication({
      challengeId: begun.challengeId,
      passphrase: secret,
      signature: signBytes(
        authenticationChallengeSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          humanId: 'human-1',
          admissionEpoch: 1,
          runtimeInstanceId: runtime,
        }),
        privateKey,
      ),
    }),
  );
  if (completed.kind !== 'authenticated')
    throw new Error(`expected session ${JSON.stringify(completed)}`);
  return { privateKey, clientPublicKey, session: completed.session };
};

const issue = async (
  surface: Surface,
  displayName: string,
  scopes: readonly string[] = [],
  osAccount?: { readonly uid: number; readonly name: string },
) => {
  const issued = await Effect.runPromise(
    surface.sessions.resource.write((context) =>
      Effect.sync(() =>
        surface.credentials.issueCredential(context, {
          kind: 'agent',
          displayName,
          decidingHumanId: humanId('human-1'),
          decisionReference: decisionReference('decision-1'),
          scopes,
          issuedAt,
          ...(osAccount === undefined ? {} : { osAccount }),
        }),
      ),
    ),
  );
  if (issued.kind !== 'issued') {
    throw new Error(`expected issued credential ${issued.reason}`);
  }
  return { ...issued, secret: issued.secret.reveal() };
};

const principalFor = (issued: Awaited<ReturnType<typeof issue>>): VerifiedPrincipalContext =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: issued.principal.id,
    principalKind: 'agent',
    credentialId: issued.credential.id,
    expiresAt: issued.credential.expiresAt,
    revocationVersion: issued.credential.revocationVersion,
    workspaceId: 'default',
    scopes: [...issued.credential.scopes],
  });

const freshChallenge = async (input: {
  readonly surface: Surface;
  readonly privateKey: KeyObject;
  readonly session: HumanSession;
  readonly requestId: string;
  readonly operation: string;
  readonly materialVersions: Readonly<Record<string, number>>;
}) => {
  const operation = input.operation;
  const materialVersions = input.materialVersions;
  const payload = canonicalJsonBytes({ materialVersions, operation });
  const proof = proofFor({
    privateKey: input.privateKey,
    session: input.session,
    methodId: CHALLENGE_BEGIN_METHOD,
    payload,
    requestId: input.requestId,
  });
  const begun = await Effect.runPromise(
    input.surface.sessions.beginChallenge({
      proof,
      payload,
      operation,
      materialVersions,
    }),
  );
  if (begun.kind !== 'challenge')
    throw new Error(`expected decision challenge ${JSON.stringify(begun)}`);
  return {
    challengeId: begun.challengeId,
    signature: Buffer.from(
      signBytes(
        decisionChallengeSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          operation,
          materialVersions,
          humanId: input.session.humanId,
          admissionEpoch: input.session.admissionEpoch,
          runtimeInstanceId: input.session.runtimeInstanceId,
        }),
        input.privateKey,
      ),
    ).toString('base64url'),
  };
};

const decisionChallenge = (input: {
  readonly surface: Surface;
  readonly privateKey: KeyObject;
  readonly session: HumanSession;
  readonly requestId: string;
  readonly expectedVersion: number;
}) =>
  freshChallenge({
    ...input,
    operation: RECOVERY_CODE_SET_REPLACE_OPERATION,
    materialVersions: { expectedVersion: input.expectedVersion },
  });

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const withCeremonyListener = async (
  surface: Surface,
  run: (listener: TlsLocalIpcTestListener) => Promise<void>,
) => {
  const bootstrap = HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: 'human-1',
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: runtime,
    sessionId: 'session-bootstrap',
    authenticatedAt: issuedAt,
    authorityEpoch: 1,
    workspaceId: 'default',
    scopes: [],
  });
  const listener = await startTlsLocalIpcTestListener({
    authenticate: (credential, request) =>
      credential.kind === 'non-human-credential' &&
      credential.secret === 'ceremony-bootstrap' &&
      request.method.endsWith('/stendar/v1/ceremonies')
        ? bootstrap
        : surface.authenticate(credential, request),
    protocolMajor: 1,
    catalogRevision: 'catalog_2026_09_23',
    requestBytes: 8192,
    responseBytes: 8192,
    maximumWaitMs: 500,
    facilities: ['describe', 'invoke', 'query', 'recover', 'wait', 'ceremony'],
    ceremonyMethods: [...surface.ceremonyMethods],
    ceremony: async (request) => ({
      kind: 'ceremony-result' as const,
      method: request.method,
      payload: (await surface.ceremony(request)).payload,
    }),
    describe: () => undefined,
    invocationExecutionShape: () => undefined,
    invocationOutcome: () => ({ kind: 'succeeded' as const }),
    invoke: async () => {
      throw new Error('invoke is not a ceremony');
    },
    query: async () => {
      throw new Error('query is not a ceremony');
    },
    recover: async () => {
      throw new Error('recover is not authenticator recovery');
    },
    wait: async () => {
      throw new Error('wait is not a ceremony');
    },
    requestTimeoutMs: 5000,
    handlerDeadlineMs: 10000,
    maximumRequestsPerWindow: 40,
    rateLimitWindowMs: 1000,
  });
  try {
    await run(listener);
  } finally {
    await listener.close();
  }
};

const mintListenerSession = async (listener: TlsLocalIpcTestListener) => {
  const ceremonyClient = createClientProtocolClient({
    protocolMajor: 1,
    transport: listener.transport({ kind: 'non-human-credential', secret: 'ceremony-bootstrap' }),
  });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const begun = await ceremonyClient.ceremony({
    method: 'identity.authentication.begin',
    payload: {
      humanId: 'human-1',
      clientPublicKey: Buffer.from(rawPublicKey(publicKey)).toString('base64url'),
    },
  });
  if (
    begun.payload === null ||
    typeof begun.payload !== 'object' ||
    !('kind' in begun.payload) ||
    begun.payload.kind !== 'challenge' ||
    !('challengeId' in begun.payload) ||
    typeof begun.payload.challengeId !== 'string' ||
    !('challenge' in begun.payload) ||
    typeof begun.payload.challenge !== 'string'
  ) {
    throw new Error('expected authentication challenge');
  }
  const completed = await ceremonyClient.ceremony({
    method: 'identity.authentication.complete',
    payload: {
      challengeId: begun.payload.challengeId,
      passphrase: secret,
      signature: Buffer.from(
        signBytes(
          authenticationChallengeSigningBytes({
            challengeId: begun.payload.challengeId,
            challenge: Buffer.from(begun.payload.challenge, 'base64url'),
            humanId: 'human-1',
            admissionEpoch: 1,
            runtimeInstanceId: runtime,
          }),
          privateKey,
        ),
      ).toString('base64url'),
    },
  });
  if (JSON.stringify(completed).includes(secret)) {
    throw new Error('authentication ceremony echoed the passphrase');
  }
  if (
    completed.payload === null ||
    typeof completed.payload !== 'object' ||
    !('sessionId' in completed.payload) ||
    typeof completed.payload.sessionId !== 'string' ||
    !('runtimeInstanceId' in completed.payload) ||
    typeof completed.payload.runtimeInstanceId !== 'string'
  ) {
    throw new Error('expected authenticated session');
  }
  return {
    privateKey,
    session: {
      sessionId: completed.payload.sessionId,
      runtimeInstanceId: completed.payload.runtimeInstanceId,
    },
  };
};

describe('identity and governance operations', () => {
  it('assembles the closed credential scope set from the published audit contracts', () => {
    const service = {} as AuditService;
    const read = makeAuditReadOperation({
      cursorKey: Buffer.alloc(32, 1),
      now: () => 0,
      service,
    });
    const verify = makeAuditVerifyOperation({ service });
    expect(read.contract.access.requiredScopes).toEqual([AUDIT_READ_SCOPE]);
    expect(verify.contract.access.requiredScopes).toEqual([AUDIT_VERIFY_SCOPE]);
    expect(assembleM2CredentialScopes()).toEqual(['audit:read', 'audit:verify']);
  });

  it('revokes through the dispatcher and keeps a foreign credential usable', async () => {
    await withSurface(async ({ surface, queryRows }) => {
      const session = await authenticate(surface);
      const human = humanContext(session.session);
      const first = await issue(surface, 'First agent');
      const second = await issue(surface, 'Second agent');
      const third = await issue(surface, 'Third agent');
      const revoked = await dispatch(surface, human, 'identity.credential.revoke', {
        credentialId: first.credential.id,
      });
      expect(revoked).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'revoked', credentialId: first.credential.id },
      });
      const verify = (secretValue: string) =>
        Effect.runPromise(
          surface.sessions.resource.read((context) =>
            Effect.sync(() =>
              surface.credentials.verifyCredential(context, { secret: secretValue, now: issuedAt }),
            ),
          ),
        );
      expect(await verify(first.secret)).toEqual({ kind: 'rejected' });
      const again = await dispatch(surface, human, 'identity.credential.revoke', {
        credentialId: first.credential.id,
      });
      expect(again).toMatchObject({
        kind: 'normalized-result',
        output: {
          kind: 'revoked',
          revocationVersion:
            revoked.kind === 'normalized-result' &&
            typeof revoked.output === 'object' &&
            revoked.output !== null &&
            'revocationVersion' in revoked.output
              ? revoked.output.revocationVersion
              : undefined,
        },
      });
      const revokedAudit = await queryRows(
        'SELECT event_type, evidence_json FROM stendar_audit_records WHERE event_type = ?',
        ['identity.credential.revoked'],
      );
      expect(
        revokedAudit.map(
          (row): Record<string, unknown> => ({
            eventType: row.event_type,
            evidence: JSON.parse(String(row.evidence_json)),
          }),
        ),
      ).toEqual([
        {
          eventType: 'identity.credential.revoked',
          evidence: {
            credentialId: first.credential.id,
            revocationVersion: 2,
            stendarAttribution: {
              actorId: 'human-1',
              subjectCredentialIds: [first.credential.id],
            },
          },
        },
      ]);
      const self = await dispatch(surface, principalFor(second), 'identity.credential.revoke', {
        credentialId: second.credential.id,
      });
      expect(self).toMatchObject({ kind: 'normalized-result', output: { kind: 'revoked' } });
      expect(await verify(second.secret)).toEqual({ kind: 'rejected' });
      const foreign = await dispatch(surface, principalFor(third), 'identity.credential.revoke', {
        credentialId: second.credential.id,
      });
      expect(foreign).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'rejected', reason: 'forbidden' },
      });
      expect((await verify(third.secret)).kind).toBe('verified');
      await expect(issue(surface, 'Closed agent', ['books.read'])).rejects.toThrow(
        'expected issued credential scope',
      );
      const empty = await issue(surface, 'Empty agent', []);
      expect(empty.credential.scopes).toEqual([]);
    });
  });

  it('admits an agent credential only from the OS account it was issued for and audits a refusal with the connecting account', async () => {
    await withSurface(async ({ surface, queryRows }) => {
      const issued = await issue(surface, 'Account agent', [], { uid: 1001, name: 'agent-one' });
      const present = (uid: number) =>
        surface.authenticate(
          { kind: 'non-human-credential', secret: issued.secret },
          {
            method: 'invoke',
            payloadDigest: '',
            payload: new Uint8Array(),
            requestId: undefined,
            peer: { kind: 'account', uid },
          },
        );
      await expect(present(1001)).resolves.toMatchObject({
        kind: 'non-human-credential',
        credentialId: issued.credential.id,
        osAccountUid: 1001,
      });
      await expect(present(1002)).resolves.toBeUndefined();
      const refused = await queryRows(
        'SELECT event_type, evidence_json FROM stendar_audit_records WHERE event_type = ?',
        ['identity.credential.account-refused'],
      );
      expect(refused.map((row): unknown => JSON.parse(String(row.evidence_json)))).toEqual([
        {
          credentialId: issued.credential.id,
          issuedForUid: 1001,
          connectingUid: 1002,
          stendarAttribution: {
            actorId: issued.principal.id,
            subjectCredentialIds: [issued.credential.id],
          },
        },
      ]);
    });
  });

  it('accepts an agent credential until it expires', async () => {
    await withSurface(async ({ surface, setClock }) => {
      const issued = await issue(surface, 'Expiring agent', [], { uid: 1001, name: 'agent-one' });
      const present = () =>
        surface.authenticate(
          { kind: 'non-human-credential', secret: issued.secret },
          {
            method: 'invoke',
            payloadDigest: '',
            payload: new Uint8Array(),
            requestId: undefined,
            peer: { kind: 'account', uid: 1001 },
          },
        );
      const expiresAt = Date.parse(issued.credential.expiresAt);
      setClock(expiresAt - 1);
      await expect(present()).resolves.toMatchObject({ credentialId: issued.credential.id });

      const presented = await Effect.runPromise(
        surface.sessions.resource.write(() =>
          Effect.sync(() => {
            const waiting = present();
            setClock(expiresAt);
            return { waiting };
          }),
        ),
      );

      await expect(presented.waiting).resolves.toBeUndefined();
      await expect(present()).resolves.toBeUndefined();
    });
  });

  it('records a revocation and an account refusal that waited for the database at the time of their own transaction', async () => {
    await withSurface(async ({ surface, setClock, queryRows }) => {
      const session = await authenticate(surface);
      const issued = await issue(surface, 'Waiting agent', [], { uid: 1001, name: 'agent-one' });
      const afterWaiting = async (operation: () => Promise<unknown>, milliseconds: number) => {
        const { waiting } = await Effect.runPromise(
          surface.sessions.resource.write(() =>
            Effect.sync(() => {
              const waiting = operation();
              setClock(milliseconds);
              return { waiting };
            }),
          ),
        );
        await waiting;
      };
      await afterWaiting(
        () =>
          surface.authenticate(
            { kind: 'non-human-credential', secret: issued.secret },
            {
              method: 'invoke',
              payloadDigest: '',
              payload: new Uint8Array(),
              requestId: undefined,
              peer: { kind: 'account', uid: 1002 },
            },
          ),
        start + 1_000,
      );
      await afterWaiting(
        () =>
          dispatch(surface, humanContext(session.session), 'identity.credential.revoke', {
            credentialId: issued.credential.id,
          }),
        start + 2_000,
      );

      const recorded = await queryRows(
        'SELECT event_type, recorded_at FROM stendar_audit_records WHERE event_type IN (?, ?) ORDER BY recorded_at',
        ['identity.credential.account-refused', 'identity.credential.revoked'],
      );
      expect(
        recorded.map((row) => [row.event_type, Date.parse(String(row.recorded_at)) - start]),
      ).toEqual([
        ['identity.credential.account-refused', 1_000],
        ['identity.credential.revoked', 2_000],
      ]);
    });
  });

  it('names the revoking principal and revoked credential of a new revoke record in the signed default export', async () => {
    await withSurface(async ({ surface, exportSignedAudit }) => {
      const session = await authenticate(surface);
      const issued = await issue(surface, 'Revoked agent');
      const revoked = await dispatch(
        surface,
        humanContext(session.session),
        'identity.credential.revoke',
        { credentialId: issued.credential.id },
      );
      expect(revoked).toMatchObject({ output: { kind: 'revoked' } });

      const revokeLines = (await exportSignedAudit('default')).filter(
        (line) => line.eventType === 'identity.credential.revoked',
      );

      expect(revokeLines).toEqual([
        matching.objectContaining({
          evidence: matching.objectContaining({
            stendarAttribution: {
              actorId: 'human-1',
              subjectCredentialIds: [issued.credential.id],
            },
          }),
        }),
      ]);
    });
  });

  it('replaces recovery codes only with a fresh challenge and lists without secrets', async () => {
    await withSurface(async ({ surface }) => {
      const session = await authenticate(surface);
      const human = humanContext(session.session);
      const planted = 'ABCD-EFGH-JKMN-PQRS-TVWX';
      const unchanged = await dispatch(surface, human, 'identity.recovery-codes.replace', {
        expectedVersion: 0,
      });
      expect(unchanged).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'authentication_required' },
      });
      const before = await dispatch(surface, human, 'identity.self.read', {});
      expect(before).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'self', recoveryCodeCount: 0 },
      });
      const stale = await dispatch(surface, human, 'identity.recovery-codes.replace', {
        expectedVersion: 5,
        challengeId: 'hch_0123456789abcdef0123456789abcdef',
        signature: Buffer.alloc(64).toString('base64url'),
      });
      expect(stale).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'authentication_required' },
      });
      expect(await dispatch(surface, human, 'identity.self.read', {})).toMatchObject({
        output: { recoveryCodeCount: 0 },
      });
      const challenge = await decisionChallenge({
        surface,
        privateKey: session.privateKey,
        session: session.session,
        requestId: 'replace-1',
        expectedVersion: 0,
      });
      const replaced = await dispatch(surface, human, 'identity.recovery-codes.replace', {
        expectedVersion: 0,
        challengeId: challenge.challengeId,
        signature: challenge.signature,
      });
      expect(replaced).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'recovery-codes-replaced', count: 8 },
      });
      const codes =
        replaced.kind === 'normalized-result' &&
        typeof replaced.output === 'object' &&
        replaced.output !== null &&
        'codes' in replaced.output &&
        Array.isArray(replaced.output.codes)
          ? replaced.output.codes
          : [];
      expect(codes).toHaveLength(8);
      expect(await dispatch(surface, human, 'identity.self.read', {})).toMatchObject({
        output: { recoveryCodeCount: 8 },
      });
      const listed = await dispatch(surface, human, 'identity.credentials.list', {});
      expect(listed.kind).toBe('normalized-result');
      expect(JSON.stringify(listed)).not.toContain('verifier');
      expect(JSON.stringify(listed)).not.toContain('stendar_credential_');
      await issue(surface, planted);
      const disclosed = await dispatch(surface, human, 'identity.principals.list', {});
      expect(disclosed).toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });
      expect(JSON.stringify(disclosed)).not.toContain(planted);
    });
  });

  it('invalidates recovery codes only with a fresh challenge', async () => {
    await withSurface(async ({ surface, queryRows }) => {
      const session = await authenticate(surface);
      const human = humanContext(session.session);
      const absent = await dispatch(surface, human, 'identity.recovery-codes.invalidate', {
        setId: 'rcs_0123456789abcdef0123456789abcdef',
        version: 1,
      });
      expect(absent).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'authentication_required' },
      });
      const created = await decisionChallenge({
        surface,
        privateKey: session.privateKey,
        session: session.session,
        requestId: 'invalidate-create',
        expectedVersion: 0,
      });
      expect(
        await dispatch(surface, human, 'identity.recovery-codes.replace', {
          expectedVersion: 0,
          challengeId: created.challengeId,
          signature: created.signature,
        }),
      ).toMatchObject({ output: { kind: 'recovery-codes-replaced', count: 8 } });
      const activeRow = (
        await queryRows(
          'SELECT id, version FROM stendar_identity_recovery_code_sets WHERE human_id = ? AND invalidated = 0',
          ['human-1'],
        )
      )[0];
      const active = { setId: String(activeRow?.id), version: Number(activeRow?.version) };
      const withheld = await dispatch(surface, human, 'identity.recovery-codes.invalidate', {
        setId: active.setId,
        version: active.version,
      });
      expect(withheld).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'authentication_required' },
      });
      expect(await dispatch(surface, human, 'identity.self.read', {})).toMatchObject({
        output: { recoveryCodeCount: 8 },
      });
      const challenge = await freshChallenge({
        surface,
        privateKey: session.privateKey,
        session: session.session,
        requestId: 'invalidate-1',
        operation: RECOVERY_CODE_SET_INVALIDATE_OPERATION,
        materialVersions: recoveryCodeSetInvalidationMaterial({
          setId: active.setId,
          version: active.version,
        }),
      });
      expect(
        await dispatch(surface, human, 'identity.recovery-codes.invalidate', {
          setId: active.setId,
          version: active.version,
          challengeId: challenge.challengeId,
          signature: challenge.signature,
        }),
      ).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'invalidated', setId: active.setId, version: active.version },
      });
      expect(await dispatch(surface, human, 'identity.self.read', {})).toMatchObject({
        output: { recoveryCodeCount: 0 },
      });
    });
  });

  it('changes session lifetime only with a fresh challenge', async () => {
    await withSurface(async ({ surface }) => {
      const session = await authenticate(surface);
      const human = humanContext(session.session);
      expect(await dispatch(surface, human, 'identity.session-lifetime.read', {})).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'lifetime', minutes: 10, version: 0 },
      });
      const withheld = await dispatch(surface, human, 'identity.session-lifetime.change', {
        lifetimeMinutes: 30,
        expectedVersion: 0,
      });
      expect(withheld).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'authentication_required' },
      });
      expect(await dispatch(surface, human, 'identity.session-lifetime.read', {})).toMatchObject({
        output: { minutes: 10, version: 0 },
      });
      const challenge = await freshChallenge({
        surface,
        privateKey: session.privateKey,
        session: session.session,
        requestId: 'lifetime-1',
        operation: SESSION_LIFETIME_OPERATION,
        materialVersions: { lifetimeMinutes: 30, version: 0 },
      });
      expect(
        await dispatch(surface, human, 'identity.session-lifetime.change', {
          lifetimeMinutes: 30,
          expectedVersion: 0,
          challengeId: challenge.challengeId,
          signature: challenge.signature,
        }),
      ).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'changed', minutes: 30, version: 1 },
      });
      expect(await dispatch(surface, human, 'identity.session-lifetime.read', {})).toMatchObject({
        output: { kind: 'lifetime', minutes: 30, version: 1 },
      });
    });
  });

  it('lists acknowledgments for the session human only', async () => {
    await withSurface(async ({ surface }) => {
      const session = await authenticate(surface);
      const human = humanContext(session.session);
      expect(await dispatch(surface, human, 'governance.acknowledgments.list', {})).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'acknowledgments', acknowledgments: [] },
      });
      await Effect.runPromise(
        surface.sessions.resource.write((context) =>
          Effect.sync(() => {
            const acknowledgment = {
              recordedAt: issuedAt,
              subject: {
                kind: 'setup_authority_disclosure' as const,
                explanationTextRevision: 'authority-explanation.v1',
              },
            };
            surface.records.recordAcknowledgment(context, {
              ...acknowledgment,
              id: 'ack-human-1',
              humanId: 'human-1',
            });
            surface.records.recordAcknowledgment(context, {
              ...acknowledgment,
              id: 'ack-human-2',
              humanId: 'human-2',
            });
          }),
        ),
      );
      const listed = await dispatch(surface, human, 'governance.acknowledgments.list', {});
      expect(listed).toMatchObject({
        kind: 'normalized-result',
        output: {
          kind: 'acknowledgments',
          acknowledgments: [{ id: 'ack-human-1', kind: 'setup_authority_disclosure' }],
        },
      });
      expect(JSON.stringify(listed)).not.toContain('ack-human-2');
      expect(JSON.stringify(listed)).not.toContain('verifier');
    });
  });

  it('returns no enrollment receipt when the attempt is absent', async () => {
    await withSurface(async ({ surface }) => {
      const signature = Buffer.alloc(64, 7).toString('base64url');
      const missing = await surface.ceremony({
        method: 'identity.enrollment.receipt',
        payload: { attemptId: 'missing-attempt', signature },
      });
      expect(missing.payload).toEqual({ kind: 'none' });
    });
  });

  it('cancels nothing when the enrollment attempt is absent', async () => {
    await withSurface(async ({ surface }) => {
      const signature = Buffer.alloc(64, 7).toString('base64url');
      const missing = await surface.ceremony({
        method: 'identity.enrollment.cancel',
        payload: { attemptId: 'missing-attempt', signature },
      });
      expect(missing.payload).toEqual({ kind: 'none' });
    });
  });

  it('reports dependency-failure when an enrollment cancel id is unusable', async () => {
    await withSurface(async ({ surface }) => {
      const signature = Buffer.alloc(64, 7).toString('base64url');
      const failed = await surface.ceremony({
        method: 'identity.enrollment.cancel',
        payload: { attemptId: 'bad\nid', signature },
      });
      expect(failed.payload).toEqual({ kind: 'dependency-failure' });
    });
  });

  it('reports dependency-failure when an enrollment receipt id is unusable', async () => {
    await withSurface(async ({ surface }) => {
      const signature = Buffer.alloc(64, 7).toString('base64url');
      const failed = await surface.ceremony({
        method: 'identity.enrollment.receipt',
        payload: { attemptId: 'bad\nid', signature },
      });
      expect(failed.payload).toEqual({ kind: 'dependency-failure' });
    });
  });

  it('reports dependency-failure when enrollment completion cannot name the attempt', async () => {
    await withSurface(async ({ surface }) => {
      const signature = Buffer.alloc(64, 7).toString('base64url');
      const failed = await surface.ceremony({
        method: 'identity.enrollment.complete',
        payload: {
          attemptId: 'bad\nid',
          signature,
          secret,
          routeChoice: 'decline',
          recoveryCodeChoice: 'decline',
        },
      });
      expect(failed.payload).toEqual({ kind: 'dependency-failure' });
    });
  });

  it('accepts the next request proof after listener authentication', async () => {
    await withSurface(async ({ surface }) => {
      await withCeremonyListener(surface, async (listener) => {
        const minted = await mintListenerSession(listener);
        const capabilitiesBody = Buffer.from('{}');
        const accepted = createClientProtocolClient({
          protocolMajor: 1,
          transport: listener.transport(
            credentialFor(
              proofFor({
                privateKey: minted.privateKey,
                session: minted.session,
                methodId: SESSION_USE_METHOD,
                payload: capabilitiesBody,
                requestId: 'capabilities-1',
              }),
            ),
          ),
        });
        await expect(accepted.capabilities()).resolves.toMatchObject({ kind: 'capabilities' });
      });
    });
  });

  it('rejects a capabilities proof with a bad signature', async () => {
    await withSurface(async ({ surface }) => {
      await withCeremonyListener(surface, async (listener) => {
        const minted = await mintListenerSession(listener);
        const capabilitiesBody = Buffer.from('{}');
        const badProof = proofFor({
          privateKey: minted.privateKey,
          session: minted.session,
          methodId: SESSION_USE_METHOD,
          payload: capabilitiesBody,
          requestId: 'capabilities-bad',
        });
        const rejected = createClientProtocolClient({
          protocolMajor: 1,
          transport: listener.transport(
            credentialFor({ ...badProof, signature: new Uint8Array(64) }),
          ),
        });
        await expect(rejected.capabilities()).rejects.toThrow(/authentication/i);
      });
    });
  });

  it('reads enrollment begin without creating an attempt', async () => {
    await withSurface(async ({ surface, countAttempts }) => {
      await withCeremonyListener(surface, async (listener) => {
        expect(await countAttempts()).toBe(0);
        const ceremonyClient = createClientProtocolClient({
          protocolMajor: 1,
          transport: listener.transport({
            kind: 'non-human-credential',
            secret: 'ceremony-bootstrap',
          }),
        });
        const enrollment = await ceremonyClient.ceremony({
          method: 'identity.enrollment.begin',
          payload: {},
        });
        expect(enrollment.payload).toMatchObject({ kind: 'initialized' });
        expect(await countAttempts()).toBe(0);
      });
    });
  });

  it('drops the session proof after session end', async () => {
    await withSurface(async ({ surface }) => {
      await withCeremonyListener(surface, async (listener) => {
        const minted = await mintListenerSession(listener);
        const endPayload = new Uint8Array([1, 2, 3]);
        const endProof = proofFor({
          privateKey: minted.privateKey,
          session: minted.session,
          methodId: SESSION_END_METHOD,
          payload: endPayload,
          requestId: 'end-1',
        });
        const endBody = JSON.stringify({
          method: 'identity.session.end',
          payload: {
            proof: {
              runtimeInstanceId: endProof.runtimeInstanceId,
              sessionId: endProof.sessionId,
              methodId: SESSION_END_METHOD,
              payloadDigest: endProof.payloadDigest,
              requestId: endProof.requestId,
              clientTimestamp: endProof.clientTimestamp,
              signature: Buffer.from(endProof.signature).toString('base64url'),
            },
            payload: Buffer.from(endPayload).toString('base64url'),
          },
        });
        const ended = await listener.fetch('/stendar/v1/ceremonies', {
          method: 'POST',
          headers: {
            authorization: createClientProtocolAuthorizationHeader(
              credentialFor(
                proofFor({
                  privateKey: minted.privateKey,
                  session: minted.session,
                  methodId: SESSION_USE_METHOD,
                  payload: Buffer.from(endBody),
                  requestId: 'end-auth',
                }),
              ),
            ),
            'content-type': 'application/json',
            'stendar-protocol-major': '1',
          },
          body: endBody,
        });
        expect(ended.status).toBe(200);
        const endedBody = (await ended.json()) as { readonly payload?: { readonly kind?: string } };
        expect(endedBody.payload).toMatchObject({ kind: 'ended' });
        const capabilitiesBody = Buffer.from('{}');
        expect(
          await surface.authenticate(
            credentialFor(
              proofFor({
                privateKey: minted.privateKey,
                session: minted.session,
                methodId: SESSION_USE_METHOD,
                payload: capabilitiesBody,
                requestId: 'capabilities-2',
              }),
            ),
            {
              method: 'POST /stendar/v1/capabilities',
              payloadDigest: digest(capabilitiesBody),
              payload: capabilitiesBody,
              requestId: 'capabilities-2',
            },
          ),
        ).toBeUndefined();
      });
    });
  });

  it('rejects a proof after the session service is replaced', async () => {
    await withSurface(async ({ surface, openReplacement }) => {
      const replacement = await openReplacement();
      const minted = await authenticate(surface);
      const capabilitiesBody = Buffer.from('{}');
      expect(
        await replacement.authenticate(
          credentialFor(
            proofFor({
              privateKey: minted.privateKey,
              session: minted.session,
              methodId: SESSION_USE_METHOD,
              payload: capabilitiesBody,
              requestId: 'replacement-1',
            }),
          ),
          {
            method: 'POST /stendar/v1/capabilities',
            payloadDigest: digest(capabilitiesBody),
            payload: capabilitiesBody,
            requestId: 'replacement-1',
          },
        ),
      ).toBeUndefined();
    });
  });

  it('does not echo authenticator recovery input on the unauthenticated ceremony', async () => {
    await withSurface(async ({ surface }) => {
      await withCeremonyListener(surface, async (listener) => {
        const planted = 'ABCD-EFGH-JKMN-PQRS-TVWX';
        const recover = await listener.fetch('/stendar/v1/ceremonies', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'stendar-protocol-major': '1' },
          body: JSON.stringify({
            method: 'identity.authenticator.recover',
            payload: { code: planted, replacementPassphrase: planted },
          }),
        });
        expect(recover.status).toBe(200);
        const recoverText = await recover.text();
        expect(recoverText).not.toContain(planted);
        expect(JSON.parse(recoverText)).toMatchObject({
          kind: 'ceremony-result',
          payload: { kind: 'rejected', reason: 'malformed' },
        });
      });
    });
  });

  it('rejects a well-formed authenticator recovery whose human ID contains a control character', async () => {
    await withSurface(async ({ surface }) => {
      const failed = await surface.ceremony({
        method: 'identity.authenticator.recover',
        payload: wellFormedRecoverPayload('human\n1'),
      });
      expect(failed).toEqual({
        method: 'identity.authenticator.recover',
        payload: { kind: 'rejected', reason: 'malformed' },
      });
      expect(JSON.stringify(failed)).not.toContain(
        'human ID must be a nonempty printable value of at most 128 characters',
      );
    });
  });

  it('requires authentication to end a session', async () => {
    await withSurface(async ({ surface }) => {
      await withCeremonyListener(surface, async (listener) => {
        const anonymousEnd = await listener.fetch('/stendar/v1/ceremonies', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'stendar-protocol-major': '1' },
          body: JSON.stringify({ method: 'identity.session.end', payload: {} }),
        });
        expect(anonymousEnd.status).toBe(401);
      });
    });
  });

  it('requires authentication to invoke an operation', async () => {
    await withSurface(async ({ surface }) => {
      await withCeremonyListener(surface, async (listener) => {
        const anonymousInvoke = await listener.fetch('/stendar/v1/invocations', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'stendar-protocol-major': '1' },
          body: JSON.stringify({}),
        });
        expect(anonymousInvoke.status).toBe(401);
      });
    });
  });
});
