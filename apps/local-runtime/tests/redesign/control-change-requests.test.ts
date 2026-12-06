import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import {
  AUTHORITY_PERSISTENCE_DEFINITIONS,
  commitInitialRoutingGrant,
  type AuthorityPersistenceAccess,
} from '@stendar/control/authority/assembly';
import {
  CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { humanId } from '@stendar/control/identity';
import { IDENTITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/assembly';
import { AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION } from '@stendar/control/identity/sessions/assembly';
import {
  monotonicEpoch,
  type PassphraseDerivationResource,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { grantId } from '@stendar/control/authority';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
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

const issueInput = (idempotencyKey: string, displayName = 'Agent', scopes = ['books.read']) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  operationId: 'authority.control-change.create',
  operationContractDigest: digest,
  proposal: {
    kind: 'issue_credential' as const,
    principalKind: 'agent' as const,
    displayName,
    scopes,
    expiresAt: '2027-01-01T00:00:00.000Z',
  },
});

const fixedClock = (epoch: string) =>
  ({
    wallClockNow: () => Effect.succeed(start),
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds: start,
        monotonicMilliseconds: start,
        monotonicEpoch: monotonicEpoch(epoch),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: start,
      }),
  }) satisfies Pick<TrustedClockResource, 'wallClockNow' | 'readCheckpoint'>;

interface Harness {
  readonly databasePath: string;
  readonly owner: ReturnType<typeof createControlChangeOwner>;
}

const withControlChanges = async <A>(run: (harness: Harness) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-control-change-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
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
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...IDENTITY_PERSISTENCE_DEFINITIONS,
              AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
              ...AUTHORITY_PERSISTENCE_DEFINITIONS,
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
        const persistence = makeAuditPersistence({ resource, access });
        const owner = createControlChangeOwner({
          activeGrants: noActiveGrants,
          resource,
          access,
          clock: fixedClock('control-change-epoch'),
          runtimeInstanceId: runtime,
          appendAudit: (context, record) => {
            appendAuditRecord(context, { persistence, record });
          },
        });
        return yield* Effect.promise(() => run({ databasePath, owner }));
      }),
    ),
  );
};

const accept = async (owner: Harness['owner'], principal: unknown, body: unknown) => {
  const result = await Effect.runPromise(owner.create({ principal, body }));
  if (result.kind !== 'accepted') throw new Error(`expected acceptance ${JSON.stringify(result)}`);
  return result.request;
};

const reopen = async (databasePath: string) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        const owner = createControlChangeOwner({
          activeGrants: noActiveGrants,
          resource,
          access: {
            queryRows: (context, sql, parameters) =>
              resource.readTransaction(context).queryRows(sql, parameters),
            execute: (context, sql, parameters) =>
              resource.writeTransaction(context).execute(sql, parameters),
          },
          clock: fixedClock('reopen-epoch'),
          runtimeInstanceId: runtime,
          appendAudit: () => undefined,
        });
        const listed = yield* owner.listOwn(agent);
        if (listed.kind !== 'listed') throw new Error('expected the requester list');
        return listed.requests;
      }),
    ),
  );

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

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('control-change requests', () => {
  it('discards an uncommitted create when the writing process is killed', async () => {
    const databasePath = await withControlChanges(async ({ databasePath: path, owner }) => {
      await accept(owner, agent, issueInput('idem-durable', 'Durable'));
      return path;
    });
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        new URL('./control-change-crash-child.ts', import.meta.url).pathname,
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
    const persisted = await reopen(databasePath);
    expect(persisted).toMatchObject([{ proposal: { displayName: 'Durable' } }]);
    expect(persisted).toHaveLength(1);
  });
});
