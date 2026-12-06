import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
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
import type {
  ControlChangeProposalV2,
  ControlChangeRequest,
} from '@stendar/control/authority/control-changes';
import { createDecisionOwner } from '@stendar/control/authority/decisions/assembly';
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
  decisionChallengeSigningBytes,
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
  exportSignedAuditLines,
  readHumanWorkspaceAuditView,
  type HumanWorkspaceAuditView,
} from '../../../../control/tests/support/audit-chain.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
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
