import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import type { PlanDraft, StoredPlan } from '@stendar/control/actions';
import { ACTIONS_PERSISTENCE_DEFINITIONS, type ActionRow } from '@stendar/control/actions/assembly';
import { AUDIT_PERSISTENCE_DEFINITIONS } from '@stendar/control/audit/assembly';
import type { ApprovalValidity } from '@stendar/control/authority/approval-settings';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import {
  EMERGENCY_ACTION_NUMBER_PERSISTENCE_DEFINITION,
  EMERGENCY_PERSISTENCE_DEFINITIONS,
  EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/emergency/assembly';
import { POLICY_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/policy/assembly';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
  type DecisionMaterialBuilder,
  type ProposalDecisionOutcome,
} from '@stendar/control/authority/proposals';
import {
  PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
} from '@stendar/control/authority/proposals/assembly';
import { RESERVATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/reservations/assembly';
import { STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/standing-authorizations/assembly';
import {
  AUTHORITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentGlobalRoute,
} from '@stendar/control/authority/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type HumanSessionPrincipalContext,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import type { FinancialCoordinationAccess } from '@stendar/control/coordination/financial-support';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  makeProposalDecision,
  type ProposalDecisionPrograms,
} from '@stendar/control/coordination/proposal-decision';
import { humanId } from '@stendar/control/identity';
import {
  CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_PERSISTENCE_DEFINITIONS,
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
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
  IDENTITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentHuman,
  createIdentityOwner,
} from '@stendar/control/identity/assembly';
import { LIFECYCLE_PERSISTENCE_DEFINITIONS } from '@stendar/control/lifecycle/assembly';
import {
  monotonicEpoch,
  type TransactionContext,
  type TrustedClockResource,
  type PassphraseDerivationResource,
} from '@stendar/control/resources';
import { commitEnrolledPassphrase } from './enrolled-passphrase.js';
import { recordFixtureOwner } from './owner-decision.js';
import { openSqliteTestDatabase, type SqliteTestDatabase } from './sqlite-test-database.js';
import { columnsOf } from './stored-columns.js';

export const financialStart = Date.UTC(2026, 9, 8, 12);
export const financialEpoch = 'financial-coordination-epoch';
export const enrolledHuman = humanId('human-1');

interface ClockReadings {
  wallClockMilliseconds: number;
  monotonicMilliseconds: number;
}

export interface FinancialHarness {
  readonly reopen: <A>(run: (harness: FinancialHarness) => Promise<A>) => Promise<A>;
  readonly resource: SqliteTestDatabase;
  readonly access: FinancialCoordinationAccess;
  readonly clock: TrustedClockResource;
  readonly readings: ClockReadings;
  readonly write: <A>(operation: (context: TransactionContext) => A) => Promise<A>;
  readonly execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>;
  readonly query: (
    sql: string,
    parameters?: readonly unknown[],
  ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
}

export const seedAgentInWorkspace = (
  harness: FinancialHarness,
  principalId: string,
  workspace: string,
): Promise<void> =>
  harness.write((context) => {
    harness.access.execute(
      context,
      "INSERT INTO stendar_identity_workspaces (id, state) VALUES (?, 'open') ON CONFLICT (id) DO NOTHING",
      [workspace],
    );
    harness.access.execute(
      context,
      'INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
      [
        principalId,
        'agent',
        'Agent',
        enrolledHuman,
        'decision-seeded',
        new Date(financialStart).toISOString(),
        workspace,
      ],
    );
  });

const directories: string[] = [];

export const removeFinancialDatabases = (): void => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
};

export const withFinancialDatabase = async <A>(
  run: (harness: FinancialHarness) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-financial-coordination-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  return withDatabaseAt(databasePath, async (harness) => {
    const { access } = harness;
    await harness.write((context) => {
      for (const definition of [
        ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
        ...IDENTITY_PERSISTENCE_DEFINITIONS,
        ...CREDENTIAL_PERSISTENCE_DEFINITIONS,
        ...CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
        ...ACTIONS_PERSISTENCE_DEFINITIONS,
        ...POLICY_PERSISTENCE_DEFINITIONS,
        ...RESERVATION_PERSISTENCE_DEFINITIONS,
        ...AUTHORITY_PERSISTENCE_DEFINITIONS,
        ...PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
        ...STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS,
        ...EMERGENCY_PERSISTENCE_DEFINITIONS,
        ...EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS,
        ...AUDIT_PERSISTENCE_DEFINITIONS,
      ]) {
        access.execute(context, definition.createStatement);
      }
      for (const statement of EMERGENCY_ACTION_NUMBER_PERSISTENCE_DEFINITION.statements) {
        access.execute(context, statement);
      }
      commitEnrollmentHuman(context, {
        access,
        human: {
          id: enrolledHuman,
          displayName: 'Avery',
          createdAt: new Date(financialStart).toISOString(),
        },
      });
      recordFixtureOwner(context, { access, ownerId: enrolledHuman });
    });
    return run(harness);
  });
};

const withDatabaseAt = <A>(
  databasePath: string,
  run: (harness: FinancialHarness) => Promise<A>,
): Promise<A> => {
  const readings: ClockReadings = {
    wallClockMilliseconds: financialStart,
    monotonicMilliseconds: financialStart,
  };
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch(financialEpoch)),
    monotonicNow: () => Effect.sync(() => readings.monotonicMilliseconds),
    wallClockNow: () => Effect.sync(() => readings.wallClockMilliseconds),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () => Effect.succeed(null),
  };
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath, 2_000);
        const access: FinancialCoordinationAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        return yield* Effect.promise(() =>
          run({
            reopen: (next) => withDatabaseAt(databasePath, next),
            resource,
            access,
            clock,
            readings,
            write: (operation) =>
              Effect.runPromise(resource.write((context) => Effect.sync(() => operation(context)))),
            execute: (sql, parameters) =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => resource.writeTransaction(context).execute(sql, parameters)),
                ),
              ),
            query: (sql, parameters) =>
              Effect.runPromise(
                resource.read((context) =>
                  Effect.sync(() =>
                    columnsOf(resource.readTransaction(context).queryRows(sql, parameters)),
                  ),
                ),
              ),
          }),
        );
      }),
    ),
  );
};

export const recordTrustedCheckpoint = (financial: FinancialHarness): Promise<void> => {
  const { wallClockMilliseconds, monotonicMilliseconds } = financial.readings;
  return financial.execute(
    'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (singleton) DO UPDATE SET wall_clock_milliseconds = excluded.wall_clock_milliseconds, monotonic_milliseconds = excluded.monotonic_milliseconds, monotonic_epoch = excluded.monotonic_epoch, status = excluded.status, last_trusted_wall_clock_milliseconds = excluded.last_trusted_wall_clock_milliseconds',
    [
      wallClockMilliseconds,
      monotonicMilliseconds,
      financialEpoch,
      'trusted',
      wallClockMilliseconds,
    ],
  );
};

export const markTrustedTimeBehind = async (financial: FinancialHarness): Promise<void> => {
  await recordTrustedCheckpoint(financial);
  const { wallClockMilliseconds, monotonicMilliseconds } = financial.readings;
  financial.readings.wallClockMilliseconds = wallClockMilliseconds - 600_000;
  financial.readings.monotonicMilliseconds = monotonicMilliseconds + 1_000;
};

const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const secret = 'abcdefghijklmno';
const runtime = 'runtime-proposal-decision';
const operationContractDigest = 'e'.repeat(64);

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const derivation: PassphraseDerivationResource = {
  derive: ({ normalizedSecret, salt }) =>
    Effect.succeed({
      kind: 'derived',
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

export interface DecisionHarness {
  readonly financial: FinancialHarness;
  readonly programs: ProposalDecisionPrograms;
  readonly sessions: HumanSessionService;
  readonly session: HumanSession;
  readonly otherSession: HumanSession;
  readonly privateKey: KeyObject;
  readonly human: HumanSessionPrincipalContext;
  readonly agent: NonHumanCredentialPrincipalContext;
  readonly advance: (milliseconds: number) => void;
  readonly nextRequestId: () => string;
}

export const humanPrincipal = (id: string, sessionId: string): HumanSessionPrincipalContext =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: id,
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: runtime,
    sessionId,
    authenticatedAt: iso(financialStart),
    authorityEpoch: 1,
    workspaceId: 'default',
    scopes: [],
  });

const issueAgentCredential = (financial: FinancialHarness) =>
  financial.write((context) => {
    const issued = createCredentialOwner({
      access: financial.access,
      scopes: ['actions:propose'],
    }).issueCredential(context, {
      kind: 'agent',
      displayName: 'Trading agent',
      decidingHumanId: enrolledHuman,
      decisionReference: decisionReference('decision-agent'),
      scopes: ['actions:propose'],
      issuedAt: iso(financialStart),
      expiresAt: iso(financialStart + day),
    });
    if (issued.kind !== 'issued') throw new Error(`expected an issued credential ${issued.kind}`);
    return issued.credential.id;
  });

export const withDecisions = <A>(run: (harness: DecisionHarness) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    await financial.write((context) => {
      for (const definition of [
        AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
        ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
        ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
      ]) {
        financial.access.execute(context, definition.createStatement);
      }
      commitEnrollmentGlobalRoute(context, {
        access: financial.access,
        choice: 'global',
        humanId: enrolledHuman,
        attemptId: 'proposal-decision-route',
      });
    });
    const agentCredential = await issueAgentCredential(financial);
    const agent = NonHumanCredentialPrincipalContextSchema.parse({
      kind: 'non-human-credential',
      principalId: 'agent-1',
      principalKind: 'agent',
      credentialId: agentCredential,
      expiresAt: iso(financialStart + day),
      revocationVersion: 1,
      workspaceId: 'default',
      scopes: ['actions:propose'],
    });
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const admission = yield* acquireAuthenticationAdmissionController();
          const identity = createIdentityOwner({
            resource: financial.resource,
            access: financial.access,
            derivation,
            clock: financial.clock,
            admission,
          });
          yield* commitEnrolledPassphrase({
            resource: financial.resource,
            access: financial.access,
            derivation,
            humanId: enrolledHuman,
            secret,
          });
          const sessions = yield* acquireHumanSessions({
            resource: financial.resource,
            access: financial.access,
            verifyPassphrase: identity.verifyPassphrase,
            clock: financial.clock,
            admissionEpoch: { epoch: 1, instanceId: runtime },
            permittedScopes: ['audit:read'],
            appendAudit: () => {
              throw new Error('this harness never changes the session lifetime');
            },
          });
          const login = Effect.gen(function* () {
            const { privateKey, publicKey } = generateKeyPairSync('ed25519');
            const begun = yield* sessions.beginAuthentication({
              humanId: enrolledHuman,
              clientPublicKey: rawPublicKey(publicKey),
            });
            if (begun.kind !== 'challenge') {
              throw new Error(`expected authentication ${begun.kind}`);
            }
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
            return { session: authenticated.session, privateKey };
          });
          const authenticated = yield* login;
          const otherLogin = yield* login;
          const privateKey = authenticated.privateKey;
          let requestNumber = 0;
          return yield* Effect.promise(() =>
            run({
              financial,
              programs: makeProposalDecision({
                resource: financial.resource,
                access: financial.access,
                clock: financial.clock,
                sessions,
              }),
              sessions,
              session: authenticated.session,
              otherSession: otherLogin.session,
              privateKey,
              human: humanPrincipal('human-1', 'session-human-1'),
              agent,
              advance: (milliseconds) => {
                financial.readings.wallClockMilliseconds += milliseconds;
                financial.readings.monotonicMilliseconds += milliseconds;
              },
              nextRequestId: () => {
                requestNumber += 1;
                return `proposal-decision-${String(requestNumber)}`;
              },
            }),
          );
        }),
      ),
    );
  });

export const materialFor = async (
  harness: DecisionHarness,
  action: ActionRow,
): Promise<Readonly<Record<string, number>>> => {
  const rows = await harness.financial.query(
    'SELECT material_digest, assignment_version, decision_epoch, human_authority_epoch FROM stendar_authority_proposal_assignments WHERE action_id = ? AND status = ?',
    [action.record.id, 'active'],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('expected an active assignment');
  return proposalDecisionChallengeMaterial({
    actionId: action.record.id,
    actionVersion: action.record.version,
    planDigest: action.record.planDigest,
    materialDigest: String(row.material_digest),
    assignmentVersion: Number(row.assignment_version),
    decisionEpoch: Number(row.decision_epoch),
    humanAuthorityEpoch: Number(row.human_authority_epoch),
  });
};

export const proofFor = (
  harness: DecisionHarness,
  material: Readonly<Record<string, number>>,
): SessionProof => {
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
    clientTimestamp: iso(financialStart),
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), harness.privateKey) };
};

export const beginFor = (harness: DecisionHarness, action: ActionRow, principal: unknown) =>
  materialFor(harness, action).then((material) =>
    Effect.runPromise(
      harness.programs.beginProposalDecision({
        principal,
        actionId: action.record.id,
        sessionId: harness.session.sessionId,
        proof: proofFor(harness, material),
      }),
    ),
  );

export interface SignedChallenge {
  readonly challengeId: string;
  readonly challenge: Uint8Array;
  readonly signature: Uint8Array;
}

export const signChallenge = (
  harness: DecisionHarness,
  challenge: { readonly challengeId: string; readonly challenge: Uint8Array },
  material: Readonly<Record<string, number>>,
): SignedChallenge => ({
  challengeId: challenge.challengeId,
  challenge: challenge.challenge,
  signature: signBytes(
    decisionChallengeSigningBytes({
      challengeId: challenge.challengeId,
      challenge: challenge.challenge,
      operation: PROPOSAL_DECISION_DECIDE_OPERATION,
      materialVersions: material,
      humanId: harness.session.humanId,
      admissionEpoch: harness.session.admissionEpoch,
      runtimeInstanceId: harness.session.runtimeInstanceId,
    }),
    harness.privateKey,
  ),
});

export interface DecisionChoice {
  readonly principal?: unknown;
  readonly outcome?: ProposalDecisionOutcome;
  readonly expectedActionVersion?: number;
  readonly expectedPlanDigest?: string;
  readonly expectedAssignmentVersion?: number;
  readonly pinPolicyRevision?: boolean;
  readonly approvalValidity?: ApprovalValidity | null;
  readonly sessionId?: string;
  readonly signature?: Uint8Array;
}

export const decisionRequest = (
  harness: DecisionHarness,
  action: ActionRow,
  signed: SignedChallenge,
  choice: DecisionChoice = {},
) => ({
  principal: choice.principal ?? harness.human,
  actionId: action.record.id,
  expectedActionVersion: choice.expectedActionVersion ?? action.record.version,
  expectedPlanDigest: choice.expectedPlanDigest ?? action.record.planDigest,
  expectedAssignmentVersion: choice.expectedAssignmentVersion ?? 1,
  outcome: choice.outcome ?? 'approved_once',
  pinPolicyRevision: choice.pinPolicyRevision ?? false,
  approvalValidity: choice.approvalValidity ?? null,
  sessionId: choice.sessionId ?? harness.session.sessionId,
  ...signed,
  ...(choice.signature === undefined ? {} : { signature: choice.signature }),
});

export const decide = (
  harness: DecisionHarness,
  action: ActionRow,
  signed: SignedChallenge,
  choice: DecisionChoice = {},
) =>
  Effect.runPromise(
    harness.programs.decideProposal(decisionRequest(harness, action, signed, choice)),
  );

export const proposeForDecision = async (
  harness: DecisionHarness,
  draft: PlanDraft,
  material: DecisionMaterialBuilder,
  key: string,
): Promise<{ readonly action: ActionRow; readonly plan: StoredPlan }> => {
  const { financial, agent } = harness;
  const stored = await Effect.runPromise(
    makePlanStorage({
      resource: financial.resource,
      access: financial.access,
      clock: financial.clock,
    })(agent, () => ({ kind: 'plan', draft })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  const result = await Effect.runPromise(
    makeProposalAcceptance({
      resource: financial.resource,
      access: financial.access,
      clock: financial.clock,
      materialBuilders: { exchange: material },
      runtimeInstanceId: runtime,
    }).acceptProposal({
      principal: agent,
      body: {
        planId: stored.plan.id,
        planDigest: stored.plan.digest,
        idempotencyKey: key,
        callerRequestId: `caller-${key}`,
        explanation: null,
        operationContractDigest,
      },
    }),
  );
  if (result.kind !== 'accepted' || result.action.record.state !== 'awaiting_approval') {
    throw new Error('expected a proposal routed for approval');
  }
  return { action: result.action, plan: stored.plan };
};
