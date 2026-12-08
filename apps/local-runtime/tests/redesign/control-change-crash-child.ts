import { readSync, writeSync } from 'node:fs';
import { Effect } from 'effect';
import { createControlChangeOwner } from '@stendar/control/authority/control-changes/assembly';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { monotonicEpoch, type TrustedClockResource } from '@stendar/control/resources';
import { openSqliteProductDatabase } from '../../src/adapters/sqlite-product-database.js';
import { noActiveGrants } from '../../../../control/tests/support/control-change-no-active-grants.js';

const databasePath = process.argv[2];
if (databasePath === undefined || databasePath.length === 0) {
  throw new Error('database path required');
}

const wallClockMilliseconds = Date.UTC(2026, 8, 23);
const runtime = 'runtime-control-change';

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

const clock = {
  wallClockNow: () => Effect.succeed(wallClockMilliseconds),
  readCheckpoint: () =>
    Effect.succeed({
      wallClockMilliseconds,
      monotonicMilliseconds: wallClockMilliseconds,
      monotonicEpoch: monotonicEpoch('control-change-epoch'),
      status: 'trusted',
      lastTrustedWallClockMilliseconds: wallClockMilliseconds,
    }),
} satisfies Pick<TrustedClockResource, 'wallClockNow' | 'readCheckpoint'>;

const holdOpenTransaction = (): void => {
  writeSync(1, 'held\n');
  readSync(0, Buffer.alloc(1), 0, 1, null);
};

await Effect.runPromise(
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
        clock,
        runtimeInstanceId: runtime,
        appendAudit: () => {
          holdOpenTransaction();
        },
      });
      yield* owner.create({
        principal: agent,
        body: {
          idempotencyKey: 'idem-uncommitted',
          callerRequestId: 'caller-idem-uncommitted',
          operationId: 'authority.control-change.create',
          operationContractDigest: 'ab'.repeat(32),
          proposal: {
            kind: 'issue_credential',
            principalKind: 'agent',
            displayName: 'Uncommitted',
            scopes: ['books.read'],
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        },
      });
    }),
  ),
);
