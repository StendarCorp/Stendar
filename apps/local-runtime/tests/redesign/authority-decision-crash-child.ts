import { ownerGrant } from '../../../../control/tests/support/owner-decision.js';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { readSync, writeSync } from 'node:fs';
import { Effect } from 'effect';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import { createControlChangeOwner } from '@stendar/control/authority/control-changes/assembly';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import { createDecisionOwner } from '@stendar/control/authority/decisions/assembly';
import { humanId } from '@stendar/control/identity';
import { createIdentityOwner } from '@stendar/control/identity/assembly';
import { createCredentialOwner } from '@stendar/control/identity/credentials/assembly';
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
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

const databasePath = process.argv[2];
if (databasePath === undefined || databasePath.length === 0) {
  throw new Error('database path required');
}

const wall = Date.UTC(2026, 8, 23);
const runtime = 'runtime-control-change';
const secret = 'abcdefghijklmno';
const enrolledHuman = humanId('human-1');

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: 'credential-agent-1',
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['credentials.issue'],
});

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const holdOpenTransaction = (): void => {
  writeSync(1, 'held\n');
  readSync(0, Buffer.alloc(1), 0, 1, null);
};

const derivation: PassphraseDerivationResource = {
  derive: ({ normalizedSecret, salt }) =>
    Effect.succeed({
      kind: 'derived',
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
      if (resource.kind !== 'healthy') throw new Error('expected healthy database');
      const access = {
        queryRows: (
          context: Parameters<typeof resource.readTransaction>[0],
          sql: string,
          parameters?: readonly unknown[],
        ) => resource.readTransaction(context).queryRows(sql, parameters),
        execute: (
          context: Parameters<typeof resource.writeTransaction>[0],
          sql: string,
          parameters?: readonly unknown[],
        ) => resource.writeTransaction(context).execute(sql, parameters),
      };
      const clock = {
        monotonicEpoch: () => Effect.succeed(monotonicEpoch('decision-crash-epoch')),
        monotonicNow: () => Effect.succeed(wall),
        wallClockNow: () => Effect.succeed(wall),
        withCheckpoint(observe) {
          return observe(() => this.readCheckpoint());
        },
        readCheckpoint: () =>
          Effect.succeed({
            wallClockMilliseconds: wall,
            monotonicMilliseconds: wall,
            monotonicEpoch: monotonicEpoch('decision-crash-epoch'),
            status: 'trusted' as const,
            lastTrustedWallClockMilliseconds: wall,
          }),
      } satisfies TrustedClockResource;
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
        throw new Error(`expected authentication ${JSON.stringify(begun)}`);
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
      if (authenticated.kind !== 'authenticated') {
        throw new Error(`expected session ${JSON.stringify(authenticated)}`);
      }
      const persistence = makeAuditPersistence({ resource, access });
      const controls = createControlChangeOwner({
        activeGrants: noActiveGrants,
        proposalCompleters: {},
        resource,
        access,
        clock,
        runtimeInstanceId: runtime,
        appendAudit: (context, record) => {
          appendAuditRecord(context, { persistence, record });
        },
      });
      const credentials = createCredentialOwner({
        access,
        scopes: ['books.read', 'books.write'],
      });
      const decisions = createDecisionOwner({
        activeGrants: noActiveGrants,
        resource,
        sessions,
        access,
        credentials,
        clock,
        runtimeInstanceId: runtime,
        appendAudit: (context, record) => {
          if (record.eventType === 'authority.control-change.decide') holdOpenTransaction();
          appendAuditRecord(context, { persistence, record });
        },
      });
      const pending = access.queryRows;
      const requestId = yield* resource.read((context) =>
        Effect.sync(() => {
          const row = columnsOf(
            pending(
              context,
              "SELECT id FROM stendar_authority_control_change_requests_v2 WHERE state = 'pending'",
            ),
          )[0];
          if (typeof row?.id !== 'string') throw new Error('expected one pending request');
          return row.id;
        }),
      );
      const visible = yield* controls.read(agent, requestId);
      if (visible.kind !== 'visible') throw new Error('expected the pending request');
      const session: HumanSession = authenticated.session;
      const principal = HumanSessionPrincipalContextSchema.parse({
        kind: 'human-session',
        humanId: 'human-1',
        authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
        runtimeInstanceId: runtime,
        sessionId: 'session-manager',
        authenticatedAt: session.authenticatedAt,
        authorityEpoch: 1,
        workspaceId: 'default',
        scopes: ['approval_routing:manage'],
      });
      const material = decisionChallengeMaterial(visible.request);
      const payload = canonicalJsonBytes({
        materialVersions: material,
        operation: CONTROL_CHANGE_DECIDE_OPERATION,
      });
      const fields = {
        runtimeInstanceId: session.runtimeInstanceId,
        sessionId: session.sessionId,
        use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
        payloadDigest: createHash('sha256').update(payload).digest('hex'),
        requestId: 'decision-crash-begin',
        clientTimestamp: '2026-09-23T00:00:00.000Z',
      };
      const proof: SessionProof = {
        ...fields,
        signature: signBytes(sessionProofSigningBytes(fields), privateKey),
      };
      const challenge = yield* decisions.beginDecision({
        principal,
        requestId,
        sessionId: session.sessionId,
        proof,
      });
      if (challenge.kind !== 'begun') {
        throw new Error(`expected a decision challenge ${challenge.kind}`);
      }
      const signature = signBytes(
        decisionChallengeSigningBytes({
          challengeId: challenge.challengeId,
          challenge: challenge.challenge,
          operation: CONTROL_CHANGE_DECIDE_OPERATION,
          materialVersions: material,
          humanId: session.humanId,
          admissionEpoch: session.admissionEpoch,
          runtimeInstanceId: session.runtimeInstanceId,
        }),
        privateKey,
      );
      yield* decisions.decide({
        grant: ownerGrant('human-1', 'fixture.grant'),
        principal,
        requestId,
        sessionId: session.sessionId,
        expectedRecordVersion: visible.request.recordVersion,
        expectedRevisionDigest: visible.request.revisionDigest,
        expectedAssignmentVersion: visible.request.assignment?.version ?? 0,
        outcome: 'accepted',
        challengeId: challenge.challengeId,
        challenge: challenge.challenge,
        signature,
      });
    }),
  ),
);
