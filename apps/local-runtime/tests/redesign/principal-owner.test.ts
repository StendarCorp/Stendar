import Database from 'better-sqlite3';
import path from 'node:path';
import { Clock, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { OWNER_SELECT_METHOD, ownerSelectionPayload } from '@stendar/control/identity';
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

const selectOwner = async (
  daemon: Parameters<typeof invokeOperation>[0],
  human: Human,
  code = unknownCode,
) => {
  const payload = ownerSelectionPayload({
    memberId: human.humanId,
    recoveryCodeDigest: authenticatorRecoveryCommitment(code),
  });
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
      code,
    },
  } as const;
  const answer = await authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from(JSON.stringify(body)),
    `owner-select-envelope-${String(Date.now())}`,
  ).ceremony(body);
  return recordOf(answer.payload);
};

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
  PRODUCTION_PERSISTENCE_DEFINITIONS.length - OWNER_PERSISTENCE_DEFINITIONS.length,
);

const tableCounts = (layout: CompositionLayout) =>
  Object.fromEntries(
    readRows(layout, "SELECT name FROM sqlite_schema WHERE type = 'table'")
      .map((row) => String(row.name))
      .filter(
        (name) =>
          !name.startsWith('sqlite_') &&
          !name.startsWith('stendar_lifecycle_') &&
          !name.startsWith('stendar_identity_owner') &&
          !name.startsWith('stendar_audit_') &&
          name !== 'stendar_identity_authentication_throttle' &&
          name !== 'stendar_connectors_revisions',
      )
      .map((name) => [name, readRows(layout, `SELECT COUNT(*) AS count FROM ${name}`)[0]?.count]),
  );

const installationBeforeOwners = async (humans: readonly SeededHuman[]) => {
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
    })();
  } finally {
    database.close();
  }
  return layout;
};

const startSettledDaemon = async (layout: CompositionLayout) => {
  const startWall = Date.now();
  const startMonotonic = Math.round(performance.now());
  let elapsed = 0;
  const clock = Effect.runSync(Effect.scoped(TestClock.make()));
  const daemon = await startInProcessDaemon({
    layout,
    controlledTime: {
      readings: {
        wallClockNow: () => startWall + elapsed,
        monotonicNow: () => startMonotonic + elapsed,
      },
      clock: clock satisfies Clock.Clock,
    },
  });
  elapsed += clockSettlingMilliseconds;
  await Effect.runPromise(clock.adjust(clockSettlingMilliseconds));
  return daemon;
};

const clockSettlingMilliseconds = 65_000;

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
    expect(
      readRows(
        layout,
        "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'identity.owner.established'",
      ),
    ).toHaveLength(1);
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
    expect(recordOf(byAgent)?.kind).not.toBe('normalized-result');
    expect(await holdVersion(daemon, owner)).toBe(version);

    const byOwner = await changeHold(daemon, owner, ACTION_RESTART_HOLD_CLEAR_OPERATION, version);
    expect(outputOf(byOwner)?.kind).toBe('cleared');
    await daemon.stop();
  }, 180_000);

  it('makes the only active human with a passphrase the owner on upgrade and keeps every other record', async () => {
    const layout = await installationBeforeOwners([{ id: 'hum_only', displayName: 'Only' }]);
    const before = tableCounts(layout);
    const daemon = await startSettledDaemon(layout);
    expect(ownerRows(layout)).toEqual([{ principal_id: 'hum_only', established_by: 'upgrade' }]);
    expect(associationRows(layout)).toEqual([
      matching.objectContaining({
        principal_id: 'hum_only',
        credential_ref: 'hum_only',
        created_by: 'upgrade',
      }),
    ]);
    expect(tableCounts(layout)).toEqual(before);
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
    await daemon.stop();
  }, 180_000);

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
      const before = tableCounts(layout);
      const daemon = await startInProcessDaemon({ layout });
      expect(ownerRows(layout)).toEqual([]);
      expect(associationRows(layout)).toEqual([]);
      expect(tableCounts(layout)).toEqual(before);
      await daemon.stop();
    },
    180_000,
  );

  it('refuses every grant while ownership is unresolved, lets a member select themselves only with one of their unused recovery codes, and keeps that choice across a restart', async () => {
    const layout = await installationBeforeOwners([
      { id: 'hum_first', displayName: 'Same name' },
      { id: 'hum_second', displayName: 'Same name' },
    ]);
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
      reason: 'no-recovery-codes',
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
});
