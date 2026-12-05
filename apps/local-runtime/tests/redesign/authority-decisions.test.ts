import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  appendAuditRecord,
  makeAuditPersistence,
  AUDIT_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/audit/assembly';
import {
  grantId,
  ROUTE_REPLACE_OPERATION,
  routeMutationMaterial,
} from '@stendar/control/authority';
import {
  AUTHORITY_PERSISTENCE_DEFINITIONS,
  commitInitialRoutingGrant,
  runRouteChange,
  type AuthorityPersistenceAccess,
} from '@stendar/control/authority/assembly';
import {
  CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
import {
  type ControlChangeProposalV2,
  type ControlChangeRequest,
} from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import {
  createDecisionOwner,
  type DecisionResult,
} from '@stendar/control/authority/decisions/assembly';
import { defineCoordinatedTransition } from '@stendar/control/coordination';
import { makeCoordinator } from '@stendar/control/coordination/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { humanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  createIdentityOwner,
} from '@stendar/control/identity/assembly';
import {
  CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_PERSISTENCE_DEFINITIONS,
  createCredentialOwner,
} from '@stendar/control/identity/credentials/assembly';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  challengeLifetimeMilliseconds,
  SESSION_END_METHOD,
  decisionChallengeSigningBytes,
  defaultSessionLifetimeMinutes,
  sessionProofSigningBytes,
  type HumanSession,
  type HumanSessionService,
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  monotonicEpoch,
  type PassphraseDerivationResource,
  type TrustedClockResource,
} from '@stendar/control/resources';
import type { RouteMutation, RouteSelector } from '@stendar/control/authority';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import {
  expectOneWorkspaceCopyOfAuthorityRecord,
  exportSignedAuditLines,
  readHumanWorkspaceAuditView,
  type HumanWorkspaceAuditView,
} from '../fixtures/redesign/audit-chain.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import { matching } from '../../../../tests/matchers.js';
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 8, 23);
const runtime = 'runtime-control-change';
const digest = 'ab'.repeat(32);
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

const otherHuman = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-3',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: runtime,
  sessionId: 'session-other',
  authenticatedAt: '2026-09-23T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: ['approval_routing:manage'],
});

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const payloadDigest = (payload: Uint8Array): string =>
  createHash('sha256').update(payload).digest('hex');

const proofFor = (input: {
  readonly privateKey: KeyObject;
  readonly session: HumanSession;
  readonly payload: Uint8Array;
  readonly requestId: string;
  readonly methodId?: string;
}): SessionProof => {
  const fields = {
    runtimeInstanceId: input.session.runtimeInstanceId,
    sessionId: input.session.sessionId,
    use: { kind: 'method' as const, methodId: input.methodId ?? CHALLENGE_BEGIN_METHOD },
    payloadDigest: payloadDigest(input.payload),
    requestId: input.requestId,
    clientTimestamp: '2026-09-23T00:00:00.000Z',
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), input.privateKey) };
};

interface Harness {
  readonly databasePath: string;
  readonly owner: ReturnType<typeof createControlChangeOwner>;
  readonly decisions: ReturnType<typeof createDecisionOwner>;
  readonly sessions: HumanSessionService;
  readonly session: HumanSession;
  readonly otherSession: HumanSession;
  readonly privateKey: KeyObject;
  readonly principal: ReturnType<typeof HumanSessionPrincipalContextSchema.parse>;
  readonly clock: {
    readonly advance: (milliseconds: number) => void;
    readonly setStatus: (status: 'trusted' | 'clock_uncertain') => void;
    readonly stepOnEveryReading: (milliseconds: number) => void;
  };
  readonly installRoute: (selector: RouteSelector, primaryHumanId?: string) => Promise<void>;
  readonly execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>;
  readonly query: (
    sql: string,
    parameters?: readonly unknown[],
  ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
  readonly failAudit: { current: boolean };
  readonly nextRequestId: () => string;
  readonly exportSignedAudit: (scope: string) => ReturnType<typeof exportSignedAuditLines>;
  readonly auditView: (workspaceId: string) => Promise<HumanWorkspaceAuditView>;
}

const withDecisions = async <A>(run: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-decision-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  let wall = start;
  let step = 0;
  let readings = 0;
  let status: 'trusted' | 'clock_uncertain' = 'trusted';
  const reading = (): number => {
    readings += 1;
    return wall + readings * step;
  };
  const clock = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('decision-epoch')),
    monotonicNow: () => Effect.succeed(reading()),
    wallClockNow: () => Effect.succeed(reading()),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: wall,
        monotonicMilliseconds: wall,
        monotonicEpoch: monotonicEpoch('decision-epoch'),
        status,
        lastTrustedWallClockMilliseconds: wall,
      }),
  } satisfies TrustedClockResource;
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
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        const access: AuthorityPersistenceAccess = {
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
              ...CREDENTIAL_PERSISTENCE_DEFINITIONS,
              ...CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
              ...CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
              ...CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            resource
              .writeTransaction(context)
              .execute(
                "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-1', 'Avery', 'active', 1, '2026-09-23T00:00:00.000Z')",
              );
            resource
              .writeTransaction(context)
              .execute(
                "INSERT INTO stendar_identity_workspaces (id, state) VALUES ('default', 'open')",
              );
            resource
              .writeTransaction(context)
              .execute(
                "INSERT INTO stendar_identity_memberships (workspace_id, human_id) VALUES ('default', 'human-1')",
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
        yield* resource.write((context) =>
          Effect.sync(() => {
            commitInitialRoutingGrant(context, {
              access,
              grantId: grantId('grant-initial'),
              humanId: enrolledHuman,
            });
          }),
        );
        const sessions: HumanSessionService = yield* acquireHumanSessions({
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
        const login = Effect.gen(function* () {
          const { privateKey, publicKey } = generateKeyPairSync('ed25519');
          const begun = yield* sessions.beginAuthentication({
            humanId: enrolledHuman,
            clientPublicKey: rawPublicKey(publicKey),
          });
          if (begun.kind !== 'challenge')
            throw new Error(`expected authentication ${JSON.stringify(begun)}`);
          const completed = yield* sessions.completeAuthentication({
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
          if (completed.kind !== 'authenticated') {
            throw new Error(`expected session ${JSON.stringify(completed)}`);
          }
          return { session: completed.session, privateKey };
        });
        const authenticated = yield* login;
        const otherLogin = yield* login;
        const privateKey = authenticated.privateKey;
        const persistence = makeAuditPersistence({ resource, access });
        const failAudit = { current: false };
        const append = (
          context: Parameters<typeof appendAuditRecord>[0],
          record: Parameters<typeof appendAuditRecord>[1]['record'],
        ) => {
          if (failAudit.current && record.eventType === 'authority.control-change.decide') {
            throw new Error('audit failed');
          }
          appendAuditRecord(context, { persistence, record });
        };
        const owner = createControlChangeOwner({
          activeGrants: noActiveGrants,
          resource,
          access,
          clock,
          runtimeInstanceId: runtime,
          appendAudit: append,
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
          appendAudit: append,
        });
        let requestNumber = 0;
        const nextRequestId = () => {
          requestNumber += 1;
          return `decision-${requestNumber}`;
        };
        const installRoute = async (selector: RouteSelector, primaryHumanId = 'human-1') => {
          const mutation: RouteMutation = {
            operation: ROUTE_REPLACE_OPERATION,
            selector,
            expectedRevision: null,
            primaryHumanId,
            fallback: { kind: 'none' },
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
            requestId: nextRequestId(),
          });
          const challenge = await Effect.runPromise(
            sessions.beginChallenge({
              proof,
              payload,
              operation: mutation.operation,
              materialVersions: material,
            }),
          );
          if (challenge.kind !== 'challenge') {
            throw new Error(`expected decision challenge ${JSON.stringify(challenge)}`);
          }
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
          const replaced = await Effect.runPromise(
            runRouteChange({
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
              },
              recordedAt: '2026-09-23T00:00:00.000Z',
            }),
          );
          if (replaced.kind !== 'replaced') {
            throw new Error(`route was not replaced ${JSON.stringify(replaced)}`);
          }
        };
        const principal = HumanSessionPrincipalContextSchema.parse({
          kind: 'human-session',
          humanId: 'human-1',
          authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
          runtimeInstanceId: runtime,
          sessionId: 'session-manager',
          authenticatedAt: authenticated.session.authenticatedAt,
          authorityEpoch: authenticated.session.authorityEpoch,
          workspaceId: 'default',
          scopes: ['approval_routing:manage'],
        });
        return yield* Effect.promise(() =>
          run({
            databasePath,
            owner,
            decisions,
            sessions,
            session: authenticated.session,
            otherSession: otherLogin.session,
            privateKey,
            principal,
            clock: {
              advance: (milliseconds) => {
                wall += milliseconds;
              },
              setStatus: (next) => {
                status = next;
              },
              stepOnEveryReading: (milliseconds) => {
                step = milliseconds;
              },
            },
            installRoute,
            execute: (sql, parameters) =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => {
                    resource.writeTransaction(context).execute(sql, parameters);
                  }),
                ),
              ),
            query: (sql, parameters) =>
              Effect.runPromise(
                resource.read((context) =>
                  Effect.sync(() => resource.readTransaction(context).queryRows(sql, parameters)),
                ),
              ),
            failAudit,
            nextRequestId,
            exportSignedAudit: (scope) =>
              exportSignedAuditLines({ resource, access, stateDirectory: directory, scope }),
            auditView: (workspaceId) =>
              readHumanWorkspaceAuditView({
                resource,
                access,
                stateDirectory: directory,
                workspaceId,
              }),
          }),
        );
      }),
    ),
  );
};

const issueBody = (idempotencyKey: string) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  operationId: 'authority.control-change.create',
  operationContractDigest: digest,
  proposal: {
    kind: 'issue_credential' as const,
    principalKind: 'agent' as const,
    displayName: 'Agent',
    scopes: ['books.read'],
    expiresAt: '2027-01-01T00:00:00.000Z',
  },
});

const expiringIssueBody = (idempotencyKey: string, afterMilliseconds: number) => {
  const body = issueBody(idempotencyKey);
  return {
    ...body,
    proposal: { ...body.proposal, expiresAt: new Date(start + afterMilliseconds).toISOString() },
  };
};

const acceptRequest = async (
  owner: Harness['owner'],
  body: unknown,
  principal: typeof agent = agent,
): Promise<ControlChangeRequest<ControlChangeProposalV2>> => {
  const result = await Effect.runPromise(owner.create({ principal, body }));
  if (result.kind !== 'accepted') throw new Error(`expected acceptance ${JSON.stringify(result)}`);
  return result.request;
};

const prepared = async (harness: Harness, body: unknown = issueBody('idem-decision')) => {
  await harness.installRoute({ kind: 'global' });
  return acceptRequest(harness.owner, body);
};

const beginFor = async (
  harness: Harness,
  request: ControlChangeRequest<ControlChangeProposalV2>,
) => {
  const material = decisionChallengeMaterial(request);
  const payload = canonicalJsonBytes({
    materialVersions: material,
    operation: CONTROL_CHANGE_DECIDE_OPERATION,
  });
  const proof = proofFor({
    privateKey: harness.privateKey,
    session: harness.session,
    payload,
    requestId: harness.nextRequestId(),
  });
  const begun = await Effect.runPromise(
    harness.decisions.beginDecision({
      principal: harness.principal,
      requestId: request.id,
      sessionId: harness.session.sessionId,
      proof,
    }),
  );
  if (begun.kind !== 'begun') throw new Error(`expected challenge ${JSON.stringify(begun)}`);
  const signature = signBytes(
    decisionChallengeSigningBytes({
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      operation: CONTROL_CHANGE_DECIDE_OPERATION,
      materialVersions: material,
      humanId: harness.session.humanId,
      admissionEpoch: harness.session.admissionEpoch,
      runtimeInstanceId: harness.session.runtimeInstanceId,
    }),
    harness.privateKey,
  );
  return { begun, signature, material };
};

const signed = (proof: {
  readonly begun: { readonly challengeId: string; readonly challenge: Uint8Array };
  readonly signature: Uint8Array;
}) => ({
  challengeId: proof.begun.challengeId,
  challenge: proof.begun.challenge,
  signature: proof.signature,
});

const decide = (
  harness: Harness,
  request: ControlChangeRequest<ControlChangeProposalV2>,
  proof: {
    readonly challengeId: string;
    readonly challenge: Uint8Array;
    readonly signature: Uint8Array;
  },
  input?: {
    readonly outcome?: 'accepted' | 'rejected' | 'changes_requested';
    readonly expectedRecordVersion?: number;
    readonly expectedRevisionDigest?: string;
    readonly expectedAssignmentVersion?: number;
    readonly principal?: unknown;
    readonly sessionId?: string;
  },
) =>
  Effect.runPromise(
    harness.decisions.decide({
      principal: input?.principal ?? harness.principal,
      requestId: request.id,
      sessionId: input?.sessionId ?? harness.session.sessionId,
      expectedRecordVersion: input?.expectedRecordVersion ?? request.recordVersion,
      expectedRevisionDigest: input?.expectedRevisionDigest ?? request.revisionDigest,
      expectedAssignmentVersion:
        input?.expectedAssignmentVersion ?? request.assignment?.version ?? 0,
      outcome: input?.outcome ?? 'accepted',
      challengeId: proof.challengeId,
      challenge: proof.challenge,
      signature: proof.signature,
    }),
  );

const credentialCount = async (harness: Harness) => {
  const rows = await harness.query('SELECT COUNT(*) AS count FROM stendar_identity_credentials');
  return Number(rows[0]?.count);
};

const decisionRows = (harness: Harness) =>
  harness.query(
    'SELECT outcome, credential_id, request_id FROM stendar_authority_decisions_v2 ORDER BY request_id',
  );

const requestState = async (harness: Harness, requestId: string) => {
  const rows = await harness.query(
    'SELECT state FROM stendar_authority_control_change_requests_v2 WHERE id = ?',
    [requestId],
  );
  return rows[0]?.state;
};

const waitForOutput = (child: ChildProcess, marker: string): Promise<void> =>
  new Promise((resolve, reject) => {
    let output = '';
    const capture = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.includes(marker)) {
        resolve();
      }
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    child.once('exit', (code, signal) => {
      reject(new Error(`child exited ${code ?? signal} before ${marker}: ${output}`));
    });
  });

const inspect = async (databasePath: string, sql: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        return yield* resource.read((context) =>
          Effect.sync(() => resource.readTransaction(context).queryRows(sql)),
        );
      }),
    ),
  );

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('authority decisions', () => {
  it('returns the issuance secret once and a repeated decide has no secret', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness);
      const proof = await beginFor(harness, request);
      const decided = await decide(harness, request, signed(proof));
      expect(decided.kind).toBe('decided');
      if (decided.kind !== 'decided') return;
      expect(decided.outcome).toBe('accepted');
      expect(decided.secret).not.toBeNull();
      if (decided.secret === null) return;
      const secret = decided.secret.reveal();
      expect(() => decided.secret?.reveal()).toThrow('credential secret was already revealed');
      expect(secret).toMatch(/^stendar_credential_ncr_[0-9a-f]{32}_[A-Za-z0-9_-]{43}$/u);
      expect(decided.credentialId).toMatch(/^ncr_[0-9a-f]{32}$/u);
      expect(await credentialCount(harness)).toBe(1);
      const repeated = await decide(harness, request, signed(proof));
      expect(repeated.kind).toBe('already_decided');
      expect(JSON.stringify(repeated)).not.toContain(secret);
      expect(readFileSync(harness.databasePath).toString('utf8')).not.toContain(secret);
      expect(await decisionRows(harness)).toEqual([
        { outcome: 'accepted', credential_id: decided.credentialId, request_id: request.id },
      ]);
    });
  });

  it('names the deciding human and the issued credential of a new decide record in the signed authority export', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness);
      const decided = await decide(harness, request, signed(await beginFor(harness, request)));
      if (decided.kind !== 'decided') throw new Error(`expected a decision ${decided.kind}`);

      const decideLines = (await harness.exportSignedAudit('authority')).filter(
        (line) => line.eventType === 'authority.control-change.decide',
      );

      expect(decideLines).toEqual([
        matching.objectContaining({
          evidence: matching.objectContaining({
            stendarAttribution: {
              actorId: 'human-1',
              subjectCredentialIds: [decided.credentialId],
            },
          }),
        }),
      ]);
    });
  });

  it('records the issued principal, credential and bound OS account in the default audit in the decision that issues it', async () => {
    await withDecisions(async (harness) => {
      const body = issueBody('idem-os-account');
      const request = await prepared(harness, {
        ...body,
        proposal: { ...body.proposal, osAccount: { uid: 1001, name: 'agent-one' } },
      });
      const unbound = await acceptRequest(harness.owner, issueBody('idem-unbound'));
      const decided = await decide(harness, request, signed(await beginFor(harness, request)));
      const plain = await decide(harness, unbound, signed(await beginFor(harness, unbound)));
      if (decided.kind !== 'decided' || plain.kind !== 'decided') {
        throw new Error('expected both decisions');
      }

      const issuedLines = (await harness.exportSignedAudit('default')).filter(
        (line) => line.eventType === 'identity.credential.issued',
      );

      expect(issuedLines.map((line) => line.evidence)).toEqual([
        {
          credentialId: decided.credentialId,
          principalId: matching.stringMatching(/^nhp_[0-9a-f]{32}$/u),
          osAccount: { uid: 1001, name: 'agent-one' },
          stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [decided.credentialId] },
        },
        {
          credentialId: plain.credentialId,
          principalId: matching.stringMatching(/^nhp_[0-9a-f]{32}$/u),
          osAccount: null,
          stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [plain.credentialId] },
        },
      ]);
    });
  });

  it('lets the default workspace human read and export a workspace copy of each decide record that names its authority record', async () => {
    await withDecisions(async (harness) => {
      const accepted = await prepared(harness, issueBody('idem-copy-accept'));
      const acceptedDecision = await decide(
        harness,
        accepted,
        signed(await beginFor(harness, accepted)),
      );
      const rejected = await acceptRequest(harness.owner, issueBody('idem-copy-reject'));
      const rejectedDecision = await decide(
        harness,
        rejected,
        signed(await beginFor(harness, rejected)),
        { outcome: 'rejected' },
      );
      expect([acceptedDecision, rejectedDecision]).toMatchObject([
        { kind: 'decided', outcome: 'accepted' },
        { kind: 'decided', outcome: 'rejected' },
      ]);
      const view = await harness.auditView('default');

      for (const request of [accepted, rejected]) {
        expectOneWorkspaceCopyOfAuthorityRecord(view, {
          workspaceId: 'default',
          eventType: 'authority.control-change.decide',
          evidence: { requestId: request.id },
          authorityEvidenceKeys: [
            'requestId',
            'recordVersion',
            'decisionEpoch',
            'category',
            'revisionDigest',
            'state',
            'outcome',
            'methodClass',
            'stendarAttribution',
          ],
        });
      }
    });
  });

  it('puts the request version, disclosure digest, revision digest, and allowed decisions on the prompt', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-prompt'));
      const proof = await beginFor(harness, request);
      expect(proof.begun.expiresAt).toBe(
        new Date(start + challengeLifetimeMilliseconds).toISOString(),
      );
      expect(proof.begun.prompt).toMatchObject({
        requestVersion: request.recordVersion,
        disclosureDigest: request.disclosureDigest,
        revisionDigest: request.revisionDigest,
        allowedDecisions: ['accepted', 'rejected'],
        route: { assignmentVersion: 1 },
      });
      expect(JSON.stringify(proof.begun.prompt)).not.toContain('stendar_credential_');
    });
  });

  it('replaces scopes when the expected credential version matches', async () => {
    await withDecisions(async (harness) => {
      const issued = await prepared(harness, issueBody('idem-scope-base'));
      const issuedProof = await beginFor(harness, issued);
      const created = await decide(harness, issued, signed(issuedProof));
      if (created.kind !== 'decided' || created.credentialId === null) {
        throw new Error('expected the issued credential');
      }
      const scopeRequest = await acceptRequest(harness.owner, {
        idempotencyKey: 'idem-scope',
        callerRequestId: 'caller-idem-scope',
        operationId: 'authority.control-change.create',
        operationContractDigest: digest,
        proposal: {
          kind: 'change_credential_scopes',
          credentialId: created.credentialId,
          scopes: ['books.write'],
          expectedCredentialVersion: 1,
        },
      });
      const proof = await beginFor(harness, scopeRequest);
      const changed = await decide(harness, scopeRequest, signed(proof));
      expect(changed.kind).toBe('decided');
      const rows = await harness.query(
        'SELECT scopes_json, version FROM stendar_identity_credentials WHERE id = ?',
        [created.credentialId],
      );
      expect(rows).toEqual([{ scopes_json: '["books.write"]', version: 2 }]);
    });
  });

  it('returns action_stale and leaves scopes when the credential version differs', async () => {
    await withDecisions(async (harness) => {
      const issued = await prepared(harness, issueBody('idem-stale-base'));
      const issuedProof = await beginFor(harness, issued);
      const created = await decide(harness, issued, signed(issuedProof));
      if (created.kind !== 'decided' || created.credentialId === null) {
        throw new Error('expected the issued credential');
      }
      const scopeRequest = await acceptRequest(harness.owner, {
        idempotencyKey: 'idem-stale-scope',
        callerRequestId: 'caller-idem-stale-scope',
        operationId: 'authority.control-change.create',
        operationContractDigest: digest,
        proposal: {
          kind: 'change_credential_scopes',
          credentialId: created.credentialId,
          scopes: ['books.write'],
          expectedCredentialVersion: 2,
        },
      });
      const proof = await beginFor(harness, scopeRequest);
      expect(await decide(harness, scopeRequest, signed(proof))).toMatchObject({
        kind: 'action_stale',
      });
      const rows = await harness.query(
        'SELECT scopes_json, version FROM stendar_identity_credentials WHERE id = ?',
        [created.credentialId],
      );
      expect(rows).toEqual([{ scopes_json: '["books.read"]', version: 1 }]);
      expect(await requestState(harness, scopeRequest.id)).toBe('pending');
    });
  });

  it('returns action_stale for a stale record version and applies nothing', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-record'));
      const proof = await beginFor(harness, request);
      expect(
        await decide(harness, request, signed(proof), {
          expectedRecordVersion: request.recordVersion + 1,
        }),
      ).toMatchObject({ kind: 'action_stale' });
      expect(await credentialCount(harness)).toBe(0);
      expect(await requestState(harness, request.id)).toBe('pending');
    });
  });

  it('returns assignment_stale for a stale assignment version and applies nothing', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-assignment'));
      const proof = await beginFor(harness, request);
      expect(
        await decide(harness, request, signed(proof), { expectedAssignmentVersion: 2 }),
      ).toMatchObject({ kind: 'assignment_stale' });
      expect(await credentialCount(harness)).toBe(0);
      expect(await decisionRows(harness)).toEqual([]);
    });
  });

  it('returns challenge_expired after the challenge is consumed and leaves the request pending', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-consumed'));
      const proof = await beginFor(harness, request);
      const coordinator = makeCoordinator(harness.sessions.resource);
      const transition = defineCoordinatedTransition({
        id: 'authority.decision-challenge-consume',
        operations: [
          (
            context: Parameters<HumanSessionService['consumeDecisionChallenge']>[0],
            consumption: Parameters<HumanSessionService['consumeDecisionChallenge']>[1],
          ) => {
            const consumed = harness.sessions.consumeDecisionChallenge(context, consumption);
            if (consumed.kind === 'rejected') throw new Error(`challenge ${consumed.reason}`);
          },
          () => undefined,
        ] as const,
      });
      await Effect.runPromise(
        coordinator.execute(transition, [
          {
            challengeId: proof.begun.challengeId,
            signature: proof.signature,
            operation: CONTROL_CHANGE_DECIDE_OPERATION,
            materialVersions: proof.material,
            humanId: humanId('human-1'),
            sessionId: harness.session.sessionId,
            callerClock: 'transaction-only',
          },
          undefined,
        ]),
      );
      expect(await decide(harness, request, signed(proof))).toMatchObject({
        kind: 'challenge_expired',
      });
      expect(await requestState(harness, request.id)).toBe('pending');
      expect(await credentialCount(harness)).toBe(0);
    });
  });

  it('returns challenge_expired when the challenge lifetime has elapsed and the session is still valid', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-challenge-expiry'));
      const proof = await beginFor(harness, request);
      harness.clock.advance(challengeLifetimeMilliseconds);
      expect(await decide(harness, request, signed(proof))).toMatchObject({
        kind: 'challenge_expired',
      });
      expect(await requestState(harness, request.id)).toBe('pending');
    });
  });

  it('returns requester_withdrawn and creates no credential after withdrawal', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-withdrawn'));
      const proof = await beginFor(harness, request);
      const withdrawn = await Effect.runPromise(harness.owner.withdraw(agent, request.id));
      expect(withdrawn.kind).toBe('requester_withdrawn');
      expect(await decide(harness, request, signed(proof))).toMatchObject({
        kind: 'requester_withdrawn',
      });
      expect(await credentialCount(harness)).toBe(0);
    });
  });

  it('records exactly one terminal state when accept and withdraw race', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-race'));
      const proof = await beginFor(harness, request);
      await Promise.all([
        decide(harness, request, signed(proof)),
        Effect.runPromise(harness.owner.withdraw(agent, request.id)),
      ]);
      const state = await requestState(harness, request.id);
      expect(['accepted', 'requester_withdrawn']).toContain(state);
      const audits = await harness.query(
        "SELECT event_type FROM stendar_audit_records WHERE scope = 'authority' AND event_type IN ('authority.control-change.decide', 'authority.control-change.withdraw', 'authority.control-change.expire')",
      );
      expect(audits).toHaveLength(1);
      expect(await decisionRows(harness)).toHaveLength(state === 'accepted' ? 1 : 0);
    });
  });

  it('returns unknown for a non-human begin or decide and mints no challenge', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-non-human'));
      const before = await Effect.runPromise(harness.sessions.readEphemeralState());
      const payload = canonicalJsonBytes({
        materialVersions: { recordVersion: 1 },
        operation: 'x',
      });
      const proof = proofFor({
        privateKey: harness.privateKey,
        session: harness.session,
        payload,
        requestId: harness.nextRequestId(),
      });
      expect(
        await Effect.runPromise(
          harness.decisions.beginDecision({
            principal: agent,
            requestId: request.id,
            sessionId: harness.session.sessionId,
            proof,
          }),
        ),
      ).toEqual({ kind: 'unknown' });
      expect(
        await decide(
          harness,
          request,
          {
            challengeId: 'hch_' + 'ab'.repeat(16),
            challenge: new Uint8Array(32),
            signature: new Uint8Array(64),
          },
          {
            principal: agent,
          },
        ),
      ).toEqual({ kind: 'unknown' });
      expect(await Effect.runPromise(harness.sessions.readEphemeralState())).toEqual(before);
    });
  });

  it('returns forbidden for an unassigned human decide and unknown for begin', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-unassigned'));
      const proof = await beginFor(harness, request);
      expect(
        await decide(harness, request, signed(proof), {
          principal: otherHuman,
          sessionId: 'session-other',
        }),
      ).toEqual({ kind: 'forbidden' });
      const payload = canonicalJsonBytes({
        materialVersions: proof.material,
        operation: CONTROL_CHANGE_DECIDE_OPERATION,
      });
      const otherProof = proofFor({
        privateKey: harness.privateKey,
        session: harness.session,
        payload,
        requestId: harness.nextRequestId(),
      });
      expect(
        await Effect.runPromise(
          harness.decisions.beginDecision({
            principal: otherHuman,
            requestId: request.id,
            sessionId: harness.session.sessionId,
            proof: otherProof,
          }),
        ),
      ).toEqual({ kind: 'unknown' });
      expect(await requestState(harness, request.id)).toBe('pending');
    });
  });

  it('returns forbidden when a route manager decides another humans request', async () => {
    await withDecisions(async (harness) => {
      await harness.execute(
        "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-2', 'Other', 'active', 1, '2026-09-23T00:00:00.000Z')",
      );
      await harness.installRoute({ kind: 'global' }, 'human-2');
      const request = await acceptRequest(harness.owner, issueBody('idem-manager'));
      expect(request.assignment).toMatchObject({ status: 'active' });
      expect(
        await decide(harness, request, {
          challengeId: `hch_${'ab'.repeat(16)}`,
          challenge: new Uint8Array(32),
          signature: new Uint8Array(64),
        }),
      ).toEqual({ kind: 'forbidden' });
      expect(await credentialCount(harness)).toBe(0);
    });
  });

  it('returns unsupported for reassign without writing', async () => {
    await withDecisions(async (harness) => {
      expect(await Effect.runPromise(harness.decisions.reassign())).toEqual({
        kind: 'unsupported',
      });
      expect(await decisionRows(harness)).toEqual([]);
    });
  });

  it('refuses and spends a challenge begun for one request when another request with the same proposal is decided with it', async () => {
    await withDecisions(async (harness) => {
      const first = await prepared(harness, issueBody('idem-bind-a'));
      const secondAgent = NonHumanCredentialPrincipalContextSchema.parse({
        kind: 'non-human-credential',
        principalId: 'agent-2',
        principalKind: 'agent',
        credentialId: 'credential-agent-2',
        expiresAt: '2027-01-01T00:00:00.000Z',
        revocationVersion: 1,
        workspaceId: 'default',
        scopes: ['credentials.issue'],
      });
      const second = await acceptRequest(harness.owner, issueBody('idem-bind-b'), secondAgent);
      expect(second.id).not.toBe(first.id);
      expect(second.revisionDigest).toBe(first.revisionDigest);
      const proof = await beginFor(harness, first);
      expect(await decide(harness, second, signed(proof))).toMatchObject({
        kind: 'challenge_expired',
      });
      expect(await credentialCount(harness)).toBe(0);
      expect(await requestState(harness, second.id)).toBe('pending');
      expect(await openChallenges(harness)).toBe(0);
    });
  });

  it('does not accept a proof whose challenge bytes were not signed by the live session', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-bytes'));
      const proof = await beginFor(harness, request);
      const swapped = { ...signed(proof), challenge: new Uint8Array(32) };
      expect(await decide(harness, request, swapped)).toMatchObject({ kind: 'challenge_expired' });
      expect(await requestState(harness, request.id)).toBe('pending');
      expect(await decide(harness, request, signed(proof))).toMatchObject({ kind: 'decided' });
    });
  });

  it('rolls back a decision and its authority record when the workspace copy cannot be appended', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-copy-fault'));
      const proof = await beginFor(harness, request);
      await harness.execute(
        "CREATE TRIGGER fail_workspace_audit_insert BEFORE INSERT ON stendar_audit_records WHEN NEW.scope = 'default' BEGIN SELECT RAISE(ABORT, 'injected workspace audit fault'); END",
      );
      await expect(decide(harness, request, signed(proof))).rejects.toMatchObject({
        _tag: 'StorageTransactionError',
      });
      expect(await requestState(harness, request.id)).toBe('pending');
      expect(await decisionRows(harness)).toEqual([]);
      expect(
        await harness.query(
          "SELECT id FROM stendar_audit_records WHERE event_type = 'authority.control-change.decide'",
        ),
      ).toEqual([]);
    });
  });

  it('rolls back the decision, credential, and audit when audit fails after the identity write', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-audit'));
      const proof = await beginFor(harness, request);
      harness.failAudit.current = true;
      await expect(decide(harness, request, signed(proof))).rejects.toThrow('audit failed');
      harness.failAudit.current = false;
      expect(await credentialCount(harness)).toBe(0);
      expect(await decisionRows(harness)).toEqual([]);
      expect(await requestState(harness, request.id)).toBe('pending');
      const recovered = await decide(harness, request, signed(proof));
      expect(recovered.kind).toBe('decided');
      expect(await credentialCount(harness)).toBe(1);
    });
  });

  it('records the secret-knowledge method class of a CLI passphrase session in the control-change decision record and in the decide audit evidence', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-method-class'));
      const decided = await decide(harness, request, signed(await beginFor(harness, request)), {
        outcome: 'rejected',
      });

      expect(decided).toMatchObject({ kind: 'decided', outcome: 'rejected' });
      expect(
        await harness.query(
          'SELECT session_id, method_class FROM stendar_authority_decisions_v2 WHERE request_id = ?',
          [request.id],
        ),
      ).toStrictEqual([
        { session_id: harness.session.sessionId, method_class: 'secret-knowledge' },
      ]);
      const audits = await harness.query(
        "SELECT evidence_json FROM stendar_audit_records WHERE scope = 'authority' AND event_type = 'authority.control-change.decide'",
      );
      expect(audits).toHaveLength(1);
      expect(JSON.parse(String(audits[0]?.evidence_json))).toMatchObject({
        requestId: request.id,
        outcome: 'rejected',
        methodClass: 'secret-knowledge',
      });
    });
  });

  it('records rejected and leaves the credential set unchanged', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-reject'));
      const proof = await beginFor(harness, request);
      const rejected = await decide(harness, request, signed(proof), { outcome: 'rejected' });
      expect(rejected).toMatchObject({
        kind: 'decided',
        outcome: 'rejected',
        credentialId: null,
        secret: null,
      });
      expect(await credentialCount(harness)).toBe(0);
      expect(await requestState(harness, request.id)).toBe('rejected');
      expect(await decisionRows(harness)).toEqual([
        { outcome: 'rejected', credential_id: null, request_id: request.id },
      ]);
    });
  });

  it('revokes and restores a route-management grant at the expected version', async () => {
    await withDecisions(async (harness) => {
      await harness.installRoute({ kind: 'global' });
      const revoke = await acceptRequest(harness.owner, {
        idempotencyKey: 'idem-revoke',
        callerRequestId: 'caller-idem-revoke',
        operationId: 'authority.control-change.create',
        operationContractDigest: digest,
        proposal: {
          kind: 'change_route_management_grant',
          targetHumanId: 'human-1',
          change: 'revoke',
          expectedGrantVersion: 1,
        },
      });
      const revokeProof = await beginFor(harness, revoke);
      expect(await decide(harness, revoke, signed(revokeProof))).toMatchObject({
        kind: 'decided',
        outcome: 'accepted',
      });
      expect(
        await harness.query('SELECT version, revoked_at FROM stendar_authority_grants'),
      ).toMatchObject([{ version: 2, revoked_at: '2026-09-23T00:00:00.000Z' }]);
      const restore = await acceptRequest(harness.owner, {
        idempotencyKey: 'idem-restore',
        callerRequestId: 'caller-idem-restore',
        operationId: 'authority.control-change.create',
        operationContractDigest: digest,
        proposal: {
          kind: 'change_route_management_grant',
          targetHumanId: 'human-1',
          change: 'grant',
          expectedGrantVersion: 2,
        },
      });
      const restoreProof = await beginFor(harness, restore);
      expect(await decide(harness, restore, signed(restoreProof))).toMatchObject({
        kind: 'decided',
      });
      expect(
        await harness.query('SELECT version, revoked_at FROM stendar_authority_grants'),
      ).toEqual([{ version: 3, revoked_at: null }]);
    });
  });

  it('returns action_stale when the grant version does not match', async () => {
    await withDecisions(async (harness) => {
      await harness.installRoute({ kind: 'global' });
      const request = await acceptRequest(harness.owner, {
        idempotencyKey: 'idem-grant-stale',
        callerRequestId: 'caller-idem-grant-stale',
        operationId: 'authority.control-change.create',
        operationContractDigest: digest,
        proposal: {
          kind: 'change_route_management_grant',
          targetHumanId: 'human-1',
          change: 'revoke',
          expectedGrantVersion: 2,
        },
      });
      const proof = await beginFor(harness, request);
      expect(await decide(harness, request, signed(proof))).toMatchObject({ kind: 'action_stale' });
      expect(
        await harness.query('SELECT version, revoked_at FROM stendar_authority_grants'),
      ).toEqual([{ version: 1, revoked_at: null }]);
    });
  });

  it('returns unsupported for changes_requested and applies nothing', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-changes'));
      const proof = await beginFor(harness, request);
      expect(
        await decide(harness, request, signed(proof), { outcome: 'changes_requested' }),
      ).toEqual({
        kind: 'unsupported',
      });
      expect(await requestState(harness, request.id)).toBe('pending');
      expect(await credentialCount(harness)).toBe(0);
    });
  });

  it('returns authentication_required when the authenticator revocation version changes', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-revoked'));
      const proof = await beginFor(harness, request);
      await harness.execute(
        'UPDATE stendar_identity_passphrase_authenticators SET revocation_version = revocation_version + 1 WHERE human_id = ?',
        ['human-1'],
      );
      expect(await decide(harness, request, signed(proof))).toEqual({
        kind: 'authentication_required',
      });
      expect(await requestState(harness, request.id)).toBe('pending');
      expect(await credentialCount(harness)).toBe(0);
    });
  });

  it('returns clock_uncertain and does not expire or decide while the clock is uncertain', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-clock'));
      const proof = await beginFor(harness, request);
      harness.clock.advance(24 * 60 * 60 * 1000);
      harness.clock.setStatus('clock_uncertain');
      expect(await decide(harness, request, signed(proof))).toEqual({ kind: 'clock_uncertain' });
      const material = decisionChallengeMaterial(request);
      const payload = canonicalJsonBytes({
        materialVersions: material,
        operation: CONTROL_CHANGE_DECIDE_OPERATION,
      });
      expect(
        await Effect.runPromise(
          harness.decisions.beginDecision({
            principal: harness.principal,
            requestId: request.id,
            sessionId: harness.session.sessionId,
            proof: proofFor({
              privateKey: harness.privateKey,
              session: harness.session,
              payload,
              requestId: harness.nextRequestId(),
            }),
          }),
        ),
      ).toEqual({ kind: 'clock_uncertain' });
      expect(await requestState(harness, request.id)).toBe('pending');
      expect(await credentialCount(harness)).toBe(0);
    });
  });

  it('expires a request whose approval deadline has passed and writes no decision', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-lock-expire'));
      const proof = await beginFor(harness, request);
      await harness.execute(
        'UPDATE stendar_authority_control_change_requests_v2 SET expires_at = ? WHERE id = ?',
        ['2026-09-23T00:00:00.000Z', request.id],
      );
      expect(await decide(harness, request, signed(proof))).toMatchObject({
        kind: 'approval_expired',
      });
      expect(await requestState(harness, request.id)).toBe('approval_expired');
      expect(await credentialCount(harness)).toBe(0);
      expect(await decisionRows(harness)).toEqual([]);
    });
  });

  it('returns authentication_required and writes nothing when the human ended the session after beginning the challenge', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-lock-session'));
      const proof = await beginFor(harness, request);
      const payload = canonicalJsonBytes({ end: 'decide' });
      const ended = await Effect.runPromise(
        harness.sessions.endSession({
          payload,
          proof: proofFor({
            privateKey: harness.privateKey,
            session: harness.session,
            payload,
            requestId: harness.nextRequestId(),
            methodId: SESSION_END_METHOD,
          }),
        }),
      );
      expect(ended).toMatchObject({ kind: 'ended' });
      expect(await decide(harness, request, signed(proof))).toEqual({
        kind: 'authentication_required',
      });
      expect(await requestState(harness, request.id)).toBe('pending');
      expect(await credentialCount(harness)).toBe(0);
      expect(await decisionRows(harness)).toEqual([]);
    });
  });

  it('times the whole decide from one clock reading, so a clock that moves on every reading records one time', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-lock-clock'));
      const proof = await beginFor(harness, request);
      harness.clock.stepOnEveryReading(1);
      const decided = await decide(harness, request, signed(proof));
      expect(decided.kind).toBe('decided');
      const recorded = await harness.query(
        "SELECT recorded_at FROM stendar_audit_records WHERE event_type = 'authority.control-change.decide'",
      );
      const issued = await harness.query(
        'SELECT issued_at, expires_at FROM stendar_identity_credentials',
      );
      expect(new Set(recorded.map((row) => String(row.recorded_at))).size).toBe(1);
      expect(issued).toHaveLength(1);
      expect(String(issued[0]?.issued_at)).toBe(String(recorded[0]?.recorded_at));
      expect(Date.parse(String(issued[0]?.expires_at))).toBeGreaterThan(
        Date.parse(String(issued[0]?.issued_at)),
      );
    });
  });

  it('returns authentication_required when the session lifetime has elapsed', async () => {
    await withDecisions(async (harness) => {
      const request = await prepared(harness, issueBody('idem-session'));
      const proof = await beginFor(harness, request);
      harness.clock.advance(defaultSessionLifetimeMinutes * 60_000 + 1);
      expect(await decide(harness, request, signed(proof))).toEqual({
        kind: 'authentication_required',
      });
      expect(await requestState(harness, request.id)).toBe('pending');
    });
  });

  it('discards an uncommitted decision when the writing process is killed', async () => {
    const databasePath = await withDecisions(async (harness) => {
      await prepared(harness, issueBody('idem-crash'));
      return harness.databasePath;
    });
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        new URL('./authority-decision-crash-child.ts', import.meta.url).pathname,
        databasePath,
      ],
      { cwd: new URL('.', import.meta.url).pathname, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    await waitForOutput(child, 'held');
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
    });
    const requests = await inspect(
      databasePath,
      'SELECT state FROM stendar_authority_control_change_requests_v2',
    );
    const credentials = await inspect(
      databasePath,
      'SELECT COUNT(*) AS count FROM stendar_identity_credentials',
    );
    const decisions = await inspect(
      databasePath,
      'SELECT COUNT(*) AS count FROM stendar_authority_decisions_v2',
    );
    const audits = await inspect(
      databasePath,
      "SELECT COUNT(*) AS count FROM stendar_audit_records WHERE event_type = 'authority.control-change.decide'",
    );
    expect(requests).toEqual([{ state: 'pending' }]);
    expect(credentials).toEqual([{ count: 0 }]);
    expect(decisions).toEqual([{ count: 0 }]);
    expect(audits).toEqual([{ count: 0 }]);
  });
});

type RefusedControlChange = Exclude<DecisionResult['kind'], 'decided'>;

type DecideOptions = Parameters<typeof decide>[3];

interface ControlChangeRefusal {
  readonly cause: string;
  readonly body?: (idempotencyKey: string) => unknown;
  readonly refuse: (
    harness: Harness,
    request: ControlChangeRequest<ControlChangeProposalV2>,
  ) => Promise<unknown>;
  readonly options: DecideOptions | ((harness: Harness) => DecideOptions);
  readonly openAfter: 0 | 1;
  readonly because: string;
}

type ControlChangeRefusalCauses = Readonly<
  Record<RefusedControlChange, readonly [ControlChangeRefusal, ...ControlChangeRefusal[]]>
>;

const spent = 'the daemon spends the challenge of a refused decision';
const nothingToRefuse = () => Promise.resolve(undefined);

const controlChangeRefusals: ControlChangeRefusalCauses = {
  unknown: [
    {
      cause: 'an agent credential decides for a human',
      refuse: nothingToRefuse,
      options: { principal: agent },
      openAfter: 1,
      because: 'an agent credential never holds a human decision challenge',
    },
  ],
  forbidden: [
    {
      cause: 'another human decides',
      refuse: nothingToRefuse,
      options: { principal: otherHuman, sessionId: 'session-other' },
      openAfter: 1,
      because: 'the caller is not the human the challenge was begun for',
    },
  ],
  unsupported: [
    {
      cause: 'the client asks for changes on a request that cannot take them',
      refuse: nothingToRefuse,
      options: { outcome: 'changes_requested' },
      openAfter: 0,
      because: spent,
    },
  ],
  already_decided: [
    {
      cause: 'another decision committed first and this attempt rolled back',
      refuse: async (harness, request) => {
        const first = await beginFor(harness, request);
        return decide(harness, request, signed(first));
      },
      options: {},
      openAfter: 0,
      because: spent,
    },
  ],
  requester_withdrawn: [
    {
      cause: 'the agent withdrew its request',
      refuse: (harness, request) => Effect.runPromise(harness.owner.withdraw(agent, request.id)),
      options: {},
      openAfter: 0,
      because: spent,
    },
  ],
  approval_expired: [
    {
      cause: 'the request passed the time it could be approved',
      refuse: (harness, request) =>
        harness.execute(
          'UPDATE stendar_authority_control_change_requests_v2 SET expires_at = ? WHERE id = ?',
          ['2026-09-23T00:00:00.000Z', request.id],
        ),
      options: {},
      openAfter: 0,
      because: spent,
    },
  ],
  action_stale: [
    {
      cause: 'the client named a record version the daemon does not hold',
      refuse: nothingToRefuse,
      options: { expectedRecordVersion: 9 },
      openAfter: 0,
      because: spent,
    },
    {
      cause: 'the credential the proposal would issue expired while the decision was open',
      body: (idempotencyKey) => expiringIssueBody(idempotencyKey, 60_000),
      refuse: (harness) => Promise.resolve(harness.clock.advance(90_000)),
      options: {},
      openAfter: 0,
      because: spent,
    },
  ],
  assignment_stale: [
    {
      cause: 'the client named an assignment version the daemon does not hold',
      refuse: nothingToRefuse,
      options: { expectedAssignmentVersion: 9 },
      openAfter: 0,
      because: spent,
    },
  ],
  challenge_expired: [
    {
      cause: 'the client sent a signature the challenge does not carry',
      refuse: nothingToRefuse,
      options: {},
      openAfter: 1,
      because: 'the caller did not prove it holds the challenge',
    },
  ],
  authentication_required: [
    {
      cause: 'the client named a session the daemon does not hold',
      refuse: nothingToRefuse,
      options: { sessionId: `hse_${'ab'.repeat(16)}` },
      openAfter: 1,
      because: 'a session the daemon does not hold cannot present the challenge',
    },
    {
      cause: 'the client named another login of the same human',
      refuse: nothingToRefuse,
      options: (harness) => ({ sessionId: harness.otherSession.sessionId }),
      openAfter: 1,
      because: 'only the login that began the challenge presents it',
    },
  ],
  clock_uncertain: [
    {
      cause: 'the daemon lost trust in its clock',
      refuse: (harness) => Promise.resolve(harness.clock.setStatus('clock_uncertain')),
      options: {},
      openAfter: 0,
      because: 'the daemon discards its sessions and challenges while its clock is uncertain',
    },
  ],
};

const controlChangeRefusalCauses = Object.entries(controlChangeRefusals).flatMap(([kind, causes]) =>
  causes.map((refusal) => ({ kind, ...refusal })),
);

const openChallenges = async (harness: Harness): Promise<number> => {
  const ephemeral = await Effect.runPromise(harness.sessions.readEphemeralState());
  if (ephemeral.kind !== 'ephemeral') throw new Error(`expected ephemeral state ${ephemeral.kind}`);
  return ephemeral.challengeCount;
};

describe('control-change decision challenge accounting', () => {
  it.each(controlChangeRefusalCauses)(
    'leaves $openAfter decision challenges open when $kind refuses a decide because $cause, because $because',
    async ({ kind, body, refuse, options, openAfter }) => {
      await withDecisions(async (harness) => {
        const key = `idem-settle-${kind}`;
        const request = await prepared(harness, body === undefined ? issueBody(key) : body(key));
        const proof = await beginFor(harness, request);
        await refuse(harness, request);

        const result = await decide(
          harness,
          request,
          kind === 'challenge_expired'
            ? { ...signed(proof), signature: new Uint8Array(64) }
            : signed(proof),
          typeof options === 'function' ? options(harness) : options,
        );

        expect(result.kind).toBe(kind);
        expect(await openChallenges(harness)).toBe(openAfter);
      });
    },
  );
});
