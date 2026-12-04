import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTHORITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/assembly';
import { CONTROL_CHANGE_DECIDE_OPERATION } from '@stendar/control/authority/decisions';
import { sessionSignedChallenge } from '@stendar/control/authority/decisions/assembly';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
} from '@stendar/control/authority/proposals';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  beginProposalChallenge,
  readProposalDecision,
  recordProposalDecision,
  verifyProposalDecisionChallenge,
  type ProposalPersistenceAccess,
} from '@stendar/control/authority/proposals/assembly';
import {
  MessagingChannelIdSchema,
  MessagingReferenceIdSchema,
} from '@stendar/control/authority/messaging';
import { humanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  createIdentityOwner,
} from '@stendar/control/identity/assembly';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
  type HumanSession,
  type HumanSessionService,
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  StorageTransactionError,
  monotonicEpoch,
  type PassphraseDerivationResource,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { commitEnrolledPassphrase } from './enrolled-passphrase.js';
import { matching } from '../../../../tests/matchers.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 9, 8, 12);
const runtime = 'runtime-proposal-decision';
const enrolledHuman = humanId('human-1');
const actionId = 'act_0000000a0000000b0000000c0000000d';
const planDigest = '0000000100000002000000030000000400000005000000060000000700000008';
const materialDigest = '000000ff'.repeat(8);
const messagingChannelId = `mch_${'1'.repeat(32)}`;
const referenceId = `mrf_${'2'.repeat(32)}`;

const challengeMaterial = proposalDecisionChallengeMaterial({
  actionId,
  actionVersion: 1,
  planDigest,
  materialDigest,
  assignmentVersion: 1,
  decisionEpoch: 1,
  humanAuthorityEpoch: 1,
});

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

interface Harness {
  readonly resource: SqliteProductDatabaseResource;
  readonly access: ProposalPersistenceAccess;
  readonly sessions: HumanSessionService;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly nextRequestId: () => string;
}

const withHarness = async <A>(run: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-proposal-decision-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('proposal-decision-epoch')),
    monotonicNow: () => Effect.succeed(start),
    wallClockNow: () => Effect.succeed(start),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: start,
        monotonicMilliseconds: start,
        monotonicEpoch: monotonicEpoch('proposal-decision-epoch'),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: start,
      }),
  };
  const derivation: PassphraseDerivationResource = {
    derive: ({ normalizedSecret, salt }) =>
      Effect.succeed({
        kind: 'derived',
        verifier: new Uint8Array(
          createHash('sha256').update(normalizedSecret).update(salt).digest(),
        ),
      }),
  };
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        const access: ProposalPersistenceAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        const admission = yield* acquireAuthenticationAdmissionController();
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...IDENTITY_PERSISTENCE_DEFINITIONS,
              AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
              ...AUTHORITY_PERSISTENCE_DEFINITIONS,
              ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
            access.execute(
              context,
              "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-1', 'Avery', 'active', 1, '2026-09-23T00:00:00.000Z')",
            );
          }),
        );
        const identity = createIdentityOwner({ resource, access, derivation, clock, admission });
        yield* commitEnrolledPassphrase({
          resource,
          access,
          derivation,
          humanId: enrolledHuman,
          secret,
        });
        const sessions = yield* acquireHumanSessions({
          resource,
          access,
          verifyPassphrase: identity.verifyPassphrase,
          clock,
          admissionEpoch: { epoch: 1, instanceId: runtime },
          permittedScopes: ['audit:read'],
          appendAudit: () => {
            throw new Error('this harness never changes the session lifetime');
          },
        });
        const { privateKey, publicKey } = generateKeyPairSync('ed25519');
        const begun = yield* sessions.beginAuthentication({
          humanId: enrolledHuman,
          clientPublicKey: rawPublicKey(publicKey),
        });
        if (begun.kind !== 'challenge') throw new Error(`expected authentication ${begun.kind}`);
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
          throw new Error(`expected a session ${authenticated.kind}`);
        }
        let requestNumber = 0;
        return yield* Effect.promise(() =>
          run({
            resource,
            access,
            sessions,
            session: authenticated.session,
            privateKey,
            nextRequestId: () => {
              requestNumber += 1;
              return `proposal-decision-${String(requestNumber)}`;
            },
          }),
        );
      }),
    ),
  );
};

const proofFor = (harness: Harness, material: Readonly<Record<string, number>>): SessionProof => {
  const payload = canonicalJsonBytes({
    materialVersions: material,
    operation: PROPOSAL_DECISION_DECIDE_OPERATION,
  });
  const fields = {
    runtimeInstanceId: harness.session.runtimeInstanceId,
    sessionId: harness.session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: createHash('sha256').update(payload).digest('hex'),
    requestId: harness.nextRequestId(),
    clientTimestamp: '2026-10-08T12:00:00.000Z',
  };
  return {
    ...fields,
    signature: signBytes(sessionProofSigningBytes(fields), harness.privateKey),
  };
};

const begin = async (harness: Harness) => {
  const begun = await Effect.runPromise(
    beginProposalChallenge({
      sessions: harness.sessions,
      proof: proofFor(harness, challengeMaterial),
      material: challengeMaterial,
    }),
  );
  if (begun.kind !== 'challenge') throw new Error(`expected a challenge ${begun.kind}`);
  return begun;
};

const signedUnder = (
  harness: Harness,
  begun: { readonly challengeId: string; readonly challenge: Uint8Array },
  operation: string,
): Uint8Array =>
  signBytes(
    decisionChallengeSigningBytes({
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      operation,
      materialVersions: challengeMaterial,
      humanId: harness.session.humanId,
      admissionEpoch: harness.session.admissionEpoch,
      runtimeInstanceId: harness.session.runtimeInstanceId,
    }),
    harness.privateKey,
  );

const verify = (
  harness: Harness,
  begun: { readonly challengeId: string; readonly challenge: Uint8Array },
  signature: Uint8Array,
) =>
  Effect.runPromise(
    harness.sessions.resource.write((context) =>
      Effect.sync(() =>
        verifyProposalDecisionChallenge(context, {
          sessions: harness.sessions,
          session: harness.session,
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          signature,
          material: challengeMaterial,
          humanId: harness.session.humanId,
        }),
      ),
    ),
  );

const attemptWrite = (
  resource: SqliteProductDatabaseResource,
  operation: (context: TransactionContext) => unknown,
) =>
  Effect.runPromise(
    Effect.result(resource.write((context) => Effect.sync(() => operation(context)))),
  );

const read = <A>(
  resource: SqliteProductDatabaseResource,
  operation: (context: TransactionContext) => A,
) => Effect.runPromise(resource.read((context) => Effect.sync(() => operation(context))));

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const decisionFacts = (harness: Harness) => ({
  actionId,
  actionVersion: 1,
  planDigest,
  materialDigest,
  assignmentVersion: 1,
  decisionEpoch: 1,
  humanId: enrolledHuman,
  proof: {
    kind: 'session' as const,
    sessionId: harness.session.sessionId,
    methodClass: 'secret-knowledge' as const,
  },
  recordedAt: '2026-10-08T12:01:00.000Z',
});

const rawDecisionInsert = (
  harness: Harness,
  input: {
    readonly outcome: string;
    readonly pinnedPolicyRevision: number | null;
    readonly approvalValidUntil: string | null;
    readonly approvalNoExpiry: number;
    readonly proofKind?: string | null;
    readonly methodClass?: string | null;
    readonly sessionId?: string | null;
    readonly messagingChannelId?: string | null;
    readonly channelKind?: string | null;
    readonly referenceId?: string | null;
  },
) =>
  attemptWrite(harness.resource, (context) =>
    harness.access.execute(
      context,
      'INSERT INTO stendar_authority_proposal_decisions (action_id, outcome, action_version, plan_digest, material_digest, assignment_version, decision_epoch, human_id, proof_kind, session_id, messaging_channel_id, channel_kind, reference_id, method_class, pinned_policy_revision, approval_valid_until, approval_no_expiry, recorded_at) VALUES (?, ?, 1, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        actionId,
        input.outcome,
        planDigest,
        materialDigest,
        enrolledHuman,
        input.proofKind === undefined ? 'session' : input.proofKind,
        input.sessionId === undefined ? harness.session.sessionId : input.sessionId,
        input.messagingChannelId ?? null,
        input.channelKind ?? null,
        input.referenceId ?? null,
        input.methodClass === undefined ? 'secret-knowledge' : input.methodClass,
        input.pinnedPolicyRevision,
        input.approvalValidUntil,
        input.approvalNoExpiry,
        '2026-10-08T12:01:00.000Z',
      ],
    ),
  );

const messagingProofRow = {
  proofKind: 'messaging',
  sessionId: null,
  messagingChannelId,
  channelKind: 'telegram',
  referenceId,
  methodClass: 'messaging-activation',
};

const rejectedRow = {
  outcome: 'rejected',
  pinnedPolicyRevision: null,
  approvalValidUntil: null,
  approvalNoExpiry: 0,
};

const storedDecisionCount = async (harness: Harness) =>
  Number(
    (
      await read(harness.resource, (context) =>
        harness.access.queryRows(
          context,
          'SELECT COUNT(*) AS count FROM stendar_authority_proposal_decisions',
        ),
      )
    )[0]?.count,
  );

describe('proposal decision records', () => {
  it('read back the session proof of a decision with its session ID and the secret-knowledge method class', async () => {
    const result = await withHarness(async (harness) => {
      await attemptWrite(harness.resource, (context) =>
        recordProposalDecision(context, {
          access: harness.access,
          decision: { ...decisionFacts(harness), outcome: 'rejected' },
        }),
      );
      return {
        sessionId: harness.session.sessionId,
        read: await read(harness.resource, (context) =>
          readProposalDecision(context, { access: harness.access, actionId }),
        ),
      };
    });

    expect(result.read?.proof).toStrictEqual({
      kind: 'session',
      sessionId: result.sessionId,
      methodClass: 'secret-knowledge',
    });
  });

  it('read back the messaging proof of a decision with its messaging channel ID, channel kind, reference record ID, and the messaging-activation method class', async () => {
    const proof = {
      kind: 'messaging' as const,
      messagingChannelId: MessagingChannelIdSchema.parse(messagingChannelId),
      channelKind: 'telegram' as const,
      referenceId: MessagingReferenceIdSchema.parse(referenceId),
      methodClass: 'messaging-activation' as const,
    };
    const result = await withHarness(async (harness) => {
      await attemptWrite(harness.resource, (context) =>
        recordProposalDecision(context, {
          access: harness.access,
          decision: { ...decisionFacts(harness), proof, outcome: 'rejected' },
        }),
      );
      return read(harness.resource, (context) =>
        readProposalDecision(context, { access: harness.access, actionId }),
      );
    });

    expect(result?.proof).toStrictEqual(proof);
  });

  it('read back an approved-once decision with its pinned policy revision and approval validity', async () => {
    const result = await withHarness(async (harness) => {
      const decision = {
        ...decisionFacts(harness),
        outcome: 'approved_once' as const,
        pinnedPolicyRevision: 4,
        approvalValidUntil: '2026-10-08T13:00:00.000Z',
        approvalNoExpiry: false as const,
      };
      await attemptWrite(harness.resource, (context) =>
        recordProposalDecision(context, { access: harness.access, decision }),
      );
      return {
        decision,
        read: await read(harness.resource, (context) =>
          readProposalDecision(context, { access: harness.access, actionId }),
        ),
      };
    });

    expect(result.read).toEqual(result.decision);
  });

  it('read back an approved-once decision with explicit no-expiry and no pinned policy revision', async () => {
    const result = await withHarness(async (harness) => {
      const decision = {
        ...decisionFacts(harness),
        outcome: 'approved_once' as const,
        pinnedPolicyRevision: null,
        approvalValidUntil: null,
        approvalNoExpiry: true as const,
      };
      await attemptWrite(harness.resource, (context) =>
        recordProposalDecision(context, { access: harness.access, decision }),
      );
      return {
        decision,
        read: await read(harness.resource, (context) =>
          readProposalDecision(context, { access: harness.access, actionId }),
        ),
      };
    });

    expect(result.read).toEqual(result.decision);
  });

  it('read back a rejection without approval fields and report an undecided action as null', async () => {
    const result = await withHarness(async (harness) => {
      const decision = { ...decisionFacts(harness), outcome: 'rejected' as const };
      await attemptWrite(harness.resource, (context) =>
        recordProposalDecision(context, { access: harness.access, decision }),
      );
      return {
        decision,
        decided: await read(harness.resource, (context) =>
          readProposalDecision(context, { access: harness.access, actionId }),
        ),
        undecided: await read(harness.resource, (context) =>
          readProposalDecision(context, {
            access: harness.access,
            actionId: `act_${'e'.repeat(32)}`,
          }),
        ),
      };
    });

    expect(result).toEqual({
      decision: result.decision,
      decided: result.decision,
      undecided: null,
    });
  });

  it('fail a second decision for the same action with a storage transaction error and keep the first', async () => {
    const result = await withHarness(async (harness) => {
      const first = { ...decisionFacts(harness), outcome: 'changes_requested' as const };
      const second = {
        ...decisionFacts(harness),
        outcome: 'approved_once' as const,
        pinnedPolicyRevision: null,
        approvalValidUntil: null,
        approvalNoExpiry: true as const,
      };
      const firstWrite = await attemptWrite(harness.resource, (context) =>
        recordProposalDecision(context, { access: harness.access, decision: first }),
      );
      const secondWrite = await attemptWrite(harness.resource, (context) =>
        recordProposalDecision(context, { access: harness.access, decision: second }),
      );
      return {
        first,
        firstWrite,
        secondWrite,
        stored: await read(harness.resource, (context) =>
          readProposalDecision(context, { access: harness.access, actionId }),
        ),
      };
    });

    expect(result.firstWrite._tag).toBe('Success');
    expect(result.secondWrite).toMatchObject({
      _tag: 'Failure',
      failure: matching.any(StorageTransactionError),
    });
    expect(result.stored).toEqual(result.first);
  });

  it.each([
    [
      'an approved-once row with neither an expiry nor no-expiry',
      {
        outcome: 'approved_once',
        pinnedPolicyRevision: 1,
        approvalValidUntil: null,
        approvalNoExpiry: 0,
      },
    ],
    [
      'an approved-once row with both an expiry and no-expiry',
      {
        outcome: 'approved_once',
        pinnedPolicyRevision: 1,
        approvalValidUntil: '2026-10-08T13:00:00.000Z',
        approvalNoExpiry: 1,
      },
    ],
    [
      'a rejected row with no-expiry set',
      {
        outcome: 'rejected',
        pinnedPolicyRevision: null,
        approvalValidUntil: null,
        approvalNoExpiry: 1,
      },
    ],
    [
      'a changes-requested row with an approval expiry',
      {
        outcome: 'changes_requested',
        pinnedPolicyRevision: null,
        approvalValidUntil: '2026-10-08T13:00:00.000Z',
        approvalNoExpiry: 0,
      },
    ],
    [
      'a rejected row with a pinned policy revision',
      {
        outcome: 'rejected',
        pinnedPolicyRevision: 2,
        approvalValidUntil: null,
        approvalNoExpiry: 0,
      },
    ],
    [
      'an unknown outcome',
      {
        outcome: 'accepted',
        pinnedPolicyRevision: null,
        approvalValidUntil: null,
        approvalNoExpiry: 0,
      },
    ],
    [
      'a session-proof row whose method class is the retired passphrase value',
      {
        outcome: 'rejected',
        pinnedPolicyRevision: null,
        approvalValidUntil: null,
        approvalNoExpiry: 0,
        methodClass: 'passphrase',
      },
    ],
    [
      'a session-proof row without a method class',
      {
        outcome: 'rejected',
        pinnedPolicyRevision: null,
        approvalValidUntil: null,
        approvalNoExpiry: 0,
        methodClass: null,
      },
    ],
    [
      'a row whose proof kind is unknown',
      {
        outcome: 'rejected',
        pinnedPolicyRevision: null,
        approvalValidUntil: null,
        approvalNoExpiry: 0,
        proofKind: 'device',
      },
    ],
    [
      'a session-proof row whose method class is messaging-activation',
      { ...rejectedRow, methodClass: 'messaging-activation' },
    ],
    ['a session-proof row without a session ID', { ...rejectedRow, sessionId: null }],
    [
      'a session-proof row that also names a messaging channel, channel kind, and reference',
      { ...rejectedRow, messagingChannelId, channelKind: 'telegram', referenceId },
    ],
    [
      'a messaging-proof row that also names a session ID',
      { ...rejectedRow, ...messagingProofRow, sessionId: 'hse_0123456789abcdef0123456789abcdef' },
    ],
    [
      'a messaging-proof row whose method class is secret-knowledge',
      { ...rejectedRow, ...messagingProofRow, methodClass: 'secret-knowledge' },
    ],
    [
      'a messaging-proof row without a messaging channel ID',
      { ...rejectedRow, ...messagingProofRow, messagingChannelId: null },
    ],
    [
      'a messaging-proof row without a channel kind',
      { ...rejectedRow, ...messagingProofRow, channelKind: null },
    ],
    [
      'a messaging-proof row without a reference record ID',
      { ...rejectedRow, ...messagingProofRow, referenceId: null },
    ],
    [
      'a messaging-proof row whose channel kind is unknown',
      { ...rejectedRow, ...messagingProofRow, channelKind: 'discord' },
    ],
    [
      'a messaging-proof row naming a paired phone, which decides under its own proof',
      { ...rejectedRow, ...messagingProofRow, channelKind: 'paired-phone' },
    ],
    [
      'a messaging-proof row whose messaging channel ID is malformed',
      { ...rejectedRow, ...messagingProofRow, messagingChannelId: 'mch_short' },
    ],
    [
      'a messaging-proof row whose reference record ID is malformed',
      { ...rejectedRow, ...messagingProofRow, referenceId: 'mrf_short' },
    ],
  ])('reject %s at the table and store nothing', async (_name, row) => {
    const result = await withHarness(async (harness) => ({
      write: await rawDecisionInsert(harness, row),
      count: await storedDecisionCount(harness),
    }));

    expect(result.write._tag).toBe('Failure');
    expect(result.count).toBe(0);
  });
});

describe('proposal decision challenges', () => {
  it('issue a session challenge for the sixteen-entry proposal decision material', async () => {
    const begun = await withHarness((harness) => begin(harness));

    expect(begun).toMatchObject({
      kind: 'challenge',
      challengeId: matching.stringMatching(/^hch_[0-9a-f]{32}$/u),
      expiresAt: matching.any(String),
    });
    expect(begun.challenge.byteLength).toBe(32);
  });

  it('report authentication required when the session proof does not cover the proposal challenge payload', async () => {
    const result = await withHarness(async (harness) =>
      Effect.runPromise(
        beginProposalChallenge({
          sessions: harness.sessions,
          proof: proofFor(harness, { ...challengeMaterial, actionVersion: 2 }),
          material: challengeMaterial,
        }),
      ),
    );

    expect(result).toEqual({ kind: 'authentication_required' });
  });

  it('accept a proposal challenge signature only under the proposal decide operation', async () => {
    const result = await withHarness(async (harness) => {
      const begun = await begin(harness);
      const proposalSignature = signedUnder(harness, begun, PROPOSAL_DECISION_DECIDE_OPERATION);
      const controlChangeSignature = signedUnder(harness, begun, CONTROL_CHANGE_DECIDE_OPERATION);
      const check = (signature: Uint8Array, operation?: string) =>
        sessionSignedChallenge({
          session: harness.session,
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          material: challengeMaterial,
          signature,
          ...(operation === undefined ? {} : { operation }),
        });
      return {
        proposalUnderProposal: check(proposalSignature, PROPOSAL_DECISION_DECIDE_OPERATION),
        proposalUnderControlChange: check(proposalSignature, CONTROL_CHANGE_DECIDE_OPERATION),
        proposalUnderDefault: check(proposalSignature),
        controlChangeUnderDefault: check(controlChangeSignature),
        controlChangeVerification: await verify(harness, begun, controlChangeSignature),
        proposalVerification: await verify(harness, begun, proposalSignature),
      };
    });

    expect(result).toEqual({
      proposalUnderProposal: true,
      proposalUnderControlChange: false,
      proposalUnderDefault: false,
      controlChangeUnderDefault: true,
      controlChangeVerification: { kind: 'challenge_expired' },
      proposalVerification: { kind: 'verified' },
    });
  });

  it('report a replayed proposal challenge as expired after its first verification commits', async () => {
    const result = await withHarness(async (harness) => {
      const begun = await begin(harness);
      const signature = signedUnder(harness, begun, PROPOSAL_DECISION_DECIDE_OPERATION);
      return {
        first: await verify(harness, begun, signature),
        replay: await verify(harness, begun, signature),
      };
    });

    expect(result).toEqual({
      first: { kind: 'verified' },
      replay: { kind: 'challenge_expired' },
    });
  });

  it('report a stale assignment when the deciding human authority epoch moved after the challenge began', async () => {
    const result = await withHarness(async (harness) => {
      const begun = await begin(harness);
      const signature = signedUnder(harness, begun, PROPOSAL_DECISION_DECIDE_OPERATION);
      await attemptWrite(harness.resource, (context) =>
        harness.access.execute(
          context,
          "UPDATE stendar_identity_humans SET authority_epoch = 2 WHERE id = 'human-1'",
        ),
      );
      return verify(harness, begun, signature);
    });

    expect(result).toEqual({ kind: 'assignment_stale' });
  });
});
