import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { PRODUCTION_PERSISTENCE_DEFINITIONS } from '../../src/composition/daemon.js';
import { activateBuild } from '../fixtures/redesign/m2-lineage.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const temporaryState = () => {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-agent-cards-'));
  temporaryDirectories.push(stateDirectory);
  return { stateDirectory, productDatabasePath: path.join(stateDirectory, 'product.sqlite') };
};

const agentCardUnit = PRODUCTION_PERSISTENCE_DEFINITIONS.findIndex(
  (definition) => definition.factId === 'authority.agent-card-approvals',
);

const humanId = `hum_${'1'.repeat(32)}`;
const principalId = `nhp_${'2'.repeat(32)}`;
const scopedCredential = `ncr_${'a'.repeat(32)}`;
const unscopedCredential = `ncr_${'b'.repeat(32)}`;
const revokedScopedCredential = `ncr_${'c'.repeat(32)}`;
const malformedScopesCredential = `ncr_${'d'.repeat(32)}`;
const issuedAt = '2026-11-30T09:00:00.000Z';

const credentialsBeforeUpgrade = [
  {
    id: scopedCredential,
    scopes: JSON.stringify(['actions:propose', 'actions:approve-on-card']),
    revokedAt: null,
  },
  { id: unscopedCredential, scopes: JSON.stringify(['actions:propose']), revokedAt: null },
  {
    id: revokedScopedCredential,
    scopes: JSON.stringify(['actions:approve-on-card']),
    revokedAt: '2026-12-01T00:00:00.000Z',
  },
  { id: malformedScopesCredential, scopes: '[actions:approve-on-card', revokedAt: null },
];

const writeCredentials = (databasePath: string): void => {
  const database = new Database(databasePath, { fileMustExist: true });
  try {
    database.transaction(() => {
      database
        .prepare(
          "INSERT OR IGNORE INTO stendar_identity_workspaces (id, state) VALUES ('default', 'open')",
        )
        .run();
      database
        .prepare(
          "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES (?, 'Owner', 'active', 1, ?)",
        )
        .run(humanId, issuedAt);
      database
        .prepare(
          "INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, 'agent', 'Trading agent', ?, 'setup', ?, 1, 'default')",
        )
        .run(principalId, humanId, issuedAt);
      for (const credential of credentialsBeforeUpgrade) {
        database
          .prepare(
            "INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version, revoked_at) VALUES (?, ?, ?, ?, '2027-11-30T09:00:00.000Z', ?, 1, ?)",
          )
          .run(
            credential.id,
            principalId,
            Buffer.alloc(32, 7),
            credential.scopes,
            issuedAt,
            credential.revokedAt,
          );
      }
    })();
  } finally {
    database.close();
  }
};

const readRows = (databasePath: string, sql: string): readonly unknown[] => {
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
};

describe('agent card approvals migration', () => {
  it('keeps card approvals on, with no cap and no end, for each unrevoked credential that held the card scope before the upgrade, and leaves every other credential off', async () => {
    const state = temporaryState();
    await activateBuild({
      ...state,
      definitions: PRODUCTION_PERSISTENCE_DEFINITIONS.slice(0, agentCardUnit),
    });
    writeCredentials(state.productDatabasePath);

    await activateBuild({
      ...state,
      instanceId: 'after-agent-card-approvals',
      definitions: PRODUCTION_PERSISTENCE_DEFINITIONS,
    });

    expect(
      readRows(
        state.productDatabasePath,
        'SELECT credential_id, state, cap_kind, amount, ends_at, version, set_by_human_id, recorded_at FROM stendar_authority_agent_card_approvals ORDER BY credential_id',
      ),
    ).toStrictEqual([
      {
        credential_id: scopedCredential,
        state: 'on',
        cap_kind: 'none',
        amount: null,
        ends_at: null,
        version: 1,
        set_by_human_id: humanId,
        recorded_at: issuedAt,
      },
    ]);
    expect(readRows(state.productDatabasePath, 'PRAGMA foreign_key_check')).toStrictEqual([]);
  });
});
