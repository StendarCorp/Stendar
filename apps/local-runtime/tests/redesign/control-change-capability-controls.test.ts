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
  CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
  applyAcceptedCapabilityControls,
  narrowCapabilityControls,
  readCapabilityControls,
} from '@stendar/control/authority/capability-controls/assembly';
import {
  CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_TABLES,
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
import type { ControlChangeRequestV2 } from '@stendar/control/authority/control-changes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import {
  createDecisionOwner,
  type ControlChangeAcceptanceAppliers,
  type ControlChangeDecisionBaselines,
} from '@stendar/control/authority/decisions/assembly';
import { makeAuthorityOperationComposition } from '@stendar/control/authority/operations';
import { POLICY_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/policy/assembly';
import { STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/standing-authorizations/assembly';
import {
  canonicalJsonBytes,
  canonicalJsonSha256,
  canonicalJsonStringify,
} from '@stendar/control/contracts';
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
  m5DecisionBaselines,
  m5ProposalCompleters,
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
const start = Date.UTC(2026, 10, 14);
const startAt = new Date(start).toISOString();
const runtime = 'runtime-control-change-capability-controls';
const digest = 'ab'.repeat(32);
const enrolledHuman = humanId('human-1');
const bindingId = `con_${'a1'.repeat(16)}`;
const controlsTable = 'stendar_authority_capability_controls';

const liveDisclosure = {
  code: 'exchange.live.v2',
  version: 2,
  text: 'Live trading can place Coinbase orders using real funds. By default, you approve each order unless a standing authorization covers it. You can set a policy to allow matching orders automatically. Your trading limits always apply.',
};

const weakRecoveryDisclosure = {
  code: 'exchange.weak-recovery.v1',
  version: 1,
  text: "If Coinbase's response to an order is lost, Stendar searches recent orders for the order's client order ID. If none is found, the order may or may not exist. Stendar never resubmits it and keeps its exposure reserved. Only provider evidence, such as the order a later search finds, or an uncertainty allowance restores capacity.",
};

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

const defaults = {
  liveExecutionEnabled: false,
  allowLiveTrading: false,
  liveOrderTypes: [],
  instruments: { kind: 'list', instrumentIds: [] },
  limits: {
    perOrderNotional: { kind: 'unset' },
    rollingNotional: { kind: 'unset' },
    rollingOrderCount: { kind: 'unset' },
  },
  weakRecovery: 'refused',
  worstPriceMargin: '0.01',
} as const;

const widened = {
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['market'],
  instruments: { kind: 'list', instrumentIds: ['BTC-USD', 'ETH-USD'] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '100' },
    rollingNotional: { kind: 'value', notional: '500', windowMilliseconds: 86_400_000 },
    rollingOrderCount: { kind: 'value', count: 10, windowMilliseconds: 86_400_000 },
  },
  weakRecovery: 'refused',
  worstPriceMargin: '0.01',
} as const;

const widenedWithWeakRecovery = { ...widened, weakRecovery: 'accepted' } as const;

const { worstPriceMargin: _widenedMargin, ...widenedWithoutMargin } = widened;

const finerMargin = { ...defaults, worstPriceMargin: '0.005' } as const;

const widenedAtFinerMargin = { ...widened, worstPriceMargin: '0.005' } as const;

const widenedFields = [
  'liveExecutionEnabled',
  'allowLiveTrading',
  'liveOrderTypes',
  'instruments',
  'limits.perOrderNotional',
  'limits.rollingNotional',
  'limits.rollingOrderCount',
];

const changeControls = (
  document: unknown,
  expectedVersion: number,
  target: string = bindingId,
) => ({
  kind: 'change_capability_controls',
  bindingId: target,
  document,
  expectedVersion,
});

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
  const directory = mkdtempSync(join(tmpdir(), 'stendar-control-change-capability-controls-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  const epoch = monotonicEpoch('control-change-capability-controls-epoch');
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(epoch),
    monotonicNow: () => Effect.succeed(start),
    wallClockNow: () => Effect.succeed(start),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: start,
        monotonicMilliseconds: start,
        monotonicEpoch: epoch,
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
              ...CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            for (const statement of [
              "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-1', 'Avery', 'active', 1, '2026-10-08T00:00:00.000Z')",
              "INSERT INTO stendar_identity_workspaces (id, state) VALUES ('default', 'open')",
              "INSERT INTO stendar_identity_memberships (workspace_id, human_id) VALUES ('default', 'human-1')",
            ]) {
              resource.writeTransaction(context).execute(statement);
            }
            recordFixtureOwnerOn(resource, context, 'human-1');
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
              attemptId: 'control-change-capability-controls-route',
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
    resource: harness.resource,
    access: harness.access,
    clock: ownerClock,
    runtimeInstanceId: runtime,
    appendAudit: harness.append,
    proposalCompleters: m5ProposalCompleters,
  });

interface DecisionWiring {
  readonly appliers: ControlChangeAcceptanceAppliers;
  readonly baselines: ControlChangeDecisionBaselines;
}

const m5Wiring = (harness: Harness): DecisionWiring => ({
  appliers: m5AcceptanceAppliers(harness.append),
  baselines: m5DecisionBaselines,
});

const decisionOwner = (harness: Harness, wiring: DecisionWiring = m5Wiring(harness)) =>
  createDecisionOwner({
    activeGrants: noActiveGrants,
    resource: harness.resource,
    sessions: harness.sessions,
    access: harness.access,
    credentials: createCredentialOwner({ access: harness.access, scopes: ['books.read'] }),
    clock: ownerClock,
    runtimeInstanceId: runtime,
    appendAudit: harness.append,
    acceptanceAppliers: wiring.appliers,
    decisionBaselines: wiring.baselines,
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

const requestChange = async (
  harness: Harness,
  idempotencyKey: string,
  proposal: unknown,
  principal: unknown = agent,
): Promise<ControlChangeRequestV2> => {
  const result = await createRequest(harness, idempotencyKey, proposal, principal);
  if (result.kind !== 'accepted') throw new Error(`expected acceptance ${JSON.stringify(result)}`);
  return result.request;
};

const proofFor = (harness: Harness, request: ControlChangeRequestV2) => {
  const payload = canonicalJsonBytes({
    materialVersions: decisionChallengeMaterial(request),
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
  return { fields, signature: signBytes(sessionProofSigningBytes(fields), harness.privateKey) };
};

const begin = async (
  harness: Harness,
  request: ControlChangeRequestV2,
  wiring: DecisionWiring = m5Wiring(harness),
) => {
  const decisions = decisionOwner(harness, wiring);
  const proof = proofFor(harness, request);
  const begun = await Effect.runPromise(
    decisions.beginDecision({
      principal: harness.principal,
      requestId: request.id,
      sessionId: harness.session.sessionId,
      proof: { ...proof.fields, signature: proof.signature },
    }),
  );
  if (begun.kind !== 'begun') throw new Error(`expected challenge ${JSON.stringify(begun)}`);
  return { decisions, begun };
};

const decide = async (
  harness: Harness,
  request: ControlChangeRequestV2,
  outcome: 'accepted' | 'rejected',
  wiring: DecisionWiring = m5Wiring(harness),
) => {
  const { decisions, begun } = await begin(harness, request, wiring);
  const signature = signBytes(
    decisionChallengeSigningBytes({
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      operation: CONTROL_CHANGE_DECIDE_OPERATION,
      materialVersions: decisionChallengeMaterial(request),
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
      outcome,
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      signature,
    }),
  );
};

const accept = (harness: Harness, request: ControlChangeRequestV2, wiring?: DecisionWiring) =>
  decide(harness, request, 'accepted', wiring);

const promptMaterial = async (harness: Harness, request: ControlChangeRequestV2) =>
  (await begin(harness, request)).begun.prompt.material;

const readPromptMaterial = async (harness: Harness, request: ControlChangeRequestV2) =>
  (await Effect.runPromise(decisionOwner(harness).readPrompt(request))).material;

const acceptWidening = async (
  harness: Harness,
  idempotencyKey: string,
  document: unknown,
  expectedVersion: number,
) => {
  const request = await requestChange(
    harness,
    idempotencyKey,
    changeControls(document, expectedVersion),
  );
  const decided = await accept(harness, request);
  if (decided.kind !== 'decided') throw new Error(`expected decision ${JSON.stringify(decided)}`);
  return request;
};

const narrow = (
  harness: Harness,
  input: {
    readonly document: unknown;
    readonly expectedVersion: number;
    readonly workspaceId: string;
  },
) =>
  Effect.runPromise(
    harness.resource.write((context) =>
      Effect.sync(() =>
        narrowCapabilityControls(context, {
          access: harness.access,
          bindingId,
          workspaceId: input.workspaceId,
          document: input.document as Parameters<typeof narrowCapabilityControls>[1]['document'],
          expectedVersion: input.expectedVersion,
          humanId: enrolledHuman,
          recordedAt: startAt,
          appendAudit: harness.append,
        }),
      ),
    ),
  );

const controlsIn = (harness: Harness, workspaceId: string) =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() =>
        readCapabilityControls(context, {
          access: harness.access,
          bindingIds: [bindingId],
          workspaceId,
        }),
      ),
    ),
  );

const controlRows = (harness: Harness) =>
  harness.query(
    `SELECT binding_id, workspace_id, document_json, version, updated_at FROM ${controlsTable}`,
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

const expectNothingDecided = async (harness: Harness, request: ControlChangeRequestV2) => {
  expect(await requestStates(harness)).toStrictEqual([{ id: request.id, state: 'pending' }]);
  expect(await decisionRows(harness)).toStrictEqual([]);
  expect(await decideAuditEvidence(harness)).toStrictEqual([]);
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('change_capability_controls acceptance', () => {
  it('lets an agent request a widening and a human accept it in one session, which stores the document at the next version and binds the acceptance audit to the proposed revision digest', async () => {
    await withDatabase(async (harness) => {
      const request = await requestChange(harness, 'idem-widen', changeControls(widened, 0));
      expect(request).toMatchObject({
        requester: { kind: 'agent', id: 'agent-1' },
        workspaceId: 'default',
        category: 'execution_controls',
        proposal: changeControls(widened, 0),
        state: 'pending',
      });
      expect(await accept(harness, request)).toMatchObject({
        kind: 'decided',
        outcome: 'accepted',
        request: { id: request.id, state: 'accepted' },
      });
      expect(await controlsIn(harness, 'default')).toStrictEqual([
        { kind: 'controls', bindingId, document: widened, version: 1 },
      ]);
      expect(await controlRows(harness)).toStrictEqual([
        {
          binding_id: bindingId,
          workspace_id: 'default',
          document_json: JSON.stringify(widened),
          version: 1,
          updated_at: startAt,
        },
      ]);
      expect(await decisionRows(harness)).toStrictEqual([
        { request_id: request.id, outcome: 'accepted' },
      ]);
      expect(await decideAuditEvidence(harness)).toStrictEqual([
        matching.objectContaining({
          requestId: request.id,
          category: 'execution_controls',
          revisionDigest: request.revisionDigest,
          state: 'accepted',
          outcome: 'accepted',
        }),
      ]);
    });
  });

  it('accepts a document that widens one field and narrows another over a stored version, because a human decided it, and advances the stored version', async () => {
    await withDatabase(async (harness) => {
      await acceptWidening(harness, 'idem-first', widened, 0);
      const mixed = {
        ...widened,
        liveOrderTypes: ['limit', 'market'],
        limits: { ...widened.limits, perOrderNotional: { kind: 'value', notional: '25' } },
      };
      await acceptWidening(harness, 'idem-mixed', mixed, 1);
      expect(await controlsIn(harness, 'default')).toStrictEqual([
        { kind: 'controls', bindingId, document: mixed, version: 2 },
      ]);
    });
  });

  it('rejects the decision as action_stale when the expected version is stale and leaves the stored document, the request, decisions, and audit unchanged', async () => {
    await withDatabase(async (harness) => {
      await narrow(harness, { document: defaults, expectedVersion: 0, workspaceId: 'default' });
      const request = await requestChange(harness, 'idem-stale', changeControls(widened, 0));
      expect(await accept(harness, request)).toMatchObject({
        kind: 'action_stale',
        request: { id: request.id },
      });
      expect(await controlsIn(harness, 'default')).toStrictEqual([
        { kind: 'controls', bindingId, document: defaults, version: 1 },
      ]);
      await expectNothingDecided(harness, request);
    });
  });

  it('applies only the first of two requests for the same expected version and returns action_stale for the second', async () => {
    await withDatabase(async (harness) => {
      const first = await requestChange(harness, 'idem-a', changeControls(widened, 0));
      const second = await requestChange(
        harness,
        'idem-b',
        changeControls(widenedWithWeakRecovery, 0),
        harness.principal,
      );
      expect(await accept(harness, first)).toMatchObject({ kind: 'decided', outcome: 'accepted' });
      expect(await accept(harness, second)).toMatchObject({ kind: 'action_stale' });
      expect(await controlsIn(harness, 'default')).toStrictEqual([
        { kind: 'controls', bindingId, document: widened, version: 1 },
      ]);
      expect(await requestStates(harness)).toStrictEqual([
        { id: first.id, state: 'accepted' },
        { id: second.id, state: 'pending' },
      ]);
    });
  });

  it('never widens a binding whose controls belong to another workspace: acceptance returns action_stale and the foreign row stays unchanged', async () => {
    await withDatabase(async (harness) => {
      await narrow(harness, { document: defaults, expectedVersion: 0, workspaceId: 'other' });
      const foreignRows = await controlRows(harness);
      const request = await requestChange(harness, 'idem-foreign', changeControls(widened, 0));
      expect(await accept(harness, request)).toMatchObject({
        kind: 'action_stale',
        request: { id: request.id },
      });
      expect(await controlRows(harness)).toStrictEqual(foreignRows);
      expect(await controlsIn(harness, 'other')).toStrictEqual([
        { kind: 'controls', bindingId, document: defaults, version: 1 },
      ]);
      await expectNothingDecided(harness, request);
    });
  });

  it('lets another workspace that claims an unclaimed binding first through an accepted widening only deny the owning workspace, which keeps reading the defaults and whose own widening returns action_stale', async () => {
    await withDatabase(async (harness) => {
      const owner = await requestChange(harness, 'idem-owner', changeControls(widened, 0));
      const claim = await requestChange(
        harness,
        'idem-claim',
        changeControls(widenedWithWeakRecovery, 0),
      );
      const { proposal } = claim;
      if (proposal.kind !== 'change_capability_controls') throw new Error('expected the kind');
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() =>
            applyAcceptedCapabilityControls(context, {
              access: harness.access,
              request: {
                ...claim,
                workspaceId: 'other',
                proposal,
              },
              recordedAt: startAt,
            }),
          ),
        ),
      );
      const claimedRows = await controlRows(harness);
      expect(await accept(harness, owner)).toMatchObject({ kind: 'action_stale' });
      expect(await controlsIn(harness, 'default')).toStrictEqual([
        { kind: 'controls', bindingId, document: defaults, version: 0 },
      ]);
      expect(await controlRows(harness)).toStrictEqual(claimedRows);
      expect(claimedRows.map((row) => row.workspace_id)).toStrictEqual(['other']);
    });
  });

  it('keeps an accepted widening out of every other workspace, whose read still returns the defaults at version zero', async () => {
    await withDatabase(async (harness) => {
      await acceptWidening(harness, 'idem-scoped', widenedWithWeakRecovery, 0);
      expect(await controlsIn(harness, 'other')).toStrictEqual([
        { kind: 'controls', bindingId, document: defaults, version: 0 },
      ]);
    });
  });

  it.each([
    ['the first document insert', `BEFORE INSERT ON ${controlsTable}`, 0],
    ['the document update', `BEFORE UPDATE ON ${controlsTable}`, 1],
    [
      'the acceptance audit append',
      "BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'authority.control-change.decide'",
      0,
    ],
  ])(
    'fails the decision on a storage fault at %s and leaves the stored controls, the request, decisions, and audit unchanged',
    async (_name, trigger, storedVersion) => {
      await withDatabase(async (harness) => {
        if (storedVersion === 1) {
          await narrow(harness, { document: defaults, expectedVersion: 0, workspaceId: 'default' });
        }
        const rowsBefore = await controlRows(harness);
        const request = await requestChange(
          harness,
          'idem-fault',
          changeControls(widened, storedVersion),
        );
        await harness.execute(
          `CREATE TRIGGER injected_fault ${trigger} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );
        const failure = await accept(harness, request).then(
          (value) => `unexpected success ${JSON.stringify(value)}`,
          (error: unknown) => failureText(error),
        );
        expect(failure).toContain('injected storage fault');
        expect(await controlRows(harness)).toStrictEqual(rowsBefore);
        await expectNothingDecided(harness, request);
      });
    },
  );

  it('returns unsupported under the M3 acceptance appliers, which have no capability-controls applier, and stores nothing', async () => {
    await withDatabase(async (harness) => {
      const request = await requestChange(harness, 'idem-m3', changeControls(widened, 0));
      expect(
        await accept(harness, request, {
          appliers: m3AcceptanceAppliers(harness.append),
          baselines: {},
        }),
      ).toStrictEqual({ kind: 'unsupported' });
      expect(await controlRows(harness)).toStrictEqual([]);
      await expectNothingDecided(harness, request);
    });
  });

  it('stores no widened document without an accepted request: the narrow operation returns not_narrower for a wider document and a rejected request writes nothing', async () => {
    await withDatabase(async (harness) => {
      expect(
        await narrow(harness, { document: widened, expectedVersion: 0, workspaceId: 'default' }),
      ).toStrictEqual({ kind: 'not_narrower', document: defaults, version: 0 });
      const request = await requestChange(harness, 'idem-reject', changeControls(widened, 0));
      expect(await decide(harness, request, 'rejected')).toMatchObject({
        kind: 'decided',
        outcome: 'rejected',
      });
      expect(await controlRows(harness)).toStrictEqual([]);
      expect(await controlsIn(harness, 'default')).toStrictEqual([
        { kind: 'controls', bindingId, document: defaults, version: 0 },
      ]);
    });
  });

  it('rejects a malformed or hostile proposal before any request exists', async () => {
    await withDatabase(async (harness) => {
      const malformed = [
        changeControls(widened, 0, `con_${'A1'.repeat(16)}`),
        changeControls(widened, 0, `con_${'a1'.repeat(15)}`),
        changeControls(widened, 0, `cer_${'a1'.repeat(16)}`),
        changeControls(widened, 0, `${bindingId} `),
        changeControls({ ...widened, liveOrderTypes: ['market', 'limit'] }, 0),
        changeControls({ ...widened, liveOrderTypes: ['market', 'market'] }, 0),
        changeControls({ ...widened, liveOrderTypes: ['stop'] }, 0),
        changeControls(
          { ...widened, instruments: { kind: 'list', instrumentIds: ['ETH-USD', 'BTC-USD'] } },
          0,
        ),
        changeControls({ ...widened, instruments: { kind: 'all' } }, 0),
        changeControls({ ...widened, limits: { ...widened.limits, perOrderNotional: null } }, 0),
        changeControls(
          {
            ...widened,
            limits: { ...widened.limits, perOrderNotional: { kind: 'value', notional: 100 } },
          },
          0,
        ),
        changeControls(
          {
            ...widened,
            limits: { ...widened.limits, perOrderNotional: { kind: 'value', notional: '-1' } },
          },
          0,
        ),
        changeControls(
          {
            ...widened,
            limits: {
              ...widened.limits,
              rollingOrderCount: { kind: 'value', count: 0, windowMilliseconds: 1 },
            },
          },
          0,
        ),
        changeControls({ ...widened, limits: { perOrderNotional: { kind: 'unbounded' } } }, 0),
        changeControls({ ...widened, weakRecovery: 'maybe' }, 0),
        changeControls({ ...widened, workspaceId: 'other' }, 0),
        { ...changeControls(widened, 0), extra: true },
        { kind: 'change_capability_controls', bindingId, document: widened },
        changeControls(widened, -1),
        changeControls(widened, 1.5),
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
});

describe('change_capability_controls worst-price margin', () => {
  it('fills a request that leaves out the worst-price margin with the margin stored at its expected version, so the stored request, the decision material, and the accepted controls all hold 0.005', async () => {
    await withDatabase(async (harness) => {
      await narrow(harness, { document: finerMargin, expectedVersion: 0, workspaceId: 'default' });
      const request = await requestChange(
        harness,
        'idem-margin-left-out',
        changeControls(widenedWithoutMargin, 1),
      );

      expect(request.proposal).toStrictEqual(changeControls(widenedAtFinerMargin, 1));
      expect(await readPromptMaterial(harness, request)).toStrictEqual({
        ...changeControls(widenedAtFinerMargin, 1),
        changes: { kind: 'compared', fields: widenedFields },
        disclosures: [liveDisclosure],
      });
      expect(await accept(harness, request)).toMatchObject({
        kind: 'decided',
        outcome: 'accepted',
      });
      expect(await controlsIn(harness, 'default')).toStrictEqual([
        { kind: 'controls', bindingId, document: widenedAtFinerMargin, version: 2 },
      ]);
    });
  });

  it("loads a request row written before the worst-price margin existed, lists and reads it as written, and accepting it keeps the binding's margin of 0.005", async () => {
    await withDatabase(async (harness) => {
      await narrow(harness, { document: finerMargin, expectedVersion: 0, workspaceId: 'default' });
      const created = await requestChange(harness, 'idem-old-row', changeControls(widened, 1));
      const written = changeControls(widenedWithoutMargin, 1);
      const revisionDigest = canonicalJsonSha256(written);
      const disclosure = { category: 'execution_controls', proposal: written };
      await harness.execute(
        `UPDATE ${CONTROL_CHANGE_V2_TABLES.requests} SET proposed_revision_json = ?, revision_digest = ?, disclosure_json = ?, disclosure_digest = ? WHERE id = ?`,
        [
          canonicalJsonStringify(written),
          revisionDigest,
          canonicalJsonStringify(disclosure),
          canonicalJsonSha256(disclosure),
          created.id,
        ],
      );
      await harness.execute(
        `UPDATE ${CONTROL_CHANGE_V2_TABLES.assignments} SET revision_digest = ? WHERE request_id = ?`,
        [revisionDigest, created.id],
      );
      const owner = controlChangeOwner(harness);

      await expect(Effect.runPromise(owner.listOwn(agent))).resolves.toMatchObject({
        kind: 'listed',
        requests: [{ id: created.id, revisionDigest, state: 'pending' }],
      });
      const read = await Effect.runPromise(owner.read(agent, created.id));
      if (read.kind !== 'visible') throw new Error(`expected the request ${JSON.stringify(read)}`);
      expect(read.request.proposal).toStrictEqual(written);
      expect(await readPromptMaterial(harness, read.request)).toStrictEqual({
        ...written,
        changes: { kind: 'compared', fields: widenedFields },
        disclosures: [liveDisclosure],
      });
      expect(await accept(harness, read.request)).toMatchObject({
        kind: 'decided',
        outcome: 'accepted',
      });
      expect(await controlsIn(harness, 'default')).toStrictEqual([
        { kind: 'controls', bindingId, document: widenedAtFinerMargin, version: 2 },
      ]);
    });
  });
});

describe('change_capability_controls decision material', () => {
  it('shows the execution_controls category, the consequence, the fields that change, and only the live-execution disclosure when weak recovery stays refused', async () => {
    await withDatabase(async (harness) => {
      const request = await requestChange(harness, 'idem-live', changeControls(widened, 0));
      const { begun } = await begin(harness, request);
      expect([
        begun.prompt.requestKind,
        begun.prompt.authorityRequested,
        begun.prompt.consequences,
      ]).toStrictEqual([
        'change_capability_controls',
        'execution_controls',
        'Accepting stores the shown capability controls for the binding when the expected version still matches. Rejecting leaves them unchanged.',
      ]);
      expect(begun.prompt.material).toStrictEqual({
        ...changeControls(widened, 0),
        changes: { kind: 'compared', fields: widenedFields },
        disclosures: [liveDisclosure],
      });
    });
  });

  it('adds the weak-recovery disclosure when weak recovery changes to accepted', async () => {
    await withDatabase(async (harness) => {
      const request = await requestChange(
        harness,
        'idem-weak',
        changeControls(widenedWithWeakRecovery, 0),
      );
      expect(await promptMaterial(harness, request)).toStrictEqual({
        ...changeControls(widenedWithWeakRecovery, 0),
        changes: { kind: 'compared', fields: [...widenedFields, 'weakRecovery'] },
        disclosures: [liveDisclosure, weakRecoveryDisclosure],
      });
    });
  });

  it('omits the weak-recovery disclosure when the stored version already accepts weak recovery, and lists only the fields that differ from it', async () => {
    await withDatabase(async (harness) => {
      await acceptWidening(harness, 'idem-base', widenedWithWeakRecovery, 0);
      const next = { ...widenedWithWeakRecovery, instruments: { kind: 'any' } };
      const request = await requestChange(harness, 'idem-next', changeControls(next, 1));
      expect(await promptMaterial(harness, request)).toStrictEqual({
        ...changeControls(next, 1),
        changes: { kind: 'compared', fields: ['instruments'] },
        disclosures: [liveDisclosure],
      });
    });
  });

  it('marks the change not compared and shows both disclosures for an accepted weak recovery when the expected version is not the current version in this workspace', async () => {
    await withDatabase(async (harness) => {
      await narrow(harness, { document: defaults, expectedVersion: 0, workspaceId: 'other' });
      const foreign = await requestChange(
        harness,
        'idem-foreign-prompt',
        changeControls(widenedWithWeakRecovery, 0),
      );
      const future = await requestChange(harness, 'idem-future-prompt', changeControls(widened, 3));
      expect(await promptMaterial(harness, foreign)).toStrictEqual({
        ...changeControls(widenedWithWeakRecovery, 0),
        changes: { kind: 'not_compared' },
        disclosures: [liveDisclosure, weakRecoveryDisclosure],
      });
      expect(await promptMaterial(harness, future)).toStrictEqual({
        ...changeControls(widened, 3),
        changes: { kind: 'not_compared' },
        disclosures: [liveDisclosure],
      });
    });
  });

  it('marks the change not compared when the composition supplies no capability-controls baseline', async () => {
    await withDatabase(async (harness) => {
      const request = await requestChange(harness, 'idem-no-baseline', changeControls(widened, 0));
      const { begun } = await begin(harness, request, {
        appliers: m5AcceptanceAppliers(harness.append),
        baselines: {},
      });
      expect(begun.prompt.material).toStrictEqual({
        ...changeControls(widened, 0),
        changes: { kind: 'not_compared' },
        disclosures: [liveDisclosure],
      });
    });
  });
});

describe('change_capability_controls through the authority operations', () => {
  const composition = (harness: Harness) =>
    makeAuthorityOperationComposition({
      grantAuthorization: ownerDecidesEveryGrant,
      controlChanges: controlChangeOwner(harness),
      decisions: decisionOwner(harness),
      authority: createAuthorityOwner({ resource: harness.resource, access: harness.access }),
      sessions: harness.sessions,
      access: harness.access,
      appendRouteAudit: harness.append,
      now: () => start,
      monotonicNow: () => start,
      readClock: () => 'trusted',
      appendIssuanceAudit: () => Promise.resolve(),
    });

  const dispatch = (
    target: ReturnType<typeof composition>,
    principal: unknown,
    operationId: string,
    input: unknown,
  ) => {
    const published = target.registry.describe(OperationIdSchema.parse(operationId));
    if (published === undefined) throw new Error(`missing ${operationId}`);
    return Effect.runPromise(
      target.dispatcher.dispatch({
        principal: principal as typeof agent,
        operation: OperationReferenceSchema.parse({
          revision: 'operation-reference.v1',
          kind: 'operation-reference',
          operationId: published.operationId,
          contractVersion: published.contractVersion,
          inputDigest: published.inputDigest,
          outputDigest: published.outputDigest,
          contractDigest: published.contractDigest,
        }),
        input,
        trace: TraceCorrelationSchema.parse({
          revision: 'trace-correlation.v1',
          kind: 'trace-correlation',
          traceId: `trace-${operationId}`,
          requestId: `request-${operationId}`,
        }),
      }),
    );
  };

  it('keeps the create contract version in place, publishes the kind in its input schema, and accepts an agent request in the execution_controls category', async () => {
    await withDatabase(async (harness) => {
      const target = composition(harness);
      const published = target.registry.describe(
        OperationIdSchema.parse('authority.control-change.create'),
      );
      expect(published?.contractVersion).toBe(4);
      expect(JSON.stringify(published?.inputJsonSchema)).toContain(
        '"const":"change_capability_controls"',
      );
      const dispatched = await dispatch(target, agent, 'authority.control-change.create', {
        idempotencyKey: 'idem-dispatch',
        callerRequestId: 'caller-idem-dispatch',
        proposal: changeControls(widened, 0),
      });
      expect(dispatched).toMatchObject({
        kind: 'normalized-result',
        output: {
          kind: 'accepted',
          request: {
            category: 'execution_controls',
            proposal: changeControls(widened, 0),
            state: 'pending',
          },
        },
      });
      expect(
        await harness.query(`SELECT kind, category FROM ${CONTROL_CHANGE_V2_TABLES.requests}`),
      ).toStrictEqual([{ kind: 'change_capability_controls', category: 'execution_controls' }]);
    });
  });

  const readRequest = (harness: Harness, request: ControlChangeRequestV2) =>
    dispatch(composition(harness), harness.principal, 'authority.control-change.read', {
      requestId: request.id,
    });

  const closeRequest = {
    accepted: async (harness: Harness, request: ControlChangeRequestV2) => {
      expect(await decide(harness, request, 'accepted')).toMatchObject({ kind: 'decided' });
    },
    rejected: async (harness: Harness, request: ControlChangeRequestV2) => {
      expect(await decide(harness, request, 'rejected')).toMatchObject({ kind: 'decided' });
    },
    requester_withdrawn: async (harness: Harness, request: ControlChangeRequestV2) => {
      expect(
        await dispatch(composition(harness), agent, 'authority.control-change.withdraw', {
          requestId: request.id,
        }),
      ).toMatchObject({ kind: 'normalized-result' });
    },
    approval_expired: (harness: Harness, request: ControlChangeRequestV2) =>
      harness.execute(
        `UPDATE ${CONTROL_CHANGE_V2_TABLES.requests} SET expires_at = ? WHERE id = ?`,
        [new Date(start - 1).toISOString(), request.id],
      ),
  } as const;

  it('gives the assignee of a pending capability-control request a read prompt with the current live disclosure', async () => {
    await withDatabase(async (harness) => {
      const request = await requestChange(harness, 'idem-read-pending', changeControls(widened, 0));

      expect(await readRequest(harness, request)).toMatchObject({
        kind: 'normalized-result',
        output: {
          kind: 'visible',
          request: { id: request.id, state: 'pending' },
          prompt: {
            revision: 'decision-prompt.v2',
            requestId: request.id,
            material: {
              ...changeControls(widened, 0),
              changes: { kind: 'compared', fields: widenedFields },
              disclosures: [liveDisclosure],
            },
          },
        },
      });
    });
  });

  it('publishes the same comparison and disclosures in the authority.control-change.read prompt as in the decision prompt, so a terminal that shows the read prompt shows what the decision records', async () => {
    await withDatabase(async (harness) => {
      await acceptWidening(harness, 'idem-read-base', widenedWithWeakRecovery, 0);
      const next = { ...widenedWithWeakRecovery, instruments: { kind: 'any' } };
      const request = await requestChange(harness, 'idem-read-next', changeControls(next, 1));
      const read = await dispatch(
        composition(harness),
        harness.principal,
        'authority.control-change.read',
        { requestId: request.id },
      );
      expect(read).toMatchObject({
        kind: 'normalized-result',
        output: {
          kind: 'visible',
          prompt: {
            material: {
              ...changeControls(next, 1),
              changes: { kind: 'compared', fields: ['instruments'] },
              disclosures: [liveDisclosure],
            },
          },
        },
      });
      expect(await promptMaterial(harness, request)).toStrictEqual({
        ...changeControls(next, 1),
        changes: { kind: 'compared', fields: ['instruments'] },
        disclosures: [liveDisclosure],
      });
    });
  });

  it.each(['accepted', 'rejected', 'requester_withdrawn', 'approval_expired'] as const)(
    'reads a capability-control request closed as %s with its recorded state and no new confirmation prompt',
    async (state) => {
      await withDatabase(async (harness) => {
        const request = await requestChange(
          harness,
          'idem-read-closed',
          changeControls(widened, 0),
        );
        await closeRequest[state](harness, request);

        expect(await readRequest(harness, request)).toMatchObject({
          kind: 'normalized-result',
          output: {
            kind: 'visible',
            request: { id: request.id, state, revisionDigest: request.revisionDigest },
            prompt: null,
          },
        });
      });
    },
  );

  it('keeps the read prompt of a decided request of another kind', async () => {
    await withDatabase(async (harness) => {
      const turnParityOn = {
        kind: 'change_valuation_settings',
        setting: { asset: 'USDC', connectorId: 'coinbase-advanced-trade', enabled: true },
        expectedVersion: 0,
      };
      const request = await requestChange(harness, 'idem-read-other-kind', turnParityOn);
      await closeRequest.rejected(harness, request);

      expect(await readRequest(harness, request)).toMatchObject({
        kind: 'normalized-result',
        output: {
          kind: 'visible',
          request: { id: request.id, state: 'rejected' },
          prompt: {
            revision: 'decision-prompt.v2',
            requestId: request.id,
            material: turnParityOn,
          },
        },
      });
    });
  });

  it('publishes the decision prompt with the comparison and disclosures through authority.decision.begin', async () => {
    await withDatabase(async (harness) => {
      const request = await requestChange(
        harness,
        'idem-begin-op',
        changeControls(widenedWithWeakRecovery, 0),
      );
      const proof = proofFor(harness, request);
      const dispatched = await dispatch(
        composition(harness),
        harness.principal,
        'authority.decision.begin',
        {
          requestId: request.id,
          sessionId: harness.session.sessionId,
          proof: { ...proof.fields, signature: Buffer.from(proof.signature).toString('base64url') },
        },
      );
      expect(dispatched).toMatchObject({
        kind: 'normalized-result',
        output: {
          kind: 'begun',
          prompt: {
            requestKind: 'change_capability_controls',
            authorityRequested: 'execution_controls',
            material: {
              ...changeControls(widenedWithWeakRecovery, 0),
              changes: { kind: 'compared', fields: [...widenedFields, 'weakRecovery'] },
              disclosures: [liveDisclosure, weakRecoveryDisclosure],
            },
          },
        },
      });
    });
  });
});
