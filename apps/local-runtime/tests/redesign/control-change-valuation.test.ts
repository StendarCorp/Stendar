import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendAuditRecord,
  makeAuditPersistence,
  AUDIT_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/audit/assembly';
import { grantId } from '@stendar/control/authority';
import {
  AUTHORITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentGlobalRoute,
  commitInitialRoutingGrant,
  createAuthorityOwner,
  type AuthorityPersistenceAccess,
} from '@stendar/control/authority/assembly';
import {
  CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_TABLES,
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
import type { ControlChangeRequestV2 } from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  controlChangeDecisionPrompt,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import {
  createDecisionOwner,
  type ControlChangeAcceptanceAppliers,
} from '@stendar/control/authority/decisions/assembly';
import { makeAuthorityOperationComposition } from '@stendar/control/authority/operations';
import { POLICY_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/policy/assembly';
import { STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/standing-authorizations/assembly';
import {
  VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
  disableValuationParity,
  readValuationSettings,
  valuationBasisOnContext,
} from '@stendar/control/authority/valuation-settings/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { humanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  createIdentityOwner,
} from '@stendar/control/identity/assembly';
import {
  CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION,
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
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  monotonicEpoch,
  type PassphraseDerivationResource,
  type ProductDatabaseResource,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import {
  m3AcceptanceAppliers,
  m5AcceptanceAppliers,
} from '../../src/exchange-lifecycle/assembly.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import { matching } from '../../../../tests/matchers.js';
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';
import {
  ownerDecidesEveryGrant,
  ownerGrant,
  recordFixtureOwnerOn,
} from '../../../../control/tests/support/owner-decision.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 10, 13);
const startAt = new Date(start).toISOString();
const runtime = 'runtime-control-change-valuation';
const digest = 'ab'.repeat(32);
const enrolledHuman = humanId('human-1');
const settingsTable = 'stendar_authority_valuation_settings';

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: 'credential-agent-1',
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['books.read'],
});

const turnParityOn = (expectedVersion: number) => ({
  kind: 'change_valuation_settings',
  setting: { asset: 'USDC', connectorId: 'coinbase-advanced-trade', enabled: true },
  expectedVersion,
});

const parityBasis = {
  kind: 'stablecoin_parity',
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  rate: '1',
} as const;

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const failureText = (failure: unknown): string => {
  const parts: string[] = [];
  let current: unknown = failure;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(' ');
};

interface Harness {
  readonly resource: ProductDatabaseResource;
  readonly access: AuthorityPersistenceAccess;
  readonly sessions: HumanSessionService;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly principal: ReturnType<typeof HumanSessionPrincipalContextSchema.parse>;
  readonly append: (
    context: Parameters<typeof appendAuditRecord>[0],
    record: Parameters<typeof appendAuditRecord>[1]['record'],
  ) => void;
  readonly execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>;
  readonly query: (
    sql: string,
    parameters?: readonly unknown[],
  ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
}

const withDatabase = async <A>(run: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-control-change-valuation-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('control-change-valuation-epoch')),
    monotonicNow: () => Effect.succeed(start),
    wallClockNow: () => Effect.succeed(start),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: start,
        monotonicMilliseconds: start,
        monotonicEpoch: monotonicEpoch('control-change-valuation-epoch'),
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
              CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
              ...CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
              ...CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
              ...POLICY_PERSISTENCE_DEFINITIONS,
              ...STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS,
              ...VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            resource
              .writeTransaction(context)
              .execute(
                "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-1', 'Avery', 'active', 1, '2026-10-08T00:00:00.000Z')",
              );
            recordFixtureOwnerOn(resource, context, 'human-1');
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
            commitEnrollmentGlobalRoute(context, {
              access,
              choice: 'global',
              humanId: enrolledHuman,
              attemptId: 'control-change-valuation-route',
            });
          }),
        );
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
        if (begun.kind !== 'challenge') {
          throw new Error(`expected authentication ${JSON.stringify(begun)}`);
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
          throw new Error(`expected session ${JSON.stringify(authenticated)}`);
        }
        const persistence = makeAuditPersistence({ resource, access });
        return yield* Effect.promise(() =>
          run({
            resource,
            access,
            sessions,
            session: authenticated.session,
            privateKey,
            principal: HumanSessionPrincipalContextSchema.parse({
              kind: 'human-session',
              humanId: 'human-1',
              authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
              runtimeInstanceId: runtime,
              sessionId: authenticated.session.sessionId,
              authenticatedAt: authenticated.session.authenticatedAt,
              authorityEpoch: authenticated.session.authorityEpoch,
              workspaceId: 'default',
              scopes: ['approval_routing:manage'],
            }),
            append: (context, record) => {
              appendAuditRecord(context, { persistence, record });
            },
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

const ownerClock = {
  wallClockNow: () => Effect.succeed(start),
  readCheckpoint: () => Effect.succeed({ status: 'trusted' as const }),
};

const controlChangeOwner = (harness: Harness) =>
  createControlChangeOwner({
    activeGrants: noActiveGrants,
    proposalCompleters: {},
    resource: harness.resource,
    access: harness.access,
    clock: ownerClock,
    runtimeInstanceId: runtime,
    appendAudit: harness.append,
  });

const decisionOwner = (harness: Harness, acceptanceAppliers: ControlChangeAcceptanceAppliers) =>
  createDecisionOwner({
    activeGrants: noActiveGrants,
    resource: harness.resource,
    sessions: harness.sessions,
    access: harness.access,
    credentials: createCredentialOwner({ access: harness.access, scopes: ['books.read'] }),
    clock: ownerClock,
    runtimeInstanceId: runtime,
    appendAudit: harness.append,
    acceptanceAppliers,
  });

const createBody = (idempotencyKey: string, proposal: unknown) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  operationId: 'authority.control-change.create',
  operationContractDigest: digest,
  proposal,
});

const createRequest = (
  harness: Harness,
  idempotencyKey: string,
  proposal: unknown,
  principal: unknown = agent,
) =>
  Effect.runPromise(
    controlChangeOwner(harness).create({
      principal,
      body: createBody(idempotencyKey, proposal),
    }),
  );

const requestTurnOn = async (
  harness: Harness,
  idempotencyKey: string,
  expectedVersion: number,
  principal: unknown = agent,
): Promise<ControlChangeRequestV2> => {
  const result = await createRequest(
    harness,
    idempotencyKey,
    turnParityOn(expectedVersion),
    principal,
  );
  if (result.kind !== 'accepted') throw new Error(`expected acceptance ${JSON.stringify(result)}`);
  return result.request;
};

const accept = async (
  harness: Harness,
  request: ControlChangeRequestV2,
  acceptanceAppliers: ControlChangeAcceptanceAppliers = m5AcceptanceAppliers(harness.append),
) => {
  const decisions = decisionOwner(harness, acceptanceAppliers);
  const material = decisionChallengeMaterial(request);
  const payload = canonicalJsonBytes({
    materialVersions: material,
    operation: CONTROL_CHANGE_DECIDE_OPERATION,
  });
  const fields = {
    runtimeInstanceId: harness.session.runtimeInstanceId,
    sessionId: harness.session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: createHash('sha256').update(payload).digest('hex'),
    requestId: `begin-${request.id}`,
    clientTimestamp: startAt,
  };
  const begun = await Effect.runPromise(
    decisions.beginDecision({
      principal: harness.principal,
      requestId: request.id,
      sessionId: harness.session.sessionId,
      proof: {
        ...fields,
        signature: signBytes(sessionProofSigningBytes(fields), harness.privateKey),
      },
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
  return Effect.runPromise(
    decisions.decide({
      grant: ownerGrant('human-1', 'fixture.grant'),
      principal: harness.principal,
      requestId: request.id,
      sessionId: harness.session.sessionId,
      expectedRecordVersion: request.recordVersion,
      expectedRevisionDigest: request.revisionDigest,
      expectedAssignmentVersion: request.assignment?.version ?? 0,
      outcome: 'accepted',
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      signature,
    }),
  );
};

const disableParity = (harness: Harness, expectedVersion: number) =>
  Effect.runPromise(
    harness.resource.write((context) =>
      Effect.sync(() =>
        disableValuationParity(context, {
          access: harness.access,
          humanId: enrolledHuman,
          expectedVersion,
          recordedAt: startAt,
          appendAudit: harness.append,
        }),
      ),
    ),
  );

const setting = (harness: Harness) =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() => readValuationSettings(context, { access: harness.access })),
    ),
  );

const usdcBasis = (harness: Harness) =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() =>
        valuationBasisOnContext(context, {
          access: harness.access,
          asset: 'USDC',
          connectorId: 'coinbase-advanced-trade',
        }),
      ),
    ),
  );

const settingRows = (harness: Harness) =>
  harness.query(
    `SELECT asset, connector_id, enabled, version, set_by_human_id, recorded_at FROM ${settingsTable}`,
  );

const requestStates = (harness: Harness) =>
  harness.query(`SELECT id, state FROM ${CONTROL_CHANGE_V2_TABLES.requests} ORDER BY rowid`);

const decisionRows = (harness: Harness) =>
  harness.query(`SELECT request_id, outcome FROM ${CONTROL_CHANGE_V2_TABLES.decisions}`);

const decideAuditEvidence = async (harness: Harness) =>
  (
    await harness.query(
      "SELECT evidence_json FROM stendar_audit_records WHERE scope = 'authority' AND event_type = 'authority.control-change.decide' ORDER BY rowid",
    )
  ).map((row) => JSON.parse(String(row.evidence_json)) as Record<string, unknown>);

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('change_valuation_settings control-change requests', () => {
  it('lets an agent request turning USDC parity back on and a human accept it in one session, which stores the rule enabled at the next version and records the acceptance audit', async () => {
    await withDatabase(async (harness) => {
      expect(await disableParity(harness, 0)).toMatchObject({ kind: 'disabled' });
      expect(await usdcBasis(harness)).toBeNull();
      const request = await requestTurnOn(harness, 'idem-on', 1);
      expect(request).toMatchObject({
        requester: { kind: 'agent', id: 'agent-1' },
        category: 'financial_authority',
        proposal: turnParityOn(1),
        state: 'pending',
      });
      const decided = await accept(harness, request);
      expect(decided).toMatchObject({
        kind: 'decided',
        outcome: 'accepted',
        request: { id: request.id, state: 'accepted' },
      });
      expect(await setting(harness)).toStrictEqual({
        asset: 'USDC',
        connectorId: 'coinbase-advanced-trade',
        enabled: true,
        version: 2,
      });
      expect(await settingRows(harness)).toStrictEqual([
        {
          asset: 'USDC',
          connector_id: 'coinbase-advanced-trade',
          enabled: 1,
          version: 2,
          set_by_human_id: 'human-1',
          recorded_at: startAt,
        },
      ]);
      expect(await usdcBasis(harness)).toStrictEqual(parityBasis);
      expect(await decisionRows(harness)).toStrictEqual([
        { request_id: request.id, outcome: 'accepted' },
      ]);
      expect(await decideAuditEvidence(harness)).toStrictEqual([
        matching.objectContaining({
          requestId: request.id,
          category: 'financial_authority',
          state: 'accepted',
          outcome: 'accepted',
        }),
      ]);
    });
  });

  it('rejects the decision as action_stale when the expected version is stale and leaves parity disabled, the request pending, and no decision or decision audit', async () => {
    await withDatabase(async (harness) => {
      await disableParity(harness, 0);
      const request = await requestTurnOn(harness, 'idem-stale', 0);
      const decided = await accept(harness, request);
      expect(decided).toMatchObject({ kind: 'action_stale', request: { id: request.id } });
      expect(await setting(harness)).toMatchObject({ enabled: false, version: 1 });
      expect(await usdcBasis(harness)).toBeNull();
      expect(await requestStates(harness)).toStrictEqual([{ id: request.id, state: 'pending' }]);
      expect(await decisionRows(harness)).toStrictEqual([]);
      expect(await decideAuditEvidence(harness)).toStrictEqual([]);
    });
  });

  it('rejects the decision as action_stale when parity is already enabled and stores no setting row', async () => {
    await withDatabase(async (harness) => {
      const request = await requestTurnOn(harness, 'idem-already-on', 0);
      const decided = await accept(harness, request);
      expect(decided).toMatchObject({ kind: 'action_stale', request: { id: request.id } });
      expect(await settingRows(harness)).toStrictEqual([]);
      expect(await requestStates(harness)).toStrictEqual([{ id: request.id, state: 'pending' }]);
      expect(await decisionRows(harness)).toStrictEqual([]);
    });
  });

  it('re-enables parity once when an agent and a human request the same disabled version, and the later acceptance returns action_stale', async () => {
    await withDatabase(async (harness) => {
      await disableParity(harness, 0);
      const first = await requestTurnOn(harness, 'idem-first', 1);
      const second = await requestTurnOn(harness, 'idem-second', 1, harness.principal);
      expect(second.id).not.toBe(first.id);
      expect(await accept(harness, first)).toMatchObject({ kind: 'decided', outcome: 'accepted' });
      expect(await accept(harness, second)).toMatchObject({ kind: 'action_stale' });
      expect(await setting(harness)).toMatchObject({ enabled: true, version: 2 });
      expect(await requestStates(harness)).toStrictEqual([
        { id: first.id, state: 'accepted' },
        { id: second.id, state: 'pending' },
      ]);
    });
  });

  it('fails the decision on a storage fault at the valuation settings write and leaves parity disabled, the request pending, and no decision or decision audit', async () => {
    await withDatabase(async (harness) => {
      await disableParity(harness, 0);
      const request = await requestTurnOn(harness, 'idem-fault', 1);
      await harness.execute(
        `CREATE TRIGGER fail_valuation_settings_write BEFORE INSERT ON ${settingsTable} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      const failure = await accept(harness, request).then(
        (value) => `unexpected success ${JSON.stringify(value)}`,
        (error: unknown) => failureText(error),
      );
      expect(failure).toContain('injected storage fault');
      expect(await setting(harness)).toMatchObject({ enabled: false, version: 1 });
      expect(await requestStates(harness)).toStrictEqual([{ id: request.id, state: 'pending' }]);
      expect(await decisionRows(harness)).toStrictEqual([]);
      expect(await decideAuditEvidence(harness)).toStrictEqual([]);
    });
  });

  it('returns unsupported under the M3 acceptance appliers, which have no valuation applier, and leaves parity disabled and the request pending', async () => {
    await withDatabase(async (harness) => {
      await disableParity(harness, 0);
      const request = await requestTurnOn(harness, 'idem-m3', 1);
      const decided = await accept(harness, request, m3AcceptanceAppliers(harness.append));
      expect(decided).toStrictEqual({ kind: 'unsupported' });
      expect(await setting(harness)).toMatchObject({ enabled: false, version: 1 });
      expect(await requestStates(harness)).toStrictEqual([{ id: request.id, state: 'pending' }]);
      expect(await decisionRows(harness)).toStrictEqual([]);
    });
  });

  it('rejects a proposal that names another asset or connector, turns parity off, adds a field, or carries a negative or fractional expected version before any request exists', async () => {
    await withDatabase(async (harness) => {
      const valid = turnParityOn(1);
      const malformed = [
        { ...valid, setting: { ...valid.setting, asset: 'USDT' } },
        { ...valid, setting: { ...valid.setting, connectorId: 'kraken' } },
        { ...valid, setting: { ...valid.setting, enabled: false } },
        { ...valid, setting: { ...valid.setting, rate: '1' } },
        { ...valid, extra: true },
        { kind: valid.kind, setting: valid.setting },
        turnParityOn(-1),
        turnParityOn(1.5),
      ];
      for (const [index, proposal] of malformed.entries()) {
        expect(await createRequest(harness, `idem-bad-${String(index)}`, proposal)).toStrictEqual({
          kind: 'rejected',
          reason: 'invalid-request',
        });
      }
      expect(await requestStates(harness)).toStrictEqual([]);
    });
  });

  it('shows the human the financial authority category and the parity consequence in the decision prompt', async () => {
    await withDatabase(async (harness) => {
      await disableParity(harness, 0);
      const request = await requestTurnOn(harness, 'idem-prompt', 1);
      const prompt = controlChangeDecisionPrompt(request, '2026-11-13T00:05:00.000Z', null);
      expect([prompt.requestKind, prompt.authorityRequested, prompt.consequences]).toStrictEqual([
        'change_valuation_settings',
        'financial_authority',
        'Accepting turns the USDC parity valuation rule for Coinbase back on when the expected version still matches. Rejecting leaves the rule off.',
      ]);
      expect(prompt.material).toStrictEqual(turnParityOn(1));
    });
  });
});

describe('authority.control-change.create contract with change_valuation_settings', () => {
  const composition = (harness: Harness) =>
    makeAuthorityOperationComposition({
      grantAuthorization: ownerDecidesEveryGrant,
      controlChanges: controlChangeOwner(harness),
      decisions: decisionOwner(harness, m5AcceptanceAppliers(harness.append)),
      authority: createAuthorityOwner({ resource: harness.resource, access: harness.access }),
      sessions: harness.sessions,
      access: harness.access,
      appendRouteAudit: harness.append,
      now: () => start,
      monotonicNow: () => start,
      readClock: () => 'trusted',
      appendIssuanceAudit: () => Promise.resolve(),
    });

  it('keeps contract version 4 in place, publishes the kind in the create input schema, and accepts an agent request through the dispatcher', async () => {
    await withDatabase(async (harness) => {
      const target = composition(harness);
      const published = target.registry.describe(
        OperationIdSchema.parse('authority.control-change.create'),
      );
      if (published === undefined) throw new Error('missing create operation');
      expect(published.contractVersion).toBe(4);
      expect(JSON.stringify(published.inputJsonSchema)).toContain(
        '"const":"change_valuation_settings"',
      );
      const dispatched = await Effect.runPromise(
        target.dispatcher.dispatch({
          principal: agent,
          operation: OperationReferenceSchema.parse({
            revision: 'operation-reference.v1',
            kind: 'operation-reference',
            operationId: published.operationId,
            contractVersion: published.contractVersion,
            inputDigest: published.inputDigest,
            outputDigest: published.outputDigest,
            contractDigest: published.contractDigest,
          }),
          input: {
            idempotencyKey: 'idem-dispatch',
            callerRequestId: 'caller-idem-dispatch',
            proposal: turnParityOn(1),
          },
          trace: TraceCorrelationSchema.parse({
            revision: 'trace-correlation.v1',
            kind: 'trace-correlation',
            traceId: 'trace-idem-dispatch',
            requestId: 'request-idem-dispatch',
          }),
        }),
      );
      expect(dispatched).toMatchObject({
        kind: 'normalized-result',
        output: {
          kind: 'accepted',
          request: {
            category: 'financial_authority',
            proposal: turnParityOn(1),
            state: 'pending',
          },
        },
      });
      expect(
        await harness.query(`SELECT kind, category FROM ${CONTROL_CHANGE_V2_TABLES.requests}`),
      ).toStrictEqual([{ kind: 'change_valuation_settings', category: 'financial_authority' }]);
    });
  });
});
