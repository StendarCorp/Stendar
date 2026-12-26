import { ownerGrant } from '../../../../control/tests/support/owner-decision.js';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { readSync, writeSync } from 'node:fs';
import { Effect } from 'effect';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import { ROUTE_REPLACE_OPERATION, routeMutationMaterial } from '@stendar/control/authority';
import {
  runRouteChange,
  type AuthorityPersistenceAccess,
} from '@stendar/control/authority/assembly';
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
  monotonicEpoch,
  type PassphraseDerivationResource,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { openSqliteProductDatabase } from '../../src/adapters/sqlite-product-database.js';
import { withClockCheckpoint } from '../../../../tests/fixtures/clock-checkpoint-access.js';

const databasePath = process.argv[2];
if (databasePath === undefined || databasePath.length === 0) {
  throw new Error('database path required');
}

const secret = 'abcdefghijklmno';
const runtime = 'runtime-authority';
const wallClockMilliseconds = Date.UTC(2026, 8, 23);
const enrolledHuman = humanId('human-1');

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
  monotonicEpoch: () => Effect.succeed(monotonicEpoch('authority-test-epoch')),
  monotonicNow: () => Effect.succeed(wallClockMilliseconds),
  wallClockNow: () => Effect.succeed(wallClockMilliseconds),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () =>
    Effect.succeed({
      wallClockMilliseconds,
      monotonicMilliseconds: wallClockMilliseconds,
      monotonicEpoch: monotonicEpoch('authority-test-epoch'),
      status: 'trusted',
      lastTrustedWallClockMilliseconds: wallClockMilliseconds,
    }),
};

const derivation: PassphraseDerivationResource = {
  derive: ({ normalizedSecret, salt }) =>
    Effect.succeed({
      kind: 'derived',
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

const holdOpenTransaction = (): void => {
  writeSync(1, 'held\n');
  readSync(0, Buffer.alloc(1), 0, 1, null);
};

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
      if (resource.kind !== 'healthy') throw new Error('expected healthy database');
      const access: AuthorityPersistenceAccess = withClockCheckpoint(clock, {
        queryRows: (context, sql, parameters) =>
          resource.readTransaction(context).queryRows(sql, parameters),
        execute: (context, sql, parameters) =>
          resource.writeTransaction(context).execute(sql, parameters),
      });
      const admission = yield* acquireAuthenticationAdmissionController();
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
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const begun = yield* sessions.beginAuthentication({
        humanId: enrolledHuman,
        clientPublicKey: rawPublicKey(publicKey),
      });
      if (begun.kind !== 'challenge')
        throw new Error(`expected authentication challenge ${JSON.stringify(begun)}`);
      const authenticated = yield* sessions.completeAuthentication({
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
      });
      if (authenticated.kind !== 'authenticated')
        throw new Error(`expected session ${JSON.stringify(authenticated)}`);
      const mutation = {
        operation: ROUTE_REPLACE_OPERATION,
        selector: { kind: 'global' as const },
        expectedRevision: 1,
        primaryHumanId: 'human-1',
        fallback: { kind: 'none' as const },
      };
      const material = routeMutationMaterial(mutation);
      if (material === null || typeof material !== 'object' || !('digest0' in material)) {
        throw new Error('expected route material');
      }
      const payload = canonicalJsonBytes({
        materialVersions: material,
        operation: mutation.operation,
      });
      const proof = proofFor({
        privateKey,
        session: authenticated.session,
        payload,
        requestId: 'route-crash',
      });
      const challenge = yield* sessions.beginChallenge({
        proof,
        payload,
        operation: mutation.operation,
        materialVersions: material,
      });
      if (challenge.kind !== 'challenge')
        throw new Error(`expected decision challenge ${JSON.stringify(challenge)}`);
      const signature = signBytes(
        decisionChallengeSigningBytes({
          challengeId: challenge.challengeId,
          challenge: challenge.challenge,
          operation: mutation.operation,
          materialVersions: material,
          humanId: authenticated.session.humanId,
          admissionEpoch: authenticated.session.admissionEpoch,
          runtimeInstanceId: authenticated.session.runtimeInstanceId,
        }),
        privateKey,
      );
      const persistence = makeAuditPersistence({ resource, access });
      yield* runRouteChange({
        grant: ownerGrant('human-1', 'fixture.grant'),
        routeTransaction: sessions.resource,
        access,
        mutation,
        challenge: {
          challengeId: challenge.challengeId,
          humanId: authenticated.session.humanId,
          operation: mutation.operation,
          materialVersions: material,
        },
        consumeChallenge: (context, evidence) =>
          sessions.consumeDecisionChallenge(context, {
            challengeId: evidence.challengeId,
            signature,
            operation: evidence.operation,
            materialVersions: evidence.materialVersions,
            humanId: evidence.humanId,
            sessionId: authenticated.session.sessionId,
            callerClock: 'transaction-only',
          }),
        appendAudit: (context, record) => {
          appendAuditRecord(context, { persistence, record });
          holdOpenTransaction();
        },
      });
    }),
  ),
);
