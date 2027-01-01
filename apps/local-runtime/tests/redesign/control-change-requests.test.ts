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
  type AuthorityPersistenceAccess,
} from '@stendar/control/authority/assembly';
import {
  CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
  CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  createControlChangeOwner,
} from '@stendar/control/authority/control-changes/assembly';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { IDENTITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/assembly';
import {
  CREDENTIAL_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION,
} from '@stendar/control/identity/credentials/assembly';
import { AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION } from '@stendar/control/identity/sessions/assembly';
import { monotonicEpoch, type TrustedClockResource } from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';

const directories: string[] = [];
const start = Date.UTC(2026, 8, 23);
const runtime = 'runtime-control-change';
const digest = 'ab'.repeat(32);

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

const issueInput = (idempotencyKey: string, displayName: string) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  operationId: 'authority.control-change.create',
  operationContractDigest: digest,
  proposal: {
    kind: 'issue_credential' as const,
    principalKind: 'agent' as const,
    displayName,
    scopes: ['books.read'],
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
              ...CREDENTIAL_PERSISTENCE_DEFINITIONS,
              CREDENTIAL_REPLACEMENT_PERSISTENCE_DEFINITION,
              AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
              ...AUTHORITY_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
              ...CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
              ...CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS,
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
          }),
        );
        const persistence = makeAuditPersistence({ resource, access });
        const owner = createControlChangeOwner({
          activeGrants: noActiveGrants,
          proposalCompleters: {},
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

const accept = async (owner: Harness['owner'], body: unknown) => {
  const result = await Effect.runPromise(owner.create({ principal: agent, body }));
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
          proposalCompleters: {},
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
      await accept(owner, issueInput('idem-durable', 'Durable'));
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
