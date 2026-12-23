import Database from 'better-sqlite3';
import path from 'node:path';
import { Clock, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { OwnerSelectionProofFiles } from '../../src/composition/owner-selection-proof.js';
import {
  OWNER_SELECT_METHOD,
  OWNER_SELECTION_PROOF_FILE,
  ownerSelectionPayload,
  ownerSelectionProofDigest,
} from '@stendar/control/identity';
import { interpretRouteSelector } from '@stendar/control/authority';
import { DOCTOR_READ_OPERATION } from '@stendar/control/doctor';
import { OWNER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/assembly';
import {
  authenticatorRecoveryCommitment,
  recoveryCodeVerifier,
} from '@stendar/control/identity/recovery/assembly';
import {
  ACTION_RESTART_HOLD_CLEAR_OPERATION,
  ACTION_RESTART_HOLD_READ_OPERATION,
  ACTION_RESTART_HOLD_SET_OPERATION,
} from '@stendar/control/actions/operations';
import {
  PRODUCTION_PERSISTENCE_DEFINITIONS,
  resolveDaemonLayout,
} from '../../src/composition/daemon.js';
import { activateBuild } from '../fixtures/redesign/m2-lineage.js';
import {
  authedClient,
  authenticateHuman,
  cleanupCompositionHarness,
  decideControlChange,
  invokeOperation,
  invokeSecret,
  loginHuman,
  proofFor,
  recordOf,
  requestedAdmission,
  startInProcessDaemon,
  temporaryLayout,
  type CompositionLayout,
} from './composition-harness.js';
import { issueAgent } from './exchange-lifecycle-flow.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(() => cleanupCompositionHarness());

type Human = Awaited<ReturnType<typeof authenticateHuman>>;

const databasePath = (layout: CompositionLayout): string =>
  path.join(layout.stateDirectory, 'product.sqlite');

const readRows = (layout: CompositionLayout, sql: string, ...parameters: unknown[]) => {
  const database = new Database(databasePath(layout), { readonly: true, fileMustExist: true });
  try {
    return database.prepare(sql).all(...parameters) as Record<string, unknown>[];
  } finally {
    database.close();
  }
};

const ownerRows = (layout: CompositionLayout) =>
  readRows(layout, 'SELECT principal_id, established_by FROM stendar_identity_owner');

const associationRows = (layout: CompositionLayout) =>
  readRows(
    layout,
    'SELECT id, principal_id, credential_kind, credential_ref, access, created_by FROM stendar_identity_owner_associations',
  );

const outputOf = (result: unknown) => recordOf(recordOf(result)?.output);
const rejectionCode = (result: unknown) => recordOf(result)?.code;

const holdVersion = async (daemon: Parameters<typeof invokeOperation>[0], human: Human) =>
  Number(
    outputOf(
      await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        ACTION_RESTART_HOLD_READ_OPERATION,
        {},
        `hold-read-${String(Date.now())}`,
      ),
    )?.version,
  );

const changeHold = (
  daemon: Parameters<typeof invokeOperation>[0],
  human: Human,
  operationId: string,
  expectedVersion: number,
) =>
  invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    operationId,
    { expectedVersion },
    `${operationId}-${String(Date.now())}`,
  );

interface SignedSelection {
  readonly memberId?: string;
  readonly code?: string;
  readonly envelope?: Human;
}

const sendSelection = async (
  daemon: Parameters<typeof invokeOperation>[0],
  human: Human,
  sender: Human,
  payload: Uint8Array,
  secret: { readonly code: string } | { readonly stateProof: string },
) => {
  const proof = proofFor({
    privateKey: human.privateKey,
    session: human.session,
    payload,
    requestId: `owner-select-${String(Date.now())}`,
    methodId: OWNER_SELECT_METHOD,
  });
  const { use, signature, ...fields } = proof;
  const body = {
    method: OWNER_SELECT_METHOD,
    payload: {
      payload: Buffer.from(payload).toString('base64url'),
      proof: {
        ...fields,
        methodId: use.kind === 'method' ? use.methodId : '',
        signature: Buffer.from(signature).toString('base64url'),
      },
      ...secret,
    },
  } as const;
  const answer = await authedClient(
    daemon,
    sender.privateKey,
    sender.session,
    Buffer.from(JSON.stringify(body)),
    `owner-select-envelope-${String(Date.now())}`,
  ).ceremony(body);
  return recordOf(answer.payload);
};

const selectOwner = async (
  daemon: Parameters<typeof invokeOperation>[0],
  human: Human,
  code = unknownCode,
  signed: SignedSelection = {},
) =>
  sendSelection(
    daemon,
    human,
    signed.envelope ?? human,
    ownerSelectionPayload({
      memberId: signed.memberId ?? human.humanId,
      recoveryCodeDigest: authenticatorRecoveryCommitment(signed.code ?? code),
    }),
    { code },
  );

const selectOwnerWithProof = async (
  daemon: Parameters<typeof invokeOperation>[0],
  human: Human,
  proof: string,
) =>
  sendSelection(
    daemon,
    human,
    human,
    ownerSelectionPayload({
      memberId: human.humanId,
      stateProofDigest: ownerSelectionProofDigest(proof),
    }),
    { stateProof: proof },
  );

const recoveryCode = (seed: number): string =>
  Array.from(
    { length: 20 },
    (_, index) => 'ABCDEFGHJKMNPQRSTVWXYZ0123456789'[(seed * 7 + index * 3) % 32],
  ).join('');
const unknownCode = recoveryCode(31);

const seedRecoveryCodes = (layout: CompositionLayout, member: string, codes: readonly string[]) => {
  const database = new Database(databasePath(layout), { fileMustExist: true });
  try {
    database.transaction(() => {
      const setId = `rcs_${randomBytes(16).toString('hex')}`;
      database
        .prepare(
          "INSERT INTO stendar_identity_recovery_code_sets (id, human_id, version, created_at, invalidated) VALUES (?, ?, 1, '2026-12-01T00:00:00.000Z', 0)",
        )
        .run(setId, member);
      codes.forEach((code, ordinal) => {
        const salt = randomBytes(16);
        database
          .prepare(
            'INSERT INTO stendar_identity_recovery_codes (set_id, ordinal, salt, verifier, consumed) VALUES (?, ?, ?, ?, 0)',
          )
          .run(setId, ordinal, salt, Buffer.from(recoveryCodeVerifier(salt, code)));
      });
    })();
  } finally {
    database.close();
  }
};

interface PassphraseMaterial {
  readonly profileId: string;
  readonly encodingVersion: string;
  readonly salt: Buffer;
  readonly verifier: Buffer;
}

let passphrase: PassphraseMaterial;

beforeAll(async () => {
  const layout = temporaryLayout();
  const daemon = await startInProcessDaemon({ layout });
  await authenticateHuman(daemon);
  await daemon.stop();
  const [row] = readRows(
    layout,
    'SELECT profile_id, encoding_version, salt, verifier FROM stendar_identity_passphrase_authenticators',
  );
  passphrase = {
    profileId: String(row?.profile_id),
    encodingVersion: String(row?.encoding_version),
    salt: row?.salt as Buffer,
    verifier: row?.verifier as Buffer,
  };
}, 120_000);

interface SeededHuman {
  readonly id: string;
  readonly displayName: string;
  readonly state?: 'active' | 'inactive';
  readonly passphrase?: boolean;
}

const insertHuman = (database: Database.Database, human: SeededHuman) => {
  database
    .prepare(
      "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES (?, ?, ?, 1, '2026-12-01T00:00:00.000Z')",
    )
    .run(human.id, human.displayName, human.state ?? 'active');
  database
    .prepare('INSERT INTO stendar_identity_memberships (workspace_id, human_id) VALUES (?, ?)')
    .run('default', human.id);
  if (human.passphrase !== false) {
    database
      .prepare(
        "INSERT INTO stendar_identity_passphrase_authenticators (human_id, method, profile_id, encoding_version, salt, verifier, credential_version, revocation_version) VALUES (?, 'passphrase', ?, ?, ?, ?, 1, 0)",
      )
      .run(
        human.id,
        passphrase.profileId,
        passphrase.encodingVersion,
        passphrase.salt,
        passphrase.verifier,
      );
  }
};

const preOwnerDefinitions = PRODUCTION_PERSISTENCE_DEFINITIONS.slice(
  0,
  PRODUCTION_PERSISTENCE_DEFINITIONS.findIndex(
    (definition) => definition === OWNER_PERSISTENCE_DEFINITIONS[0],
  ),
);

const tableContents = (layout: CompositionLayout) =>
  Object.fromEntries(
    readRows(layout, "SELECT name FROM sqlite_schema WHERE type = 'table'")
      .map((row) => String(row.name))
      .filter(
        (name) =>
          !name.startsWith('sqlite_') &&
          !name.startsWith('stendar_lifecycle_') &&
          !name.startsWith('stendar_identity_owner') &&
          name !== 'stendar_identity_credential_associations' &&
          name !== 'stendar_authority_emergency_standings' &&
          name !== 'stendar_authority_emergency_action_numbers' &&
          !name.startsWith('stendar_audit_') &&
          name !== 'stendar_identity_authentication_throttle' &&
          name !== 'stendar_connectors_revisions',
      )
      .map((name) => [name, readRows(layout, `SELECT * FROM ${name} ORDER BY rowid`)]),
  );

const installationBeforeOwners = async (
  humans: readonly SeededHuman[],
  ...edits: readonly ((database: Database.Database) => void)[]
) => {
  const layout = temporaryLayout();
  const resolved = resolveDaemonLayout({ platform: process.platform, env: layout.env });
  if (resolved.kind !== 'located') throw new Error('expected the daemon to locate the layout');
  await activateBuild({
    stateDirectory: resolved.stateDirectory,
    productDatabasePath: resolved.productDatabasePath,
    definitions: preOwnerDefinitions,
  });
  const database = new Database(resolved.productDatabasePath, { fileMustExist: true });
  try {
    database.transaction(() => {
      database
        .prepare("INSERT INTO stendar_identity_workspaces (id, state) VALUES ('default', 'open')")
        .run();
      for (const human of humans) insertHuman(database, human);
      for (const edit of edits) edit(database);
    })();
  } finally {
    database.close();
  }
  return layout;
};

const startControlledDaemon = async (
  layout: CompositionLayout,
  ownerSelectionProofFiles?: OwnerSelectionProofFiles,
) => {
  const startWall = Date.now();
  const startMonotonic = Math.round(performance.now());
  let elapsed = 0;
  let wallShift = 0;
  const clock = Effect.runSync(Effect.scoped(TestClock.make()));
  const daemon = await startInProcessDaemon({
    layout,
    ...(ownerSelectionProofFiles === undefined ? {} : { ownerSelectionProofFiles }),
    controlledTime: {
      readings: {
        wallClockNow: () => startWall + elapsed + wallShift,
        monotonicNow: () => startMonotonic + elapsed,
      },
      clock: clock satisfies Clock.Clock,
    },
  });
  const advance = async (milliseconds: number) => {
    elapsed += milliseconds;
    await Effect.runPromise(clock.adjust(milliseconds));
  };
  await advance(clockSettlingMilliseconds);
  return {
    daemon,
    advance,
    shiftWallClock: (milliseconds: number) => {
      wallShift = milliseconds;
    },
  };
};

const startSettledDaemon = async (
  layout: CompositionLayout,
  ownerSelectionProofFiles?: OwnerSelectionProofFiles,
) => (await startControlledDaemon(layout, ownerSelectionProofFiles)).daemon;

const clockSettlingMilliseconds = 65_000;

const routeEveryRequestTo = (layout: CompositionLayout, member: string) => {
  const database = new Database(databasePath(layout), { fileMustExist: true });
  try {
    database.transaction(() => {
      const routes = database
        .prepare(
          'SELECT r.selector_key, r.revision, r.selector_json FROM stendar_authority_active_routes a JOIN stendar_authority_route_revisions r ON r.selector_key = a.selector_key AND r.revision = a.revision',
        )
        .all() as { selector_key: string; revision: number; selector_json: string }[];
      if (routes.length === 0) throw new Error('expected an enrolled route');
      for (const route of routes) {
        const revision = route.revision + 1;
        database
          .prepare(
            "INSERT INTO stendar_authority_route_revisions (selector_key, revision, selector_json, mutation, primary_human_id, fallback_human_id, fallback_delay_ms, actor_human_id, challenge_id) VALUES (?, ?, ?, 'replace', ?, NULL, NULL, ?, ?)",
          )
          .run(
            route.selector_key,
            revision,
            route.selector_json,
            member,
            member,
            `hch_${randomBytes(16).toString('hex')}`,
          );
        database
          .prepare('UPDATE stendar_authority_active_routes SET revision = ? WHERE selector_key = ?')
          .run(revision, route.selector_key);
      }
    })();
  } finally {
    database.close();
  }
};

const proposeAgent = (
  daemon: Parameters<typeof invokeOperation>[0],
  credentialSecret: string,
  label: string,
) =>
  invokeSecret(
    daemon,
    credentialSecret,
    'authority.control-change.create',
    {
      idempotencyKey: `idem-${label}`,
      callerRequestId: `caller-${label}`,
      proposal: {
        kind: 'issue_credential',
        principalKind: 'agent',
        displayName: `Proposed by ${label}`,
        scopes: ['actions:read'],
      },
    },
    { idempotencyKey: `idem-${label}`, requestId: `caller-${label}` },
  );

const credentialCount = (layout: CompositionLayout) =>
  readRows(layout, 'SELECT COUNT(*) AS count FROM stendar_identity_credentials')[0]?.count;

const codesSpent = (layout: CompositionLayout) =>
  readRows(
    layout,
    'SELECT COUNT(*) AS count FROM stendar_identity_recovery_codes WHERE consumed = 1',
  )[0]?.count;

const endSession = async (daemon: Parameters<typeof invokeOperation>[0], human: Human) => {
  const payload = Buffer.from('{}');
  const proof = proofFor({
    privateKey: human.privateKey,
    session: human.session,
    payload,
    requestId: `session-end-${String(Date.now())}`,
    methodId: 'identity.session.end',
  });
  const { use, signature, ...fields } = proof;
  const body = {
    method: 'identity.session.end',
    payload: {
      payload: payload.toString('base64url'),
      proof: {
        ...fields,
        methodId: use.kind === 'method' ? use.methodId : '',
        signature: Buffer.from(signature).toString('base64url'),
      },
    },
  } as const;
  const answer = await authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from(JSON.stringify(body)),
    `session-end-envelope-${String(Date.now())}`,
  ).ceremony(body);
  return recordOf(answer.payload);
};

const routeSelectors = {
  global: interpretRouteSelector({ kind: 'global' }),
  policy: interpretRouteSelector({ kind: 'control_change_category', category: 'policy' }),
};

const withApprovals =
  (input: {
    readonly grantHolder: string | null;
    readonly otherGrantHolders?: readonly string[];
    readonly routes: Partial<Record<keyof typeof routeSelectors, string>>;
  }) =>
  (database: Database.Database) => {
    const holders = [
      ...(input.grantHolder === null ? [] : [input.grantHolder]),
      ...(input.otherGrantHolders ?? []),
    ];
    for (const holder of holders) {
      database
        .prepare(
          "INSERT INTO stendar_authority_grants (id, human_id, permission, scope, created_by_kind, revoked_at) VALUES (?, ?, 'approval_routing:manage', 'global', 'initial_enrollment', NULL)",
        )
        .run(`grt_${randomBytes(16).toString('hex')}`, holder);
    }
    for (const [name, primary] of Object.entries(input.routes)) {
      const selector = routeSelectors[name as keyof typeof routeSelectors];
      if (selector.kind !== 'supported') throw new Error(`expected the ${name} selector`);
      database
        .prepare(
          "INSERT INTO stendar_authority_route_revisions (selector_key, revision, selector_json, mutation, primary_human_id, fallback_human_id, fallback_delay_ms, actor_human_id, challenge_id) VALUES (?, 1, ?, 'replace', ?, NULL, NULL, ?, ?)",
        )
        .run(
          selector.selectorKey,
          JSON.stringify(selector.canonical),
          primary,
          input.grantHolder ?? primary,
          `hch_${randomBytes(16).toString('hex')}`,
        );
      database
        .prepare(
          'INSERT INTO stendar_authority_active_routes (selector_key, revision) VALUES (?, 1)',
        )
        .run(selector.selectorKey);
    }
  };

const ownerPartOf = async (daemon: Parameters<typeof invokeOperation>[0], human: Human) => {
  const report = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    DOCTOR_READ_OPERATION,
    {},
    `doctor-${String(Date.now())}`,
  );
  const parts = outputOf(report)?.parts;
  return (Array.isArray(parts) ? parts : [])
    .map((part) => recordOf(part))
    .filter((part) => part?.kind === 'owner')
    .map((part) => ({ cause: part?.cause, state: part?.state }));
};

describe('installation owner', () => {
  it('records exactly one owner and one passphrase association at setup, keeps their IDs across a restart, and a second setup takes nothing', async () => {
    const layout = temporaryLayout();
    const first = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(first);
    expect(ownerRows(layout)).toEqual([
      { principal_id: owner.humanId, established_by: 'enrollment' },
    ]);
    const associations = associationRows(layout);
    expect(associations).toEqual([
      {
        id: matching.stringMatching(/^oca_[0-9a-f]{32}$/u),
        principal_id: owner.humanId,
        credential_kind: 'passphrase',
        credential_ref: owner.humanId,
        access: 'unrestricted',
        created_by: 'enrollment',
      },
    ]);
    const ownerAudits = () =>
      readRows(
        layout,
        "SELECT actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'identity.owner.established'",
      ).map((row) => {
        const evidence: unknown = JSON.parse(String(row.evidence_json));
        return { actor: row.actor_id, evidence };
      });
    expect(ownerAudits()).toEqual([
      {
        actor: owner.humanId,
        evidence: matching.objectContaining({
          ownerId: owner.humanId,
          ownerAssociationId: associations[0]?.id,
          establishedBy: 'enrollment',
        }),
      },
    ]);
    const auditsAtSetup = ownerAudits();
    await first.stop();

    const second = await startInProcessDaemon({ layout });
    expect(await requestedAdmission(second.admission).decision).toMatchObject({
      kind: 'initialized',
      humanId: owner.humanId,
    });
    expect(ownerRows(layout)).toEqual([
      { principal_id: owner.humanId, established_by: 'enrollment' },
    ]);
    expect(associationRows(layout)).toEqual(associations);
    expect(ownerAudits()).toEqual(auditsAtSetup);
    const refused = await selectOwner(second, await loginHuman(second, owner.humanId));
    expect(refused).toEqual({ kind: 'rejected', reason: 'owner-already-recorded' });
    expect(() => {
      const database = new Database(databasePath(layout), { fileMustExist: true });
      try {
        database.prepare('UPDATE stendar_identity_owner SET principal_id = principal_id').run();
      } finally {
        database.close();
      }
    }).toThrow(/recorded once/u);
    await second.stop();
  }, 180_000);

  it('lets only the owner clear the restart hold, which grants, and refuses another human and an agent without changing it', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, owner, 'owner-check-agent', ['actions:read']);
    const set = await changeHold(
      daemon,
      owner,
      ACTION_RESTART_HOLD_SET_OPERATION,
      await holdVersion(daemon, owner),
    );
    expect(outputOf(set)?.kind, JSON.stringify(set)).toBe('set');

    const database = new Database(databasePath(layout), { fileMustExist: true });
    try {
      insertHuman(database, { id: 'hum_second', displayName: 'Second human' });
    } finally {
      database.close();
    }
    const other = await loginHuman(daemon, 'hum_second');
    const version = await holdVersion(daemon, owner);
    const byOther = await changeHold(daemon, other, ACTION_RESTART_HOLD_CLEAR_OPERATION, version);
    expect(rejectionCode(byOther)).toBe('OPERATION_UNAVAILABLE');
    expect(JSON.stringify(byOther)).toContain('not-the-owner');

    const byAgent = await invokeSecret(
      daemon,
      agent.credentialSecret,
      ACTION_RESTART_HOLD_CLEAR_OPERATION,
      { expectedVersion: version },
    );
    expect(byAgent).toEqual({ kind: 'operation-unavailable' });
    expect(await holdVersion(daemon, owner)).toBe(version);

    const byOwner = await changeHold(daemon, owner, ACTION_RESTART_HOLD_CLEAR_OPERATION, version);
    expect(outputOf(byOwner)?.kind).toBe('cleared');
    await daemon.stop();
  }, 180_000);

  it('makes the only active human with a passphrase the owner on upgrade and keeps every other record', async () => {
    const layout = await installationBeforeOwners([{ id: 'hum_only', displayName: 'Only' }]);
    const before = tableContents(layout);
    const daemon = await startSettledDaemon(layout);
    expect(ownerRows(layout)).toEqual([{ principal_id: 'hum_only', established_by: 'upgrade' }]);
    expect(associationRows(layout)).toEqual([
      matching.objectContaining({
        principal_id: 'hum_only',
        credential_ref: 'hum_only',
        created_by: 'upgrade',
      }),
    ]);
    expect(tableContents(layout)).toEqual(before);
    const owner = await loginHuman(daemon, 'hum_only');
    const set = await changeHold(
      daemon,
      owner,
      ACTION_RESTART_HOLD_SET_OPERATION,
      await holdVersion(daemon, owner),
    );
    expect(outputOf(set)?.kind).toBe('set');
    const cleared = await changeHold(
      daemon,
      owner,
      ACTION_RESTART_HOLD_CLEAR_OPERATION,
      await holdVersion(daemon, owner),
    );
    expect(outputOf(cleared)?.kind).toBe('cleared');
    const upgradeAudits = () =>
      readRows(
        layout,
        "SELECT actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'identity.owner.established'",
      ).map((row) => ({
        actor: row.actor_id,
        evidence: JSON.parse(String(row.evidence_json)) as unknown,
      }));
    const [association] = associationRows(layout);
    const recorded = [
      {
        actor: null,
        evidence: {
          fact: 'identity.owner',
          ownerId: 'hum_only',
          ownerAssociationId: association?.id,
          establishedBy: 'upgrade',
          stendarAttribution: { actorId: null, subjectCredentialIds: [] },
        },
      },
    ];
    expect(upgradeAudits()).toEqual(recorded);
    await daemon.stop();
    const restarted = await startSettledDaemon(layout);
    expect(upgradeAudits()).toEqual(recorded);
    await restarted.stop();
  }, 240_000);

  it.each([
    {
      name: 'two humans with the same name',
      humans: [
        { id: 'hum_first', displayName: 'Same name' },
        { id: 'hum_second', displayName: 'Same name' },
      ],
    },
    {
      name: 'an inactive human',
      humans: [{ id: 'hum_first', displayName: 'Inactive', state: 'inactive' as const }],
    },
    {
      name: 'a human without a passphrase',
      humans: [{ id: 'hum_first', displayName: 'No passphrase', passphrase: false }],
    },
  ])(
    'leaves ownership unresolved on upgrade with $name and promotes nobody',
    async ({ humans }) => {
      const layout = await installationBeforeOwners(humans);
      const before = tableContents(layout);
      const daemon = await startInProcessDaemon({ layout });
      expect(ownerRows(layout)).toEqual([]);
      expect(associationRows(layout)).toEqual([]);
      expect(tableContents(layout)).toEqual(before);
      expect(
        readRows(
          layout,
          "SELECT COUNT(*) AS count FROM stendar_audit_records WHERE event_type = 'identity.owner.established'",
        )[0]?.count,
      ).toBe(0);
      await daemon.stop();
    },
    180_000,
  );

  it('refuses a second setup on an installation whose member is ambiguous by name, rather than failing, and records no owner', async () => {
    const layout = await installationBeforeOwners([
      { id: 'hum_first', displayName: 'Same name' },
      { id: 'hum_second', displayName: 'Same name' },
    ]);
    const daemon = await startSettledDaemon(layout);

    const { decision } = requestedAdmission(daemon.admission);

    expect(await decision).toEqual({ kind: 'rejected', reason: 'member-ambiguous' });
    expect(ownerRows(layout)).toEqual([]);
    await daemon.stop();
  }, 240_000);

  it('refuses every grant while ownership is unresolved, lets a member select themselves only with one of their unused recovery codes, and keeps that choice across a restart', async () => {
    const layout = await installationBeforeOwners(
      [
        { id: 'hum_first', displayName: 'Same name' },
        { id: 'hum_second', displayName: 'Same name' },
      ],
      withApprovals({ grantHolder: 'hum_second', routes: {} }),
    );
    const codes = [0, 1, 2, 3, 4, 5, 6, 7].map(recoveryCode);
    seedRecoveryCodes(layout, 'hum_second', codes);
    const daemon = await startSettledDaemon(layout);
    const first = await loginHuman(daemon, 'hum_first');
    const second = await loginHuman(daemon, 'hum_second');
    const set = await changeHold(
      daemon,
      first,
      ACTION_RESTART_HOLD_SET_OPERATION,
      await holdVersion(daemon, first),
    );
    expect(outputOf(set)?.kind).toBe('set');
    const unresolved = await changeHold(
      daemon,
      first,
      ACTION_RESTART_HOLD_CLEAR_OPERATION,
      await holdVersion(daemon, first),
    );
    expect(rejectionCode(unresolved)).toBe('OPERATION_UNAVAILABLE');
    expect(JSON.stringify(unresolved)).toContain('ownership-unresolved');

    expect(await selectOwner(daemon, first)).toEqual({
      kind: 'rejected',
      reason: 'not-approvals-administrator',
    });
    expect(await selectOwner(daemon, second, unknownCode)).toEqual({
      kind: 'rejected',
      reason: 'wrong-code',
    });
    expect(ownerRows(layout)).toEqual([]);
    expect(await selectOwner(daemon, second, codes[3])).toMatchObject({
      kind: 'selected',
      ownerId: 'hum_second',
    });
    expect(
      readRows(layout, 'SELECT ordinal FROM stendar_identity_recovery_codes WHERE consumed = 1'),
    ).toEqual([{ ordinal: 3 }]);
    expect(await selectOwner(daemon, first)).toEqual({
      kind: 'rejected',
      reason: 'owner-already-recorded',
    });
    expect(ownerRows(layout)).toEqual([
      { principal_id: 'hum_second', established_by: 'selection' },
    ]);
    await daemon.stop();

    const restarted = await startSettledDaemon(layout);
    expect(ownerRows(layout)).toEqual([
      { principal_id: 'hum_second', established_by: 'selection' },
    ]);
    const firstAgain = await loginHuman(restarted, 'hum_first');
    const secondAgain = await loginHuman(restarted, 'hum_second');
    const version = await holdVersion(restarted, secondAgain);
    const byFirst = await changeHold(
      restarted,
      firstAgain,
      ACTION_RESTART_HOLD_CLEAR_OPERATION,
      version,
    );
    expect(rejectionCode(byFirst)).toBe('OPERATION_UNAVAILABLE');
    const bySecond = await changeHold(
      restarted,
      secondAgain,
      ACTION_RESTART_HOLD_CLEAR_OPERATION,
      version,
    );
    expect(outputOf(bySecond)?.kind).toBe('cleared');
    expect(
      readRows(
        layout,
        "SELECT COUNT(*) AS count FROM stendar_audit_records WHERE event_type = 'identity.owner.established'",
      )[0]?.count,
    ).toBe(1);
    await restarted.stop();
  }, 240_000);

  it('lets the approvals administrator with no unused recovery codes select themselves with the owner-only selection proof the daemon writes, which is refused while codes remain or when wrong, consumed on use, never recorded, and not reissued once ownership resolves', async () => {
    const layout = await installationBeforeOwners(
      [
        { id: 'hum_first', displayName: 'Same name' },
        { id: 'hum_second', displayName: 'Same name' },
      ],
      withApprovals({ grantHolder: 'hum_second', routes: {} }),
    );
    const codes = [0, 1].map(recoveryCode);
    seedRecoveryCodes(layout, 'hum_second', codes);
    const proofPath = path.join(layout.stateDirectory, OWNER_SELECTION_PROOF_FILE);
    const daemon = await startSettledDaemon(layout);
    expect(statSync(proofPath).mode & 0o777).toBe(0o600);
    const proof = readFileSync(proofPath, 'utf8').trim();
    expect(proof.length).toBeGreaterThan(40);
    const first = await loginHuman(daemon, 'hum_first');
    const second = await loginHuman(daemon, 'hum_second');

    expect(await selectOwnerWithProof(daemon, second, proof)).toEqual({
      kind: 'rejected',
      reason: 'recovery-codes-exist',
    });
    expect(await selectOwnerWithProof(daemon, first, proof)).toEqual({
      kind: 'rejected',
      reason: 'not-approvals-administrator',
    });
    const database = new Database(databasePath(layout));
    database.prepare('UPDATE stendar_identity_recovery_codes SET consumed = 1').run();
    database.close();
    expect(await selectOwnerWithProof(daemon, second, `${proof}x`)).toEqual({
      kind: 'rejected',
      reason: 'wrong-proof',
    });
    expect(ownerRows(layout)).toEqual([]);
    expect(await selectOwnerWithProof(daemon, second, proof)).toMatchObject({
      kind: 'selected',
      ownerId: 'hum_second',
    });
    expect(existsSync(proofPath)).toBe(false);
    expect(ownerRows(layout)).toEqual([
      { principal_id: 'hum_second', established_by: 'selection' },
    ]);
    const established = readRows(
      layout,
      "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'identity.owner.established'",
    );
    expect(established).toHaveLength(1);
    expect(JSON.stringify(established)).toContain('state-proof');
    expect(JSON.stringify(readRows(layout, 'SELECT * FROM stendar_audit_records'))).not.toContain(
      proof,
    );
    expect(await selectOwnerWithProof(daemon, second, proof)).toEqual({
      kind: 'rejected',
      reason: 'owner-already-recorded',
    });
    await daemon.stop();

    const restarted = await startSettledDaemon(layout);
    expect(existsSync(proofPath)).toBe(false);
    await restarted.stop();
  }, 240_000);

  it('keeps Doctor answering with the owner part when the selection proof cannot be written again, and writes it once the state directory takes it', async () => {
    const layout = await installationBeforeOwners(
      [
        { id: 'hum_first', displayName: 'Same name' },
        { id: 'hum_second', displayName: 'Same name' },
      ],
      withApprovals({ grantHolder: 'hum_second', routes: {} }),
    );
    const proofPath = path.join(layout.stateDirectory, OWNER_SELECTION_PROOF_FILE);
    let writable = true;
    const daemon = await startSettledDaemon(layout, {
      exists: existsSync,
      write: (target, contents) => {
        if (!writable) throw new Error('read-only file system');
        writeFileSync(target, contents, { mode: 0o600 });
      },
      remove: (target) => {
        rmSync(target, { force: true });
      },
    });
    const administrator = await loginHuman(daemon, 'hum_second');
    expect(existsSync(proofPath)).toBe(true);

    writable = false;
    rmSync(proofPath);
    expect(await ownerPartOf(daemon, administrator)).toEqual([
      { cause: 'owner_unresolved', state: 'no-owner-recorded' },
    ]);
    expect(existsSync(proofPath)).toBe(false);

    writable = true;
    expect(await ownerPartOf(daemon, administrator)).toEqual([
      { cause: 'owner_unresolved', state: 'no-owner-recorded' },
    ]);
    expect(readFileSync(proofPath, 'utf8').trim().length).toBeGreaterThan(40);
    await daemon.stop();
  }, 240_000);

  it('gives an agent proposal for a grant no effect: a member who is not the owner cannot accept it even when it is assigned to them, and the owner can accept the same grant', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const proposer = await issueAgent(daemon, owner, 'proposing-agent', ['actions:read']);
    const database = new Database(databasePath(layout), { fileMustExist: true });
    try {
      insertHuman(database, { id: 'hum_second', displayName: 'Second member' });
    } finally {
      database.close();
    }
    const credentialsBefore = credentialCount(layout);
    const toOwner = await proposeAgent(daemon, proposer.credentialSecret, 'proposal-to-owner');
    const ownerRequest = recordOf(recordOf(recordOf(toOwner)?.output)?.request);
    expect(recordOf(ownerRequest?.assignment)).toMatchObject({
      assignedHumanId: owner.humanId,
    });

    routeEveryRequestTo(layout, 'hum_second');
    const other = await loginHuman(daemon, 'hum_second');
    const toMember = await proposeAgent(daemon, proposer.credentialSecret, 'proposal-to-member');
    const proposed = recordOf(recordOf(recordOf(toMember)?.output)?.request);
    expect(proposed?.id).not.toBe(ownerRequest?.id);
    expect(recordOf(proposed?.proposal)).toMatchObject({
      kind: 'issue_credential',
      principalKind: 'agent',
      scopes: ['actions:read'],
    });
    expect(recordOf(ownerRequest?.proposal)).toMatchObject({
      kind: 'issue_credential',
      principalKind: 'agent',
      scopes: ['actions:read'],
    });
    expect(recordOf(proposed?.assignment)).toMatchObject({ assignedHumanId: 'hum_second' });
    const byMember = await decideControlChange(
      daemon,
      other,
      toMember,
      'accepted',
      'member-accept',
    );
    expect(rejectionCode(byMember)).toBe('OPERATION_UNAVAILABLE');
    expect(JSON.stringify(byMember)).toContain('not-the-owner');
    const afterMember = await invokeOperation(
      daemon,
      other.privateKey,
      other.session,
      'authority.control-change.read',
      { requestId: proposed?.id },
      'read-after-member',
    );
    expect(recordOf(recordOf(outputOf(afterMember))?.request)?.state).toBe('pending');
    expect(credentialCount(layout)).toBe(credentialsBefore);

    const byOwner = await decideControlChange(daemon, owner, toOwner, 'accepted', 'owner-accept');
    expect(outputOf(byOwner)?.credentialId, JSON.stringify(byOwner)).toEqual(matching.any(String));
    expect(credentialCount(layout)).toBe(Number(credentialsBefore) + 1);
    await daemon.stop();
  }, 180_000);

  it('refuses owner selection after the two-minute login window, for a proof signed over another code or member, or sent by another session, spending no code and recording no owner, and accepts it inside the window', async () => {
    const layout = await installationBeforeOwners(
      [
        { id: 'hum_first', displayName: 'Same name' },
        { id: 'hum_second', displayName: 'Same name' },
      ],
      withApprovals({ grantHolder: 'hum_second', routes: {} }),
    );
    const firstCodes = [10, 11, 12, 13, 14, 15, 16, 17].map(recoveryCode);
    const codes = [0, 1, 2, 3, 4, 5, 6, 7].map(recoveryCode);
    seedRecoveryCodes(layout, 'hum_first', firstCodes);
    seedRecoveryCodes(layout, 'hum_second', codes);
    const { daemon, advance } = await startControlledDaemon(layout);

    const stale = await loginHuman(daemon, 'hum_second');
    for (let step = 0; step < 4; step += 1) await advance(30_500);
    expect(await selectOwner(daemon, stale, codes[0])).toEqual({
      kind: 'rejected',
      reason: 'presence-not-fresh',
    });

    const second = await loginHuman(daemon, 'hum_second');
    expect(await selectOwner(daemon, second, codes[0], { code: recoveryCode(1) })).toEqual({
      kind: 'rejected',
      reason: 'payload',
    });
    expect(await selectOwner(daemon, second, codes[0], { memberId: 'hum_first' })).toEqual({
      kind: 'rejected',
      reason: 'payload',
    });
    const other = await loginHuman(daemon, 'hum_first');
    expect(await selectOwner(daemon, second, codes[0], { envelope: other })).toEqual({
      kind: 'rejected',
      reason: 'caller',
    });

    expect(codesSpent(layout)).toBe(0);
    expect(ownerRows(layout)).toEqual([]);

    const fresh = await loginHuman(daemon, 'hum_second');
    for (let step = 0; step < 4; step += 1) await advance(27_500);
    expect(await selectOwner(daemon, fresh, codes[2])).toMatchObject({
      kind: 'selected',
      ownerId: 'hum_second',
    });
    expect(codesSpent(layout)).toBe(1);
    await daemon.stop();
  }, 240_000);

  it('refuses owner selection past the recovery attempt limit, even with an unused code, spending no code and recording no owner', async () => {
    const layout = await installationBeforeOwners(
      [
        { id: 'hum_first', displayName: 'Same name' },
        { id: 'hum_second', displayName: 'Same name' },
      ],
      withApprovals({ grantHolder: 'hum_first', routes: {} }),
    );
    const firstCodes = [10, 11, 12, 13, 14, 15, 16, 17].map(recoveryCode);
    seedRecoveryCodes(layout, 'hum_first', firstCodes);
    const daemon = await startSettledDaemon(layout);
    const first = await loginHuman(daemon, 'hum_first');

    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(await selectOwner(daemon, first, unknownCode)).toEqual({
        kind: 'rejected',
        reason: 'wrong-code',
      });
    }
    expect(await selectOwner(daemon, first, firstCodes[0])).toEqual({
      kind: 'rejected',
      reason: 'admission-limited',
    });

    expect(codesSpent(layout)).toBe(0);
    expect(ownerRows(layout)).toEqual([]);
    await daemon.stop();
  }, 240_000);

  it('refuses owner selection while trusted time is uncertain, spending no code and recording no owner', async () => {
    const layout = await installationBeforeOwners(
      [
        { id: 'hum_first', displayName: 'Same name' },
        { id: 'hum_second', displayName: 'Same name' },
      ],
      withApprovals({ grantHolder: 'hum_second', routes: {} }),
    );
    const codes = [0, 1, 2, 3, 4, 5, 6, 7].map(recoveryCode);
    seedRecoveryCodes(layout, 'hum_second', codes);
    const { daemon, shiftWallClock } = await startControlledDaemon(layout);
    const second = await loginHuman(daemon, 'hum_second');
    shiftWallClock(-10_000);
    await expect(selectOwner(daemon, second, codes[0])).rejects.toThrow(
      /authentication was rejected/u,
    );
    expect(codesSpent(layout)).toBe(0);
    expect(ownerRows(layout)).toEqual([]);
    await daemon.stop();
  }, 180_000);

  it('refuses a grant from a session that has ended or a member deactivated after logging in, leaving the hold and the owner as they were', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const set = await changeHold(
      daemon,
      owner,
      ACTION_RESTART_HOLD_SET_OPERATION,
      await holdVersion(daemon, owner),
    );
    expect(outputOf(set)?.kind).toBe('set');
    const version = await holdVersion(daemon, owner);
    const owners = ownerRows(layout);

    const ended = await loginHuman(daemon, owner.humanId);
    expect(await endSession(daemon, ended)).toMatchObject({ kind: 'ended' });
    await expect(
      changeHold(daemon, ended, ACTION_RESTART_HOLD_CLEAR_OPERATION, version),
    ).rejects.toThrow(/authentication was rejected/u);

    const deactivated = await loginHuman(daemon, owner.humanId);
    const database = new Database(databasePath(layout), { fileMustExist: true });
    try {
      database
        .prepare(
          "UPDATE stendar_identity_humans SET authority_state = 'inactive', authority_epoch = authority_epoch + 1 WHERE id = ?",
        )
        .run(owner.humanId);
    } finally {
      database.close();
    }
    await expect(
      changeHold(daemon, deactivated, ACTION_RESTART_HOLD_CLEAR_OPERATION, version),
    ).rejects.toThrow(/authentication was rejected/u);
    expect(readRows(layout, 'SELECT held, version FROM stendar_actions_restart_hold')).toEqual([
      { held: 1, version },
    ]);
    expect(ownerRows(layout)).toEqual(owners);
    await daemon.stop();
  }, 180_000);

  it('lets only the approvals administrator select themselves as owner, and refuses everyone when the routing grant and the route name different members', async () => {
    const members = [
      { id: 'hum_first', displayName: 'Same name' },
      { id: 'hum_second', displayName: 'Same name' },
    ];
    const firstCodes = [10, 11, 12, 13, 14, 15, 16, 17].map(recoveryCode);
    const secondCodes = [0, 1, 2, 3, 4, 5, 6, 7].map(recoveryCode);

    const split = await installationBeforeOwners(
      members,
      withApprovals({ grantHolder: 'hum_first', routes: { global: 'hum_second' } }),
    );
    seedRecoveryCodes(split, 'hum_first', firstCodes);
    seedRecoveryCodes(split, 'hum_second', secondCodes);
    const splitDaemon = await startSettledDaemon(split);
    const holder = await loginHuman(splitDaemon, 'hum_first');
    const primary = await loginHuman(splitDaemon, 'hum_second');
    expect(await ownerPartOf(splitDaemon, holder)).toEqual([
      { cause: 'owner_unreachable', state: 'approvals-administrator-split' },
    ]);
    expect(await selectOwner(splitDaemon, holder, firstCodes[0])).toEqual({
      kind: 'rejected',
      reason: 'approvals-administrator-split',
    });
    expect(await selectOwner(splitDaemon, primary, secondCodes[0])).toEqual({
      kind: 'rejected',
      reason: 'approvals-administrator-split',
    });
    expect(codesSpent(split)).toBe(0);
    expect(ownerRows(split)).toEqual([]);
    await splitDaemon.stop();

    const agreed = await installationBeforeOwners(
      members,
      withApprovals({ grantHolder: 'hum_first', routes: { global: 'hum_first' } }),
    );
    seedRecoveryCodes(agreed, 'hum_first', firstCodes);
    seedRecoveryCodes(agreed, 'hum_second', secondCodes);
    const daemon = await startSettledDaemon(agreed);
    const administrator = await loginHuman(daemon, 'hum_first');
    const other = await loginHuman(daemon, 'hum_second');
    expect(await ownerPartOf(daemon, administrator)).toEqual([
      { cause: 'owner_unresolved', state: 'no-owner-recorded' },
    ]);
    expect(await selectOwner(daemon, other, secondCodes[0])).toEqual({
      kind: 'rejected',
      reason: 'not-approvals-administrator',
    });
    expect(codesSpent(agreed)).toBe(0);
    expect(await selectOwner(daemon, administrator, firstCodes[0])).toMatchObject({
      kind: 'selected',
      ownerId: 'hum_first',
    });
    expect(ownerRows(agreed)).toEqual([{ principal_id: 'hum_first', established_by: 'selection' }]);
    expect(codesSpent(agreed)).toBe(1);
    await daemon.stop();
  }, 240_000);

  it('refuses every member, and Doctor reports the approvals administrator missing, when nobody holds the routing grant, even when a route names a member', async () => {
    const members = [
      { id: 'hum_first', displayName: 'Same name' },
      { id: 'hum_second', displayName: 'Same name' },
    ];
    const firstCodes = [10, 11, 12, 13, 14, 15, 16, 17].map(recoveryCode);
    const secondCodes = [0, 1, 2, 3, 4, 5, 6, 7].map(recoveryCode);

    for (const routes of [{}, { global: 'hum_second' }]) {
      const layout = await installationBeforeOwners(
        members,
        withApprovals({ grantHolder: null, routes }),
      );
      seedRecoveryCodes(layout, 'hum_first', firstCodes);
      seedRecoveryCodes(layout, 'hum_second', secondCodes);
      const daemon = await startSettledDaemon(layout);
      const first = await loginHuman(daemon, 'hum_first');
      const second = await loginHuman(daemon, 'hum_second');

      expect(await ownerPartOf(daemon, first)).toEqual([
        { cause: 'owner_unreachable', state: 'approvals-administrator-missing' },
      ]);
      expect(await selectOwner(daemon, first, firstCodes[0])).toEqual({
        kind: 'rejected',
        reason: 'approvals-administrator-missing',
      });
      expect(await selectOwner(daemon, second, secondCodes[0])).toEqual({
        kind: 'rejected',
        reason: 'approvals-administrator-missing',
      });
      expect(codesSpent(layout)).toBe(0);
      expect(ownerRows(layout)).toEqual([]);
      await daemon.stop();
    }
  }, 240_000);

  it('counts an installation with no active route as agreeing with the grant holder, and a category route that names another member as a split', async () => {
    const members = [
      { id: 'hum_first', displayName: 'Same name' },
      { id: 'hum_second', displayName: 'Same name' },
    ];
    const firstCodes = [10, 11, 12, 13, 14, 15, 16, 17].map(recoveryCode);
    const secondCodes = [0, 1, 2, 3, 4, 5, 6, 7].map(recoveryCode);

    const category = await installationBeforeOwners(
      members,
      withApprovals({
        grantHolder: 'hum_first',
        routes: { global: 'hum_first', policy: 'hum_second' },
      }),
    );
    seedRecoveryCodes(category, 'hum_first', firstCodes);
    const categoryDaemon = await startSettledDaemon(category);
    const holder = await loginHuman(categoryDaemon, 'hum_first');
    expect(await ownerPartOf(categoryDaemon, holder)).toEqual([
      { cause: 'owner_unreachable', state: 'approvals-administrator-split' },
    ]);
    expect(await selectOwner(categoryDaemon, holder, firstCodes[0])).toEqual({
      kind: 'rejected',
      reason: 'approvals-administrator-split',
    });
    expect(codesSpent(category)).toBe(0);
    expect(ownerRows(category)).toEqual([]);
    await categoryDaemon.stop();

    const routeless = await installationBeforeOwners(
      members,
      withApprovals({ grantHolder: 'hum_first', routes: {} }),
    );
    seedRecoveryCodes(routeless, 'hum_second', secondCodes);
    const daemon = await startSettledDaemon(routeless);
    const administrator = await loginHuman(daemon, 'hum_first');
    const other = await loginHuman(daemon, 'hum_second');
    expect(await ownerPartOf(daemon, administrator)).toEqual([
      { cause: 'owner_unresolved', state: 'no-owner-recorded' },
    ]);
    expect(await selectOwner(daemon, other, secondCodes[0])).toEqual({
      kind: 'rejected',
      reason: 'not-approvals-administrator',
    });
    expect(await selectOwner(daemon, administrator)).toEqual({
      kind: 'rejected',
      reason: 'no-recovery-codes',
    });
    expect(codesSpent(routeless)).toBe(0);
    expect(ownerRows(routeless)).toEqual([]);
    await daemon.stop();
  }, 240_000);

  it('counts only active routing grant holders, and has Doctor send an approvals administrator who cannot be selected to direct recovery', async () => {
    const secondCodes = [0, 1, 2, 3, 4, 5, 6, 7].map(recoveryCode);
    const firstCodes = [10, 11, 12, 13, 14, 15, 16, 17].map(recoveryCode);

    const inactiveHolder = await installationBeforeOwners(
      [
        { id: 'hum_first', displayName: 'Same name', state: 'inactive' },
        { id: 'hum_second', displayName: 'Same name' },
      ],
      withApprovals({ grantHolder: 'hum_first', routes: {} }),
    );
    seedRecoveryCodes(inactiveHolder, 'hum_second', secondCodes);
    const inactiveDaemon = await startSettledDaemon(inactiveHolder);
    const remaining = await loginHuman(inactiveDaemon, 'hum_second');
    expect(await ownerPartOf(inactiveDaemon, remaining)).toEqual([
      { cause: 'owner_unreachable', state: 'approvals-administrator-missing' },
    ]);
    expect(await selectOwner(inactiveDaemon, remaining, secondCodes[0])).toEqual({
      kind: 'rejected',
      reason: 'approvals-administrator-missing',
    });
    expect(codesSpent(inactiveHolder)).toBe(0);
    expect(ownerRows(inactiveHolder)).toEqual([]);
    await inactiveDaemon.stop();

    const oneInactiveOfTwo = await installationBeforeOwners(
      [
        { id: 'hum_first', displayName: 'Same name' },
        { id: 'hum_second', displayName: 'Same name', state: 'inactive' },
      ],
      withApprovals({ grantHolder: 'hum_first', otherGrantHolders: ['hum_second'], routes: {} }),
    );
    seedRecoveryCodes(oneInactiveOfTwo, 'hum_first', firstCodes);
    const twoDaemon = await startSettledDaemon(oneInactiveOfTwo);
    const active = await loginHuman(twoDaemon, 'hum_first');
    expect(await ownerPartOf(twoDaemon, active)).toEqual([
      { cause: 'owner_unresolved', state: 'no-owner-recorded' },
    ]);
    expect(await selectOwner(twoDaemon, active, firstCodes[0])).toMatchObject({
      kind: 'selected',
      ownerId: 'hum_first',
    });
    expect(codesSpent(oneInactiveOfTwo)).toBe(1);
    await twoDaemon.stop();

    const ineligibleHolder = await installationBeforeOwners(
      [
        { id: 'hum_first', displayName: 'Same name', passphrase: false },
        { id: 'hum_second', displayName: 'Same name' },
      ],
      withApprovals({ grantHolder: 'hum_first', routes: {} }),
    );
    seedRecoveryCodes(ineligibleHolder, 'hum_second', secondCodes);
    const ineligibleDaemon = await startSettledDaemon(ineligibleHolder);
    const other = await loginHuman(ineligibleDaemon, 'hum_second');
    expect(await ownerPartOf(ineligibleDaemon, other)).toEqual([
      { cause: 'owner_unreachable', state: 'approvals-administrator-not-eligible' },
    ]);
    expect(await selectOwner(ineligibleDaemon, other, secondCodes[0])).toEqual({
      kind: 'rejected',
      reason: 'approvals-administrator-not-eligible',
    });
    expect(codesSpent(ineligibleHolder)).toBe(0);
    expect(ownerRows(ineligibleHolder)).toEqual([]);
    await ineligibleDaemon.stop();
  }, 240_000);
});
