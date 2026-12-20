import { ownerGrant } from '../../../../control/tests/support/owner-decision.js';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { readSync, writeSync } from 'node:fs';
import { Effect } from 'effect';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import { humanId } from '@stendar/control/identity';
import { createIdentityOwner } from '@stendar/control/identity/assembly';
import {
  CHALLENGE_BEGIN_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
  type HumanSession,
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  RECOVERY_CODE_SET_REPLACE_OPERATION,
  createRecoveryCodeOwner,
} from '@stendar/control/identity/recovery/assembly';
import {
  monotonicEpoch,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { openSqliteProductDatabase } from '../../src/adapters/sqlite-product-database.js';

const databasePath = process.argv[2];
if (databasePath === undefined || databasePath.length === 0)
  throw new Error('database path required');

const secret = 'abcdefghijklmno';
const runtime = 'runtime-recovery-crash';
const enrolledHuman = humanId('human-1');
const wallClockMilliseconds = Date.UTC(2026, 8, 23);

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const digest = (payload: Uint8Array): string => createHash('sha256').update(payload).digest('hex');

const proofFor = (input: {
  readonly privateKey: KeyObject;
  readonly session: HumanSession;
  readonly payload: Uint8Array;
  readonly requestId: string;
}): SessionProof => {
  const fields = {
    runtimeInstanceId: input.session.runtimeInstanceId,
    sessionId: input.session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: digest(input.payload),
    requestId: input.requestId,
    clientTimestamp: '2026-09-23T00:00:00.000Z',
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), input.privateKey) };
};

const clock: TrustedClockResource = {
  monotonicEpoch: () => Effect.succeed(monotonicEpoch('recovery-crash-epoch')),
  monotonicNow: () => Effect.succeed(wallClockMilliseconds),
  wallClockNow: () => Effect.succeed(wallClockMilliseconds),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () =>
    Effect.succeed({
      wallClockMilliseconds,
      monotonicMilliseconds: wallClockMilliseconds,
      monotonicEpoch: monotonicEpoch('recovery-crash-epoch'),
      status: 'trusted',
      lastTrustedWallClockMilliseconds: wallClockMilliseconds,
    }),
};

const derivation = {
  derive: ({
    normalizedSecret,
    salt,
  }: {
    readonly normalizedSecret: Uint8Array;
    readonly salt: Uint8Array;
  }) =>
    Effect.succeed({
      kind: 'derived' as const,
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
      if (resource.kind !== 'healthy') throw new Error('expected healthy database');
      const admission = yield* acquireAuthenticationAdmissionController();
      const access = {
        queryRows: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
          resource.readTransaction(context).queryRows(sql, parameters),
        execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
          resource.writeTransaction(context).execute(sql, parameters),
      };
      const identity = createIdentityOwner({ resource, access, derivation, clock, admission });
      const sessions = yield* acquireHumanSessions({
        resource,
        access,
        verifyPassphrase: identity.verifyPassphrase,
        clock,
        admissionEpoch: { epoch: 1, instanceId: runtime },
        permittedScopes: ['audit:read', 'audit:verify'],
        appendAudit: () => {
          throw new Error('this harness never changes the session lifetime');
        },
      });
      const persistence = makeAuditPersistence({ resource, access });
      const owner = createRecoveryCodeOwner({
        sessions,
        access,
        derivation,
        admission,
        clock,
        appendAudit: (context, record) => {
          appendAuditRecord(context, {
            persistence: {
              ...persistence,
              append: (auditContext, auditRecord, kind) => {
                const ordinal = persistence.append(auditContext, auditRecord, kind);
                writeSync(1, 'held\n');
                readSync(0, Buffer.alloc(1), 0, 1, null);
                return ordinal;
              },
            },
            record,
          });
        },
      });
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const clientPublicKey = rawPublicKey(publicKey);
      const begun = yield* sessions.beginAuthentication({
        humanId: enrolledHuman,
        clientPublicKey,
      });
      if (begun.kind !== 'challenge')
        throw new Error(`expected authentication challenge ${JSON.stringify(begun)}`);
      const completed = yield* sessions.completeAuthentication({
        challengeId: begun.challengeId,
        passphrase: secret,
        signature: signBytes(
          authenticationChallengeSigningBytes({
            challengeId: begun.challengeId,
            challenge: begun.challenge,
            humanId: enrolledHuman,
            admissionEpoch: 1,
            runtimeInstanceId: runtime,
          }),
          privateKey,
        ),
      });
      if (completed.kind !== 'authenticated')
        throw new Error(`expected session ${JSON.stringify(completed)}`);
      const materialVersions = { expectedVersion: 1 };
      const payload = canonicalJsonBytes({
        materialVersions,
        operation: RECOVERY_CODE_SET_REPLACE_OPERATION,
      });
      const proof = proofFor({
        privateKey,
        session: completed.session,
        payload,
        requestId: 'crash-replace',
      });
      const challenge = yield* sessions.beginChallenge({
        proof,
        payload,
        operation: RECOVERY_CODE_SET_REPLACE_OPERATION,
        materialVersions,
      });
      if (challenge.kind !== 'challenge')
        throw new Error(`expected decision challenge ${JSON.stringify(challenge)}`);
      const replaced = yield* owner.replaceRecoveryCodeSet({
        grant: ownerGrant('human-1', 'fixture.grant'),
        humanId: enrolledHuman,
        sessionId: completed.session.sessionId,
        expectedVersion: 1,
        challengeId: challenge.challengeId,
        signature: signBytes(
          decisionChallengeSigningBytes({
            challengeId: challenge.challengeId,
            challenge: challenge.challenge,
            operation: RECOVERY_CODE_SET_REPLACE_OPERATION,
            materialVersions,
            humanId: completed.session.humanId,
            admissionEpoch: completed.session.admissionEpoch,
            runtimeInstanceId: completed.session.runtimeInstanceId,
          }),
          privateKey,
        ),
      });
      if (replaced.kind !== 'replaced')
        throw new Error(`expected held replacement ${replaced.kind}`);
    }),
  ),
);
