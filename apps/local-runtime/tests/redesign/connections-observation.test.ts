import { generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Deferred, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import type { ObservationBatch } from '@stendar/control/books';
import { parseDecimal } from '@stendar/control/contracts';
import {
  BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
  BOOKS_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/books/assembly';
import { makeConnectionObservationPublication } from '@stendar/control/coordination/connection-observation';
import {
  type ProtectedSecretHandleCustody,
  ResourceUnavailable,
  Secret,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  blockConnection,
  createConnection,
  generateConnectionId,
  generateCredentialHandle,
  initializeObservationStatus,
  makeObservationRuns,
  requestObservationRefresh,
  type ObservationRunOutcome,
  type ObservationRuns,
  type RefreshInput,
  type RefreshResult,
} from '@stendar/connections/assembly';
import type {
  ConnectionId,
  ConnectionObservationReader,
  ConnectionRecord,
  ConnectionsPrincipal,
  ConnectionsTrustedNow,
  ObservationRead,
} from '@stendar/connections';
import { encryptedFileProtectedSecretCustody } from '../../src/adapters/configured-protected-secret-custody.js';
import {
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';

type Row = Readonly<Record<string, unknown>>;
type ReaderInput = Parameters<ConnectionObservationReader['read']>[0];
type ReaderScript = (input: ReaderInput) => ReturnType<ConnectionObservationReader['read']>;
type Permissions = Extract<ObservationRead, { kind: 'snapshot' }>['permissions'];

interface ReaderCall {
  readonly connectionId: string;
  readonly observedAt: string;
}

interface Observed {
  readonly harness: FinancialHarness;
  readonly runs: ObservationRuns;
  readonly connectionId: ConnectionId;
  readonly publicKey: KeyObject;
  readonly custody: ProtectedSecretHandleCustody;
  readonly readerCalls: ReaderCall[];
  readonly signatures: Uint8Array[];
  readonly custodyFaults: { signUnavailable: boolean };
  readonly setReader: (script: ReaderScript) => void;
  readonly setClock: (now: ConnectionsTrustedNow) => void;
  readonly advance: (milliseconds: number) => TrustedReading;
}

const directories: string[] = [];
const passphrase = 'connections-observation-passphrase';
const workspace = 'workspace-observed';
const connectorId = 'coinbase-advanced-trade';
const purpose = 'provider-credential';
const portfolioUuid = '4f9d2c1e-8b7a-4c3d-9e2f-1a0b3c4d5e6f';
const otherPortfolioUuid = '7a1e3b5c-2d4f-4e6a-8b9c-0d1e2f3a4b5c';
const booksAccountId = `coinbase:fixture:${portfolioUuid}`;
const posture = 'verification_fixture';
const signedProbe = new TextEncoder().encode('observation signer probe');
const refreshContractDigest = 'e'.repeat(64);
const storedPermissions: Permissions = { canView: true, canTrade: true, canTransfer: false };
const publishedEvent = 'books.connection-observation.published';
const healthChangedEvent = 'connections.observation.health-changed';
const blockedEvent = 'connections.connection.blocked';
const permissionsRefreshedEvent = 'connections.connection.permissions-refreshed';
const attribution = { actorId: null, subjectCredentialIds: [] };

const human: ConnectionsPrincipal = {
  kind: 'human',
  humanId: 'human-1',
  sessionId: 'session-1',
  workspaceId: workspace,
};

type TrustedReading = Extract<ConnectionsTrustedNow, { readonly kind: 'trusted' }>;

const trustedAt = (milliseconds: number): TrustedReading => ({
  kind: 'trusted',
  nowMilliseconds: milliseconds,
  recordedAt: new Date(milliseconds).toISOString(),
});

const startRecordedAt = new Date(financialStart).toISOString();

afterEach(() => {
  removeFinancialDatabases();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const balanceBatch = (
  connectionId: string,
  observedAt: string,
  balances: readonly (readonly [string, string, string])[],
): ObservationBatch => ({
  accounts: [],
  instruments: [],
  cash: [],
  holdings: [],
  balances: balances.map(([asset, available, held]) => ({
    accountId: booksAccountId,
    asset,
    available: parseDecimal(available),
    held: parseDecimal(held),
    executionPosture: posture,
    provenance: { bindingId: connectionId, sourceSequence: null, observedAt },
  })),
  completeBalanceSnapshots: [
    {
      accountId: booksAccountId,
      executionPosture: posture,
      provenance: { bindingId: connectionId, sourceSequence: null, observedAt },
    },
  ],
});

const firstBalances = [
  ['BTC', '0.5', '0.25'],
  ['USDC', '100', '0'],
] as const;

const snapshotOf =
  (
    options: {
      readonly balances?: readonly (readonly [string, string, string])[];
      readonly permissions?: Permissions;
      readonly providerAccountRef?: string;
    } = {},
  ): ReaderScript =>
  (input) =>
    Effect.map(
      input.sign(signedProbe),
      (): ObservationRead => ({
        kind: 'snapshot',
        providerAccountRef: options.providerAccountRef ?? portfolioUuid,
        permissions: options.permissions ?? storedPermissions,
        batch: balanceBatch(
          input.connection.connectionId,
          input.observedAt,
          options.balances ?? firstBalances,
        ),
      }),
    );

const readerFailure =
  (reason: Extract<ObservationRead, { kind: 'failed' }>['reason']): ReaderScript =>
  () =>
    Effect.succeed({ kind: 'failed', reason });

const withObserved = (
  run: (observed: Observed) => Promise<void>,
  options: {
    readonly warnings?: ConnectionRecord['warnings'];
    readonly canTransfer?: boolean | null;
  } = {},
) =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of [
        ...BOOKS_PERSISTENCE_DEFINITIONS,
        ...BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
        ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
      ]) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-observation-'));
    directories.push(directory);
    const configured = encryptedFileProtectedSecretCustody({
      filePath: join(directory, 'secrets.enc.json'),
      passphrase: Secret.fromText(passphrase),
      installationScope: 'installation-connections-observation',
    });
    if (configured.kind !== 'encrypted-file') throw new Error('expected encrypted-file custody');
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const handle = generateCredentialHandle();
    const imported = await Effect.runPromise(
      configured.custody.importSigningKey({
        purpose,
        handle,
        privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      }),
    );
    const connectionId = generateConnectionId();
    await harness.write((context) => {
      createConnection(context, {
        access: harness.access,
        connection: {
          connectionId,
          workspaceId: workspace,
          connectorId,
          connectorRevision: 1,
          rail: 'verification_fixture',
          label: null,
          accountBinding: {
            providerAccountRef: portfolioUuid,
            accountKind: 'DEFAULT',
            booksAccountId,
          },
          settlementAsset: 'USDC',
          credential: {
            handle,
            keyName: 'organizations/org-7/apiKeys/key-7',
            fingerprint: imported.publicKeyFingerprint,
            algorithm: 'ecdsa-p256',
          },
          permissions: {
            ...storedPermissions,
            canTransfer:
              options.canTransfer === undefined
                ? storedPermissions.canTransfer
                : options.canTransfer,
            observedAt: startRecordedAt,
          },
          warnings: options.warnings ?? ['shared_key_risk'],
          transferOverride: false,
        },
        recordedAt: startRecordedAt,
      });
      initializeObservationStatus(context, {
        access: harness.access,
        connectionId,
        nowMilliseconds: financialStart,
        recordedAt: startRecordedAt,
      });
    });
    const custodyFaults = { signUnavailable: false };
    const custody: ProtectedSecretHandleCustody = {
      ...configured.custody,
      signWithHandle: (input) =>
        custodyFaults.signUnavailable
          ? Effect.fail(
              new ResourceUnavailable({
                resource: 'protected-secret-custody',
                cause: new Error('injected custody outage'),
              }),
            )
          : configured.custody.signWithHandle(input),
    };
    let now: ConnectionsTrustedNow = trustedAt(financialStart);
    let script = snapshotOf();
    const readerCalls: ReaderCall[] = [];
    const signatures: Uint8Array[] = [];
    const reader: ConnectionObservationReader = {
      connectorId,
      read: (input) => {
        readerCalls.push({
          connectionId: input.connection.connectionId,
          observedAt: input.observedAt,
        });
        return script({
          ...input,
          sign: (payload) =>
            Effect.tap(input.sign(payload), (signature) =>
              Effect.sync(() => signatures.push(signature)),
            ),
        });
      },
    };
    const persistence = makeAuditPersistence({
      resource: harness.resource,
      access: harness.access,
    });
    const runs = makeObservationRuns({
      resource: harness.resource,
      access: harness.access,
      trustedTime: () => Effect.sync(() => now),
      appendAudit: (context: TransactionContext, record) => {
        appendAuditRecord(context, { persistence, record });
      },
      custody,
      readers: [reader],
      publish: makeConnectionObservationPublication({
        resource: harness.resource,
        access: harness.access,
        clock: harness.clock,
      }),
    });
    await run({
      harness,
      runs,
      connectionId,
      publicKey,
      custody: configured.custody,
      readerCalls,
      signatures,
      custodyFaults,
      setReader: (next) => {
        script = next;
      },
      setClock: (next) => {
        now = next;
      },
      advance: (milliseconds) => {
        harness.readings.wallClockMilliseconds += milliseconds;
        harness.readings.monotonicMilliseconds += milliseconds;
        now = trustedAt(harness.readings.wallClockMilliseconds);
        return now;
      },
    });
  });

const runOnce = (observed: Observed, connectionId: string = observed.connectionId) =>
  Effect.runPromise(observed.runs.runOnce({ connectionId }));

const runOnceExit = (observed: Observed) =>
  Effect.runPromiseExit(observed.runs.runOnce({ connectionId: observed.connectionId }));

const failureOf = <A>(exit: Exit.Exit<A, unknown>): unknown => {
  if (Exit.isSuccess(exit)) throw new Error('expected the run to fail');
  return Cause.squash(exit.cause);
};

const statusOf = async (observed: Observed): Promise<Row | undefined> =>
  (
    await observed.harness.query(
      'SELECT health, last_attempt_at, last_success_at, last_failure_at, last_failure_reason, consecutive_failures, next_run_at_milliseconds, refresh_requested_at_milliseconds, updated_at FROM stendar_connections_observation_status WHERE connection_id = ?',
      [observed.connectionId],
    )
  )[0];

const connectionOf = async (observed: Observed): Promise<Row | undefined> =>
  (
    await observed.harness.query(
      'SELECT state, blocked_reason, can_view, can_trade, can_transfer, permissions_observed_at, warnings_json, updated_at, version FROM stendar_connections_records WHERE connection_id = ?',
      [observed.connectionId],
    )
  )[0];

const auditRows = async (observed: Observed) =>
  (
    await observed.harness.query(
      'SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records ORDER BY ordinal',
    )
  ).map(
    (row): Row => ({ ...row, evidence_json: JSON.parse(String(row.evidence_json)) as unknown }),
  );

const balanceRows = (observed: Observed) =>
  observed.harness.query(
    'SELECT asset, available, held, provenance_binding_id, observed_at FROM stendar_books_balance_observations ORDER BY asset, observed_at',
  );

const healthChange = (
  observed: Observed,
  recordedAt: string,
  change: { readonly from: string; readonly to: string; readonly reason: string | null },
) => ({
  scope: workspace,
  event_type: healthChangedEvent,
  actor_id: null,
  recorded_at: recordedAt,
  evidence_json: {
    connectionId: observed.connectionId,
    ...change,
    stendarAttribution: attribution,
  },
});

describe('connection observation run on a trusted clock', () => {
  it('publishes every balance of a first snapshot once, marks the connection healthy, and appends exactly the publication and health-change audit records', async () => {
    await withObserved(async (observed) => {
      const outcome = await runOnce(observed);

      expect(outcome).toEqual({ kind: 'published' } satisfies ObservationRunOutcome);
      expect(observed.readerCalls).toEqual([
        { connectionId: observed.connectionId, observedAt: startRecordedAt },
      ]);
      expect(await balanceRows(observed)).toEqual(
        firstBalances.map(([asset, available, held]) => ({
          asset,
          available,
          held,
          provenance_binding_id: observed.connectionId,
          observed_at: startRecordedAt,
        })),
      );
      expect(await statusOf(observed)).toEqual({
        health: 'healthy',
        last_attempt_at: startRecordedAt,
        last_success_at: startRecordedAt,
        last_failure_at: null,
        last_failure_reason: null,
        consecutive_failures: 0,
        next_run_at_milliseconds: null,
        refresh_requested_at_milliseconds: null,
        updated_at: startRecordedAt,
      });
      const audits = await auditRows(observed);
      expect(audits.map((audit) => audit.event_type)).toEqual([publishedEvent, healthChangedEvent]);
      expect(audits[1]).toEqual(
        healthChange(observed, startRecordedAt, {
          from: 'unobserved',
          to: 'healthy',
          reason: null,
        }),
      );
    });
  });

  it('records nothing in books and appends no audit record for a repeat run with unchanged balances, while moving the last success to the new run', async () => {
    await withObserved(async (observed) => {
      await runOnce(observed);
      const balancesBefore = await balanceRows(observed);
      const auditsBefore = await auditRows(observed);
      const later = observed.advance(60_000);

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({ kind: 'unchanged' } satisfies ObservationRunOutcome);
      expect(await balanceRows(observed)).toEqual(balancesBefore);
      expect(await auditRows(observed)).toEqual(auditsBefore);
      expect(await statusOf(observed)).toMatchObject({
        health: 'healthy',
        last_attempt_at: later.recordedAt,
        last_success_at: later.recordedAt,
        consecutive_failures: 0,
      });
      expect((await connectionOf(observed))?.version).toBe(1);
    });
  });
});

describe('connection observation run after a provider failure', () => {
  it.each(['provider_unreachable', 'snapshot_too_large'] as const)(
    'publishes nothing for a %s read, marks the connection failing with one health-change audit record, counts one failure, clears the refresh request, and sets no next run',
    async (reason) => {
      await withObserved(async (observed) => {
        observed.setReader(readerFailure(reason));

        const outcome = await runOnce(observed);

        expect(outcome).toEqual({ kind: 'failed', reason } satisfies ObservationRunOutcome);
        expect(await balanceRows(observed)).toEqual([]);
        expect(await statusOf(observed)).toEqual({
          health: 'failing',
          last_attempt_at: startRecordedAt,
          last_success_at: null,
          last_failure_at: startRecordedAt,
          last_failure_reason: reason,
          consecutive_failures: 1,
          next_run_at_milliseconds: null,
          refresh_requested_at_milliseconds: null,
          updated_at: startRecordedAt,
        });
        expect(await auditRows(observed)).toEqual([
          healthChange(observed, startRecordedAt, { from: 'unobserved', to: 'failing', reason }),
        ]);
      });
    },
  );

  it('records provider_unreachable as a failure, publishing nothing, when custody is unavailable while the reader signs', async () => {
    await withObserved(async (observed) => {
      observed.custodyFaults.signUnavailable = true;

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({
        kind: 'failed',
        reason: 'provider_unreachable',
      } satisfies ObservationRunOutcome);
      expect(observed.readerCalls).toHaveLength(1);
      expect(await balanceRows(observed)).toEqual([]);
      expect(await statusOf(observed)).toMatchObject({
        health: 'failing',
        last_failure_reason: 'provider_unreachable',
        consecutive_failures: 1,
      });
      expect((await connectionOf(observed))?.state).toBe('active');
    });
  });

  it('counts a second consecutive failure without appending another audit record', async () => {
    await withObserved(async (observed) => {
      observed.setReader(readerFailure('provider_unreachable'));
      await runOnce(observed);
      const second = observed.advance(60_000);

      await runOnce(observed);

      expect(await statusOf(observed)).toMatchObject({
        health: 'failing',
        last_failure_at: second.recordedAt,
        consecutive_failures: 2,
      });
      expect(await auditRows(observed)).toHaveLength(1);
    });
  });

  it('returns a failing connection to healthy on the next success with one health-change record, keeping the last failure', async () => {
    await withObserved(async (observed) => {
      observed.setReader(readerFailure('provider_unreachable'));
      await runOnce(observed);
      observed.setReader(snapshotOf());
      const recovered = observed.advance(60_000);

      await runOnce(observed);

      expect(await statusOf(observed)).toMatchObject({
        health: 'healthy',
        last_success_at: recovered.recordedAt,
        last_failure_at: startRecordedAt,
        last_failure_reason: 'provider_unreachable',
        consecutive_failures: 0,
      });
      const audits = await auditRows(observed);
      expect(audits.map((audit) => audit.event_type)).toEqual([
        healthChangedEvent,
        publishedEvent,
        healthChangedEvent,
      ]);
      expect(audits[2]).toEqual(
        healthChange(observed, recovered.recordedAt, {
          from: 'failing',
          to: 'healthy',
          reason: null,
        }),
      );
    });
  });
});

describe('connection observation signer', () => {
  it("signs through custody with the connection's stored key in IEEE P1363 encoding", async () => {
    await withObserved(async (observed) => {
      await runOnce(observed);

      expect(observed.signatures).toHaveLength(1);
      const [signature] = observed.signatures;
      expect(signature).toHaveLength(64);
      expect(
        verify(
          'sha256',
          signedProbe,
          { key: observed.publicKey, dsaEncoding: 'ieee-p1363' },
          signature ?? new Uint8Array(),
        ),
      ).toBe(true);
    });
  });
});

const blockedAudit = (observed: Observed, recordedAt: string, reason: string) => ({
  scope: workspace,
  event_type: blockedEvent,
  actor_id: null,
  recorded_at: recordedAt,
  evidence_json: { connectionId: observed.connectionId, reason, stendarAttribution: attribution },
});

describe('connection observation run that blocks the connection', () => {
  it('blocks the connection on credential_rejected with a blocked audit record, and a following run returns skipped without calling the reader', async () => {
    await withObserved(async (observed) => {
      observed.setReader(readerFailure('credential_rejected'));

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({
        kind: 'blocked',
        reason: 'credential_rejected',
      } satisfies ObservationRunOutcome);
      expect(await connectionOf(observed)).toMatchObject({
        state: 'blocked',
        blocked_reason: 'credential_rejected',
        updated_at: startRecordedAt,
        version: 2,
      });
      expect(
        (await auditRows(observed)).filter((row) => row.event_type === blockedEvent),
      ).toMatchObject([
        {
          recorded_at: startRecordedAt,
          evidence_json: { reason: 'credential_rejected' },
        },
      ]);
      expect(await statusOf(observed)).toEqual({
        health: 'failing',
        last_attempt_at: startRecordedAt,
        last_success_at: null,
        last_failure_at: startRecordedAt,
        last_failure_reason: 'credential_rejected',
        consecutive_failures: 1,
        next_run_at_milliseconds: null,
        refresh_requested_at_milliseconds: null,
        updated_at: startRecordedAt,
      });
      observed.advance(60_000);

      expect(await runOnce(observed)).toEqual({ kind: 'skipped' } satisfies ObservationRunOutcome);
      expect(observed.readerCalls).toHaveLength(1);
    });
  });

  it('writes one status change for a blocking read of a healthy connection: one failure counted and the block and health-change records appended once each', async () => {
    await withObserved(async (observed) => {
      await runOnce(observed);
      const auditsBefore = await auditRows(observed);
      observed.setReader(readerFailure('credential_rejected'));
      const blockedAt = observed.advance(60_000);

      await runOnce(observed);

      expect(await statusOf(observed)).toMatchObject({
        health: 'failing',
        consecutive_failures: 1,
        last_failure_reason: 'credential_rejected',
      });
      expect((await auditRows(observed)).slice(auditsBefore.length)).toEqual([
        blockedAudit(observed, blockedAt.recordedAt, 'credential_rejected'),
        healthChange(observed, blockedAt.recordedAt, {
          from: 'healthy',
          to: 'failing',
          reason: 'credential_rejected',
        }),
      ]);
    });
  });

  it('appends only the block record when the connection is already failing, because health does not change', async () => {
    await withObserved(async (observed) => {
      observed.setReader(readerFailure('provider_unreachable'));
      await runOnce(observed);
      const auditsBefore = await auditRows(observed);
      observed.setReader(readerFailure('credential_rejected'));
      const blockedAt = observed.advance(60_000);

      await runOnce(observed);

      expect(await statusOf(observed)).toMatchObject({
        health: 'failing',
        consecutive_failures: 2,
        last_failure_reason: 'credential_rejected',
      });
      expect((await auditRows(observed)).slice(auditsBefore.length)).toEqual([
        blockedAudit(observed, blockedAt.recordedAt, 'credential_rejected'),
      ]);
    });
  });

  it('blocks with account_binding_mismatch and publishes nothing when the snapshot names another portfolio', async () => {
    await withObserved(async (observed) => {
      observed.setReader(snapshotOf({ providerAccountRef: otherPortfolioUuid }));

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({
        kind: 'blocked',
        reason: 'account_binding_mismatch',
      } satisfies ObservationRunOutcome);
      expect(await balanceRows(observed)).toEqual([]);
      expect(await connectionOf(observed)).toMatchObject({
        state: 'blocked',
        blocked_reason: 'account_binding_mismatch',
      });
      expect((await auditRows(observed)).map((audit) => audit.event_type)).toEqual([
        blockedEvent,
        healthChangedEvent,
      ]);
    });
  });

  it('blocks with credential_rejected when the stored key is missing from custody', async () => {
    await withObserved(async (observed) => {
      const [stored] = await observed.harness.query(
        'SELECT credential_handle FROM stendar_connections_records WHERE connection_id = ?',
        [observed.connectionId],
      );
      await Effect.runPromise(
        observed.custody.deleteHandle({ purpose, handle: String(stored?.credential_handle) }),
      );

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({
        kind: 'blocked',
        reason: 'credential_rejected',
      } satisfies ObservationRunOutcome);
      expect(await connectionOf(observed)).toMatchObject({
        state: 'blocked',
        blocked_reason: 'credential_rejected',
      });
      expect(await statusOf(observed)).toMatchObject({
        health: 'failing',
        last_failure_reason: 'credential_rejected',
        consecutive_failures: 1,
      });
    });
  });
});

describe('connection observation run with changed permissions', () => {
  it('commits the permissions refresh with its audit record before the publication', async () => {
    await withObserved(async (observed) => {
      const changed: Permissions = { canView: true, canTrade: false, canTransfer: false };
      observed.setReader(snapshotOf({ permissions: changed }));

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({ kind: 'published' } satisfies ObservationRunOutcome);
      const audits = await auditRows(observed);
      expect(audits.map((audit) => audit.event_type)).toEqual([
        permissionsRefreshedEvent,
        publishedEvent,
        healthChangedEvent,
      ]);
      expect(audits[0]).toEqual({
        scope: workspace,
        event_type: permissionsRefreshedEvent,
        actor_id: null,
        recorded_at: startRecordedAt,
        evidence_json: {
          connectionId: observed.connectionId,
          permissions: { ...changed, observedAt: startRecordedAt },
          stendarAttribution: attribution,
        },
      });
      expect(await connectionOf(observed)).toMatchObject({
        state: 'active',
        can_view: 1,
        can_trade: 0,
        can_transfer: 0,
        permissions_observed_at: startRecordedAt,
        version: 2,
      });
    });
  });

  it.each([
    {
      from: false,
      to: true,
      before: ['shared_key_risk'],
      after: ['key_can_transfer', 'shared_key_risk'],
    },
    {
      from: true,
      to: false,
      before: ['key_can_transfer', 'shared_key_risk'],
      after: ['shared_key_risk'],
    },
    {
      from: false,
      to: null,
      before: ['shared_key_risk'],
      after: ['key_transfer_unknown', 'shared_key_risk'],
    },
    {
      from: null,
      to: true,
      before: ['key_transfer_unknown', 'shared_key_risk'],
      after: ['key_can_transfer', 'shared_key_risk'],
    },
    {
      from: true,
      to: null,
      before: ['key_can_transfer', 'shared_key_risk'],
      after: ['key_transfer_unknown', 'shared_key_risk'],
    },
  ] as const)(
    'recomputes the transfer warning and keeps shared_key_risk when transfer permission changes from $from to $to',
    async ({ from, to, before, after }) => {
      await withObserved(
        async (observed) => {
          observed.setReader(
            snapshotOf({ permissions: { ...storedPermissions, canTransfer: to } }),
          );

          await runOnce(observed);

          expect(await connectionOf(observed)).toMatchObject({
            can_transfer: to === null ? null : Number(to),
            warnings_json: JSON.stringify(after),
          });
        },
        { canTransfer: from, warnings: before },
      );
    },
  );
});

const uncertainAt = (recordedAt: string): ConnectionsTrustedNow => ({
  kind: 'clock_uncertain',
  recordedAt,
});

const failThenRequestRefresh = async (observed: Observed, requestedAtMilliseconds: number) => {
  observed.setReader(readerFailure('provider_unreachable'));
  await runOnce(observed);
  observed.setReader(snapshotOf());
  await observed.harness.write((context) =>
    requestObservationRefresh(context, {
      access: observed.harness.access,
      connectionId: observed.connectionId,
      nowMilliseconds: requestedAtMilliseconds,
      recordedAt: new Date(requestedAtMilliseconds).toISOString(),
    }),
  );
};

describe('connection observation run on an uncertain clock', () => {
  it('makes no reader call, records clock_uncertain without changing health or the failure count, keeps the refresh request, and sets the next run one clock retry later', async () => {
    await withObserved(async (observed) => {
      await failThenRequestRefresh(observed, financialStart + 10_000);
      const auditsBefore = await auditRows(observed);
      const uncertainRecordedAt = new Date(financialStart + 30_000).toISOString();
      observed.setClock(uncertainAt(uncertainRecordedAt));

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({
        kind: 'failed',
        reason: 'clock_uncertain',
      } satisfies ObservationRunOutcome);
      expect(observed.readerCalls).toHaveLength(1);
      expect(await statusOf(observed)).toEqual({
        health: 'failing',
        last_attempt_at: uncertainRecordedAt,
        last_success_at: null,
        last_failure_at: uncertainRecordedAt,
        last_failure_reason: 'clock_uncertain',
        consecutive_failures: 1,
        next_run_at_milliseconds: financialStart + 30_000 + 60_000,
        refresh_requested_at_milliseconds: financialStart + 10_000,
        updated_at: uncertainRecordedAt,
      });
      expect(await auditRows(observed)).toEqual(auditsBefore);
    });
  });

  it('publishes nothing and records clock_uncertain one clock retry later when the publisher finds the clock uncertain after the read', async () => {
    await withObserved(async (observed) => {
      await failThenRequestRefresh(observed, financialStart + 10_000);
      const auditsBefore = await auditRows(observed);
      await observed.harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, 'financial-coordination-epoch', 'trusted', financialStart],
      );
      observed.harness.readings.wallClockMilliseconds = financialStart - 600_000;
      observed.harness.readings.monotonicMilliseconds = financialStart + 1_000;
      const now = trustedAt(financialStart + 20_000);
      observed.setClock(now);

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({
        kind: 'failed',
        reason: 'clock_uncertain',
      } satisfies ObservationRunOutcome);
      expect(observed.readerCalls).toHaveLength(2);
      expect(await balanceRows(observed)).toEqual([]);
      expect(await statusOf(observed)).toMatchObject({
        health: 'failing',
        last_attempt_at: now.recordedAt,
        last_failure_reason: 'clock_uncertain',
        consecutive_failures: 1,
        next_run_at_milliseconds: financialStart + 20_000 + 60_000,
        refresh_requested_at_milliseconds: financialStart + 10_000,
      });
      expect(await auditRows(observed)).toEqual(auditsBefore);
    });
  });
});

describe('connection observation concurrency', () => {
  it('calls the reader once for two concurrent runs of one connection, and the second returns already_running', async () => {
    await withObserved(async (observed) => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered: () => void = () => undefined;
      const readerEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const snapshot = snapshotOf();
      observed.setReader((input) =>
        Effect.flatMap(
          Effect.promise(() => {
            entered();
            return gate;
          }),
          () => snapshot(input),
        ),
      );

      const first = runOnce(observed);
      await readerEntered;
      const second = await runOnce(observed);
      release();

      expect(second).toEqual({ kind: 'already_running' } satisfies ObservationRunOutcome);
      expect(await first).toEqual({ kind: 'published' } satisfies ObservationRunOutcome);
      expect(observed.readerCalls).toHaveLength(1);
    });
  });
});

const coinbaseWorstCaseReadMilliseconds = 6 * 10_000;
const anHourMilliseconds = 3_600_000;

describe('connection observation run with a reader that never returns', () => {
  it('keeps waiting through a sixty-second Coinbase worst-case read, then interrupts only the reader, records provider_unreachable, and releases the run guard for the next run', async () => {
    await withObserved(async (observed) => {
      const interrupted: string[] = [];
      const progress = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const entered = yield* Deferred.make<void>();
            observed.setReader(() =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Effect.sync(() => interrupted.push('reader'))),
              ),
            );
            const run = yield* Effect.forkChild(
              observed.runs.runOnce({ connectionId: observed.connectionId }),
            );
            yield* Deferred.await(entered);
            yield* TestClock.adjust(coinbaseWorstCaseReadMilliseconds);
            for (let round = 0; round < 5; round += 1) yield* Effect.yieldNow;
            const interruptedAtWorstCase = [...interrupted];
            yield* TestClock.adjust(anHourMilliseconds);
            const outcome = yield* Fiber.join(run);
            return { interruptedAtWorstCase, outcome };
          }),
          TestClock.layer(),
        ),
      );

      expect(progress.interruptedAtWorstCase).toEqual([]);
      expect(progress.outcome).toEqual({
        kind: 'failed',
        reason: 'provider_unreachable',
      } satisfies ObservationRunOutcome);
      expect(interrupted).toEqual(['reader']);
      expect(await balanceRows(observed)).toEqual([]);
      expect(await statusOf(observed)).toMatchObject({
        health: 'failing',
        last_failure_reason: 'provider_unreachable',
        consecutive_failures: 1,
      });
      expect((await connectionOf(observed))?.state).toBe('active');

      observed.setReader(snapshotOf());
      expect(await runOnce(observed)).toEqual({
        kind: 'published',
      } satisfies ObservationRunOutcome);
    });
  });
});

const duringRead =
  (change: () => Promise<void>, then: ReaderScript): ReaderScript =>
  (input) =>
    Effect.flatMap(Effect.promise(change), () => then(input));

describe('connection observation commit against the current connection', () => {
  it('returns skipped and writes nothing when the connection stops being active during the read', async () => {
    await withObserved(async (observed) => {
      const statusBefore = await statusOf(observed);
      observed.setReader(
        duringRead(
          () =>
            observed.harness.execute(
              "UPDATE stendar_connections_records SET state = 'disconnected', version = version + 1 WHERE connection_id = ?",
              [observed.connectionId],
            ),
          snapshotOf({ permissions: { ...storedPermissions, canTrade: false } }),
        ),
      );

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({ kind: 'skipped' } satisfies ObservationRunOutcome);
      expect(await balanceRows(observed)).toEqual([]);
      expect(await statusOf(observed)).toEqual(statusBefore);
      expect(await auditRows(observed)).toEqual([]);
      expect(await connectionOf(observed)).toMatchObject({ state: 'disconnected', can_trade: 1 });
    });
  });

  it("returns skipped and does not block when the connection's credential handle changes during a read that the provider rejected", async () => {
    await withObserved(async (observed) => {
      const statusBefore = await statusOf(observed);
      observed.setReader(
        duringRead(
          () =>
            observed.harness.execute(
              'UPDATE stendar_connections_records SET credential_handle = ? WHERE connection_id = ?',
              [generateCredentialHandle(), observed.connectionId],
            ),
          readerFailure('credential_rejected'),
        ),
      );

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({ kind: 'skipped' } satisfies ObservationRunOutcome);
      expect(await connectionOf(observed)).toMatchObject({ state: 'active', version: 1 });
      expect(await statusOf(observed)).toEqual(statusBefore);
      expect(await auditRows(observed)).toEqual([]);
    });
  });

  it('records clock_uncertain and does not block when trusted time becomes uncertain during a read that the provider rejected', async () => {
    await withObserved(async (observed) => {
      const uncertainRecordedAt = new Date(financialStart + 5_000).toISOString();
      observed.setReader(
        duringRead(async () => {
          observed.setClock(uncertainAt(uncertainRecordedAt));
        }, readerFailure('credential_rejected')),
      );

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({
        kind: 'failed',
        reason: 'clock_uncertain',
      } satisfies ObservationRunOutcome);
      expect(await connectionOf(observed)).toMatchObject({ state: 'active', version: 1 });
      expect(await statusOf(observed)).toMatchObject({
        health: 'unobserved',
        consecutive_failures: 0,
        last_failure_reason: 'clock_uncertain',
        next_run_at_milliseconds: financialStart + 5_000 + 60_000,
        refresh_requested_at_milliseconds: financialStart,
      });
      expect(await auditRows(observed)).toEqual([]);
    });
  });
});

const injectFault = (observed: Observed, name: string, statement: string, when = '') =>
  observed.harness.execute(
    `CREATE TRIGGER ${name} BEFORE ${statement} ${when} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
  );

const removeFault = (observed: Observed, name: string) =>
  observed.harness.execute(`DROP TRIGGER ${name}`);

describe('connection observation run under storage faults', () => {
  it('leaves the connection active, the status unchanged, and no audit record when the block audit append fails', async () => {
    await withObserved(async (observed) => {
      const statusBefore = await statusOf(observed);
      observed.setReader(readerFailure('credential_rejected'));
      await injectFault(
        observed,
        'fault_block_audit',
        'INSERT ON stendar_audit_records',
        `WHEN NEW.event_type = '${blockedEvent}'`,
      );

      const failure = failureOf(await runOnceExit(observed));

      expect(failure).toMatchObject({ _tag: 'StorageTransactionError' });
      expect(await connectionOf(observed)).toMatchObject({ state: 'active', version: 1 });
      expect(await statusOf(observed)).toEqual(statusBefore);
      expect(await auditRows(observed)).toEqual([]);
    });
  });

  it('releases the run guard after a run fails, so the next run of the connection reads again', async () => {
    await withObserved(async (observed) => {
      observed.setReader(readerFailure('credential_rejected'));
      await injectFault(
        observed,
        'fault_block_audit',
        'INSERT ON stendar_audit_records',
        `WHEN NEW.event_type = '${blockedEvent}'`,
      );
      failureOf(await runOnceExit(observed));
      await removeFault(observed, 'fault_block_audit');
      observed.setReader(snapshotOf());

      expect(await runOnce(observed)).toEqual({
        kind: 'published',
      } satisfies ObservationRunOutcome);
      expect(observed.readerCalls).toHaveLength(2);
    });
  });

  it('appends no health-change record when the status write fails after publication, and the next run converges to healthy', async () => {
    await withObserved(async (observed) => {
      const statusBefore = await statusOf(observed);
      await injectFault(
        observed,
        'fault_status_write',
        'UPDATE ON stendar_connections_observation_status',
      );

      const failure = failureOf(await runOnceExit(observed));

      expect(failure).toMatchObject({ _tag: 'StorageTransactionError' });
      expect(await statusOf(observed)).toEqual(statusBefore);
      expect((await auditRows(observed)).map((audit) => audit.event_type)).toEqual([
        publishedEvent,
      ]);

      await removeFault(observed, 'fault_status_write');
      observed.advance(60_000);
      expect(await runOnce(observed)).toEqual({
        kind: 'unchanged',
      } satisfies ObservationRunOutcome);
      expect((await statusOf(observed))?.health).toBe('healthy');
      expect((await auditRows(observed)).map((audit) => audit.event_type)).toEqual([
        publishedEvent,
        healthChangedEvent,
      ]);
    });
  });

  it('publishes nothing and keeps the stored permissions and status when the permissions refresh fails', async () => {
    await withObserved(async (observed) => {
      const statusBefore = await statusOf(observed);
      observed.setReader(snapshotOf({ permissions: { ...storedPermissions, canTrade: false } }));
      await injectFault(observed, 'fault_permissions', 'UPDATE ON stendar_connections_records');

      const failure = failureOf(await runOnceExit(observed));

      expect(failure).toMatchObject({ _tag: 'StorageTransactionError' });
      expect(await connectionOf(observed)).toMatchObject({ can_trade: 1, version: 1 });
      expect(await balanceRows(observed)).toEqual([]);
      expect(await statusOf(observed)).toEqual(statusBefore);
      expect(await auditRows(observed)).toEqual([]);
    });
  });
});

describe('connection observation run with input it cannot use', () => {
  it("fails with the publisher's BooksPublicationInputError for a batch bound to another connection and leaves the status unchanged", async () => {
    await withObserved(async (observed) => {
      const statusBefore = await statusOf(observed);
      observed.setReader((input) =>
        Effect.succeed({
          kind: 'snapshot',
          providerAccountRef: portfolioUuid,
          permissions: storedPermissions,
          batch: balanceBatch(generateConnectionId(), input.observedAt, firstBalances),
        }),
      );

      const failure = failureOf(await runOnceExit(observed));

      expect(failure).toMatchObject({
        _tag: 'BooksPublicationInputError',
        reason: 'invalid_batch',
      });
      expect(await balanceRows(observed)).toEqual([]);
      expect(await statusOf(observed)).toEqual(statusBefore);
      expect(await auditRows(observed)).toEqual([]);
    });
  });

  it.each(['con_ffffffffffffffffffffffffffffffff', 'not-a-connection'])(
    'returns skipped without a reader call for the connection ID %s that names no connection',
    async (connectionId) => {
      await withObserved(async (observed) => {
        expect(await runOnce(observed, connectionId)).toEqual({
          kind: 'skipped',
        } satisfies ObservationRunOutcome);
        expect(observed.readerCalls).toEqual([]);
      });
    },
  );
});

const agent: ConnectionsPrincipal = {
  kind: 'agent',
  principalId: 'agent-1',
  workspaceId: workspace,
};

let refreshSequence = 0;
const refreshInput = (observed: Observed, overrides: Partial<RefreshInput> = {}): RefreshInput => {
  refreshSequence += 1;
  return {
    principal: human,
    connectionId: observed.connectionId,
    idempotencyKey: `refresh-${String(refreshSequence)}`,
    callerRequestId: 'caller-refresh',
    operationContractDigest: refreshContractDigest,
    ...overrides,
  };
};

const requestRefresh = (observed: Observed, input: RefreshInput) =>
  Effect.runPromise(observed.runs.requestRefresh(input));

const bindingRows = (observed: Observed) =>
  observed.harness.query(
    'SELECT principal_kind, principal_id, workspace_id, operation_id, idempotency_key, target_kind, target_id, caller_request_id FROM stendar_connections_idempotency_bindings',
  );

describe('human observation refresh request', () => {
  it('records the refresh request time with no audit record and binds the idempotency key to the connection', async () => {
    await withObserved(async (observed) => {
      await runOnce(observed);
      const auditsBefore = await auditRows(observed);
      const now = observed.advance(30_000);
      const input = refreshInput(observed);

      const result = await requestRefresh(observed, input);

      expect(result).toEqual({
        kind: 'requested',
        connectionId: observed.connectionId,
        version: 1,
      } satisfies RefreshResult);
      expect((await statusOf(observed))?.refresh_requested_at_milliseconds).toBe(
        now.nowMilliseconds,
      );
      expect(await auditRows(observed)).toEqual(auditsBefore);
      expect(await bindingRows(observed)).toEqual([
        {
          principal_kind: 'human',
          principal_id: 'human-1',
          workspace_id: workspace,
          operation_id: 'connections.observe',
          idempotency_key: input.idempotencyKey,
          target_kind: 'connection',
          target_id: observed.connectionId,
          caller_request_id: 'caller-refresh',
        },
      ]);
    });
  });

  it('replays a repeated idempotency key with the connection and its version', async () => {
    await withObserved(async (observed) => {
      const input = refreshInput(observed);
      await requestRefresh(observed, input);

      expect(await requestRefresh(observed, input)).toEqual({
        kind: 'replayed',
        connectionId: observed.connectionId,
        version: 1,
      } satisfies RefreshResult);
      expect(await bindingRows(observed)).toHaveLength(1);
    });
  });

  it('rejects an idempotency key reused for another connection as idempotency_conflict', async () => {
    await withObserved(async (observed) => {
      const input = refreshInput(observed);
      await requestRefresh(observed, input);

      expect(
        await requestRefresh(observed, { ...input, connectionId: generateConnectionId() }),
      ).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' } satisfies RefreshResult);
      expect(await bindingRows(observed)).toHaveLength(1);
    });
  });

  it.each([
    { caller: 'an agent', overrides: { principal: agent } },
    {
      caller: 'a human of another workspace',
      overrides: { principal: { ...human, workspaceId: 'workspace-other' } },
    },
    { caller: 'a human naming a malformed connection ID', overrides: { connectionId: 'con_1' } },
  ] as const)(
    'returns unknown for $caller and records neither a refresh nor a binding',
    async ({ overrides }) => {
      await withObserved(async (observed) => {
        await runOnce(observed);
        const statusBefore = await statusOf(observed);

        expect(await requestRefresh(observed, refreshInput(observed, overrides))).toEqual({
          kind: 'rejected',
          reason: 'unknown',
        } satisfies RefreshResult);
        expect(await statusOf(observed)).toEqual(statusBefore);
        expect(await bindingRows(observed)).toEqual([]);
      });
    },
  );

  it('returns not_active for a blocked connection and records no refresh', async () => {
    await withObserved(async (observed) => {
      observed.setReader(readerFailure('credential_rejected'));
      await runOnce(observed);
      const statusBefore = await statusOf(observed);

      expect(await requestRefresh(observed, refreshInput(observed))).toEqual({
        kind: 'rejected',
        reason: 'not_active',
      } satisfies RefreshResult);
      expect(await statusOf(observed)).toEqual(statusBefore);
      expect(await bindingRows(observed)).toEqual([]);
    });
  });

  it('records no refresh request when the idempotency binding insert fails', async () => {
    await withObserved(async (observed) => {
      await runOnce(observed);
      const statusBefore = await statusOf(observed);
      await injectFault(
        observed,
        'fault_refresh_binding',
        'INSERT ON stendar_connections_idempotency_bindings',
      );

      const exit = await Effect.runPromiseExit(
        observed.runs.requestRefresh(refreshInput(observed)),
      );

      expect(failureOf(exit)).toMatchObject({ _tag: 'StorageTransactionError' });
      expect(await statusOf(observed)).toEqual(statusBefore);
    });
  });

  it('keeps a refresh requested on an uncertain clock with a stamp earlier than the last attempt, serves it once time is trusted, and then clears it', async () => {
    await withObserved(async (observed) => {
      await runOnce(observed);
      const lastAttempt = observed.advance(120_000);
      await runOnce(observed);
      const behindRecordedAt = new Date(lastAttempt.nowMilliseconds - 600_000).toISOString();
      observed.setClock(uncertainAt(behindRecordedAt));

      expect((await requestRefresh(observed, refreshInput(observed))).kind).toBe('requested');
      expect(await statusOf(observed)).toMatchObject({
        last_attempt_at: lastAttempt.recordedAt,
        refresh_requested_at_milliseconds: lastAttempt.nowMilliseconds - 600_000,
      });

      expect(await runOnce(observed)).toEqual({
        kind: 'failed',
        reason: 'clock_uncertain',
      } satisfies ObservationRunOutcome);
      expect((await statusOf(observed))?.refresh_requested_at_milliseconds).toBe(
        lastAttempt.nowMilliseconds - 600_000,
      );

      const served = observed.advance(60_000);
      const readerCallsBefore = observed.readerCalls.length;
      expect(await runOnce(observed)).toEqual({
        kind: 'unchanged',
      } satisfies ObservationRunOutcome);
      expect(observed.readerCalls).toHaveLength(readerCallsBefore + 1);
      expect(await statusOf(observed)).toMatchObject({
        last_success_at: served.recordedAt,
        refresh_requested_at_milliseconds: null,
      });
    });
  });
});

describe('connection observation permissions observation time', () => {
  it('stamps refreshed permissions with the time the run observed them, even when the clock moves during the read', async () => {
    await withObserved(async (observed) => {
      const snapshot = snapshotOf({ permissions: { ...storedPermissions, canTrade: false } });
      observed.setReader(
        duringRead(async () => {
          observed.advance(5_000);
        }, snapshot),
      );

      await runOnce(observed);

      expect(await connectionOf(observed)).toMatchObject({
        can_trade: 0,
        permissions_observed_at: startRecordedAt,
      });
      expect(observed.readerCalls).toEqual([
        { connectionId: observed.connectionId, observedAt: startRecordedAt },
      ]);
    });
  });
});

describe('connection observation run in flight when a block commits', () => {
  it('lands no books publication and no publication audit record and settles as skipped when a block commits between the provider read and publication', async () => {
    await withObserved(async (observed) => {
      observed.setReader((input) =>
        Effect.flatMap(snapshotOf()(input), (snapshot) =>
          Effect.promise(async () => {
            await observed.harness.write((context) => {
              blockConnection(context, {
                access: observed.harness.access,
                connectionId: observed.connectionId,
                reason: 'credential_rejected',
                recordedAt: startRecordedAt,
              });
            });
            return snapshot;
          }),
        ),
      );

      const outcome = await runOnce(observed);

      expect(outcome).toEqual({ kind: 'skipped' } satisfies ObservationRunOutcome);
      expect(observed.readerCalls).toHaveLength(1);
      expect(await balanceRows(observed)).toEqual([]);
      expect((await auditRows(observed)).map((audit) => audit.event_type)).not.toContain(
        publishedEvent,
      );
      expect((await connectionOf(observed))?.state).toBe('blocked');
    });
  });
});
