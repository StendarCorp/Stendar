import { createHash, randomUUID, sign } from 'node:crypto';
import { cpSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { Effect } from 'effect';
import { vi } from 'vitest';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import { CONNECTION_OBSERVATION_PUBLISHED_EVENT_TYPE } from '@stendar/control/coordination/connection-observation';
import { OWNER_SELECT_METHOD, ownerSelectionPayload } from '@stendar/control/identity';
import {
  RECOVERY_CODE_SET_REPLACE_OPERATION,
  authenticatorRecoveryCommitment,
} from '@stendar/control/identity/recovery/assembly';
import {
  CHALLENGE_BEGIN_METHOD,
  SESSION_LIFETIME_OPERATION,
  decisionChallengeSigningBytes,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  monotonicEpoch,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { withoutTriggers } from '../../../../control/tests/support/damaged-values.js';
import { openSqliteProductDatabase } from '../../src/adapters/sqlite-product-database.js';
import { createIdentityGovernanceSurface } from '../../src/composition/identity-governance-operations.js';
import {
  coinbaseConnectorId,
  coinbaseFixture,
  enrollFixtureConnection,
} from './coinbase-exchange-fixture.js';
import {
  authedClient,
  authenticateHuman,
  invokeOperation,
  proofFor,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type InProcessDaemon,
} from './composition-harness.js';
import {
  M3_AGENT_SCOPES,
  issueAgent,
  numberField,
  planAndPropose,
  type Human,
} from './exchange-lifecycle-flow.js';
import { recordingVenue } from './exchange-lifecycle-venue.js';

export interface AuditDamage {
  readonly apply: string;
  readonly isInPlace: string;
}

const NEW_NAME = 'hum_from_an_upgrade';
const EARLIER_VERSION = {
  withoutTheConnector: 'DELETE FROM stendar_connectors_revisions',
  withoutAnOwner:
    'DELETE FROM stendar_identity_owner_associations; DELETE FROM stendar_identity_owner',
  withAnOwnerNobodyRecorded: `
    INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at)
      VALUES ('${NEW_NAME}', 'Second', 'active', 1, '2026-12-01T00:00:00.000Z');
    DELETE FROM stendar_identity_owner_associations;
    UPDATE stendar_identity_owner
      SET principal_id = '${NEW_NAME}', established_by = 'upgrade', established_at = NULL;
    INSERT INTO stendar_identity_owner_associations
      (id, principal_id, credential_kind, credential_ref, access, created_by, created_at)
      VALUES ('oca_00000000000000000000000000000000', '${NEW_NAME}', 'passphrase', '${NEW_NAME}',
        'unrestricted', 'upgrade', NULL)`,
};

const UNREADABLE_CLOCK = `UPDATE stendar_lifecycle_trusted_time_checkpoints
  SET status = 'garbage', wall_clock_milliseconds = 'garbage',
    last_trusted_wall_clock_milliseconds = 'garbage'`;

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

const outputOf = (answer: unknown) => recordOf(recordOf(answer)?.output);

const kindOf = (answer: unknown): string => textField(outputOf(answer) ?? answer, 'kind');

const invoke = (daemon: InProcessDaemon, human: Human, operation: string, input: unknown) =>
  invokeOperation(daemon, human.privateKey, human.session, operation, input, randomUUID());

const signedCeremony = async (
  daemon: InProcessDaemon,
  human: Human,
  request: {
    readonly method: typeof OWNER_SELECT_METHOD | 'authority.decision-challenge.begin';
    readonly methodId: string;
    readonly payload: Uint8Array;
    readonly rest: Readonly<Record<string, unknown>>;
  },
) => {
  const {
    use: _use,
    signature,
    ...fields
  } = proofFor({
    privateKey: human.privateKey,
    session: human.session,
    payload: request.payload,
    requestId: randomUUID(),
    methodId: request.methodId,
  });
  const body = {
    method: request.method,
    payload: {
      ...request.rest,
      payload: base64url(request.payload),
      proof: { ...fields, methodId: request.methodId, signature: base64url(signature) },
    },
  };
  const answer = await authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from(JSON.stringify(body)),
    randomUUID(),
  ).ceremony(body);
  return recordOf(answer.payload);
};

const invokeConfirmed = async (
  daemon: InProcessDaemon,
  human: Human,
  request: {
    readonly operationId: string;
    readonly confirmed: string;
    readonly materialVersions: Readonly<Record<string, number>>;
    readonly input: Readonly<Record<string, unknown>>;
  },
) => {
  const { confirmed: operation, materialVersions } = request;
  const begun = await signedCeremony(daemon, human, {
    method: 'authority.decision-challenge.begin',
    methodId: CHALLENGE_BEGIN_METHOD,
    payload: canonicalJsonBytes({ materialVersions, operation }),
    rest: { operation, materialVersions },
  });
  const challengeId = textField(begun, 'challengeId');
  const signature = sign(
    null,
    decisionChallengeSigningBytes({
      challengeId,
      challenge: Buffer.from(textField(begun, 'challenge'), 'base64url'),
      operation,
      materialVersions,
      humanId: human.humanId,
      admissionEpoch: human.admissionEpoch,
      runtimeInstanceId: human.session.runtimeInstanceId,
    }),
    human.privateKey,
  );
  return invoke(daemon, human, request.operationId, {
    ...request.input,
    challengeId,
    signature: base64url(signature),
  });
};

const steadyClock = (now: number): TrustedClockResource => {
  const checkpoint = {
    wallClockMilliseconds: now,
    monotonicMilliseconds: now,
    monotonicEpoch: monotonicEpoch('damaged-audit-tour'),
    status: 'trusted' as const,
    lastTrustedWallClockMilliseconds: now,
  };
  const readCheckpoint = () => Effect.succeed(checkpoint);
  return {
    monotonicEpoch: () => Effect.succeed(checkpoint.monotonicEpoch),
    monotonicNow: () => Effect.succeed(now),
    wallClockNow: () => Effect.succeed(now),
    withCheckpoint: (observe) => observe(readCheckpoint),
    readCheckpoint,
  };
};

type Surface = Effect.Success<ReturnType<typeof createIdentityGovernanceSurface>>;

const withIdentitySurface = <A>(databasePath: string, use: (surface: Surface) => Promise<A>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 5_000 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy product database');
        const surface = yield* createIdentityGovernanceSurface({
          resource,
          access: {
            queryRows: (
              context: TransactionContext,
              sql: string,
              parameters?: readonly unknown[],
            ) => resource.readTransaction(context).queryRows(sql, parameters),
            execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
              resource.writeTransaction(context).execute(sql, parameters),
          },
          derivation: { derive: () => Effect.die(new Error('nobody signs in here')) },
          clock: steadyClock(Date.now()),
          admission: yield* acquireAuthenticationAdmissionController(),
          runtimeInstanceId: 'damaged-audit-tour',
          admissionEpoch: { epoch: 1, instanceId: 'damaged-audit-tour' },
          now: () => new Date().toISOString(),
        });
        return yield* Effect.promise(() => use(surface));
      }),
    ),
  );

const verdictOf = (answer: unknown): string => {
  const firstBreak = recordOf(outputOf(answer)?.firstBreak);
  return firstBreak === undefined
    ? kindOf(answer)
    : `${kindOf(answer)} by ${textField(firstBreak, 'kind')}`;
};

const HASH_OF_THE_LINE = /"hash":"([0-9a-f]{64})",/u;

const fitsItsHash = (line: string): boolean =>
  createHash('sha256').update(line.replace(HASH_OF_THE_LINE, '')).digest('hex') ===
  HASH_OF_THE_LINE.exec(line)?.[1];

const exportedRecordOf = (line: string) => {
  const record: unknown = JSON.parse(line);
  return {
    id: textField(record, 'id'),
    ordinal: numberField(record, 'ordinal'),
    fits: fitsItsHash(line),
  };
};

const startAndStop = async (start: () => Promise<InProcessDaemon>) => {
  const daemon = await start();
  await daemon.stop();
};

export const savedInstallation = async () => {
  const layout = temporaryLayout();
  const databasePath = path.join(layout.stateDirectory, 'product.sqlite');
  const places = [layout.stateDirectory, layout.configDirectory];
  const saved = path.join(layout.root, 'saved');
  await startAndStop(() => startInProcessDaemon({ layout, ...recordingVenue([]) }));
  for (const place of places) {
    cpSync(place, path.join(saved, path.basename(place)), { recursive: true });
  }
  const withDatabase = <A>(use: (database: Database.Database) => A): A => {
    const database = new Database(databasePath, { fileMustExist: true, timeout: 5_000 });
    try {
      return use(database);
    } finally {
      database.close();
    }
  };
  const count = (sql: string) =>
    withDatabase((database) => Number(database.prepare(sql).pluck().get()));
  return {
    layout,
    databasePath,
    restore: () => {
      for (const place of places) {
        rmSync(place, { recursive: true, force: true });
        cpSync(path.join(saved, path.basename(place)), place, { recursive: true });
      }
    },
    change: (sql: string) => {
      withDatabase((database) => {
        database.exec('PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF');
        database.transaction(() => withoutTriggers(database, () => database.exec(sql)))();
      });
    },
    count,
    eventsOf: (eventType: string) =>
      count(`SELECT count(*) FROM stendar_audit_records WHERE event_type = '${eventType}'`),
    numbers: () =>
      withDatabase((database) =>
        database
          .prepare<unknown[], { readonly id: string; readonly ordinal: number }>(
            'SELECT id, ordinal FROM stendar_audit_records',
          )
          .all(),
      ),
  };
};

const goesTrue = (isSo: () => boolean) =>
  vi.waitFor(
    () => {
      if (!isSo()) throw new Error('expected the work in the background to end');
    },
    { timeout: 10_000, interval: 25 },
  );

export const tourWith = async (
  installation: Awaited<ReturnType<typeof savedInstallation>>,
  damage: AuditDamage | null,
) => {
  const { layout, databasePath, change, count, eventsOf, numbers } = installation;
  const idsByNumber = new Map<number, Set<string>>();
  const noteNumbers = () => {
    for (const { id, ordinal } of numbers()) {
      idsByNumber.set(ordinal, (idsByNumber.get(ordinal) ?? new Set()).add(id));
    }
  };
  const doDamage = () => {
    noteNumbers();
    if (damage !== null) change(damage.apply);
  };
  const answers: Record<string, string> = {};
  const step = async <A>(name: string, take: () => Promise<A>, tell: (result: A) => string) => {
    doDamage();
    try {
      const result = await take();
      answers[name] = tell(result);
      return result;
    } catch (cause) {
      throw new Error(`could not ${name} after: ${damage?.apply ?? 'no damage'}`, { cause });
    }
  };

  const provider = coinbaseFixture();
  const start = async () => {
    const observed = 'books.startup-observation.published';
    const before = eventsOf(observed);
    const daemon = await startInProcessDaemon({
      layout,
      ...recordingVenue([]),
      verificationTransports: new Map([
        [
          coinbaseConnectorId,
          {
            send: (request) =>
              Effect.suspend(() => {
                doDamage();
                return provider.send(request);
              }),
          },
        ],
      ]),
    });
    await goesTrue(() => eventsOf(observed) > before);
    return daemon;
  };

  change(EARLIER_VERSION.withoutTheConnector);
  const daemon = await step(
    'start with a new connector',
    start,
    () => `${String(eventsOf('connectors.revision.recorded'))} records`,
  );
  const human = await step(
    'enroll the first person',
    () => authenticateHuman(daemon, 'global'),
    () => 'signed in',
  );
  const agent = await step(
    'issue an agent',
    () => issueAgent(daemon, human, 'agent', M3_AGENT_SCOPES),
    ({ decided }) => kindOf(decided),
  );
  await step(
    'propose an order',
    () => planAndPropose(daemon, agent.credentialSecret, 'order'),
    ({ proposed }) => kindOf(proposed),
  );
  await step(
    'connect an account and read its balances',
    async () => {
      await enrollFixtureConnection(daemon, human);
      await goesTrue(() => eventsOf(CONNECTION_OBSERVATION_PUBLISHED_EVENT_TYPE) > 0);
    },
    () => `${String(count('SELECT count(*) FROM stendar_books_balance_observations'))} balances`,
  );
  await step(
    'change how long a session lasts',
    () =>
      invokeConfirmed(daemon, human, {
        operationId: SESSION_LIFETIME_OPERATION,
        confirmed: SESSION_LIFETIME_OPERATION,
        materialVersions: { lifetimeMinutes: 30, version: 0 },
        input: { lifetimeMinutes: 30, expectedVersion: 0 },
      }),
    kindOf,
  );
  const replaced = await step(
    'replace the recovery codes',
    () =>
      invokeConfirmed(daemon, human, {
        operationId: 'identity.recovery-codes.replace',
        confirmed: RECOVERY_CODE_SET_REPLACE_OPERATION,
        materialVersions: { expectedVersion: 0 },
        input: { expectedVersion: 0 },
      }),
    kindOf,
  );
  await step(
    "share the owner's view with the agent",
    () =>
      invoke(daemon, human, 'identity.owner.association.create', {
        credentialId: agent.credentialId,
        scopes: ['books:read'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    kindOf,
  );
  change(EARLIER_VERSION.withoutAnOwner);
  const codes = outputOf(replaced)?.codes;
  const code = String(Array.isArray(codes) ? codes[0] : '');
  await step(
    'select the owner',
    () =>
      signedCeremony(daemon, human, {
        method: OWNER_SELECT_METHOD,
        methodId: OWNER_SELECT_METHOD,
        payload: ownerSelectionPayload({
          memberId: human.humanId,
          recoveryCodeDigest: authenticatorRecoveryCommitment(code.replaceAll('-', '')),
        }),
        rest: { code },
      }),
    (selected) => textField(selected, 'kind'),
  );
  const second = await issueAgent(daemon, human, 'second', ['audit:read']);
  const verify = async () => verdictOf(await invoke(daemon, human, 'audit.verify', {}));
  doDamage();
  const atOnce = await verify();
  await step(
    'revoke the agent',
    () => invoke(daemon, human, 'identity.credential.revoke', { credentialId: agent.credentialId }),
    kindOf,
  );
  const afterwards = await verify();
  const read = outputOf(await invoke(daemon, human, 'audit.read', { limit: 50 }));
  const exported = outputOf(await invoke(daemon, human, 'audit.export', {}));
  const lines =
    exported?.kind === 'exported'
      ? readFileSync(
          path.join(
            layout.stateDirectory,
            'audit-exports',
            textField(exported, 'exportFileReference'),
          ),
          'utf8',
        )
          .trimEnd()
          .split('\n')
      : [];
  const audit = {
    atOnce,
    afterwards,
    read: read?.accepted === true ? 'read' : 'refused',
    exported: textField(exported, 'kind'),
    manifests: count('SELECT count(*) FROM stendar_audit_evidence_manifests'),
  };
  await daemon.stop();

  change(
    `INSERT INTO stendar_identity_credential_os_accounts (credential_id, uid, name) VALUES ('${second.credentialId}', 4242, 'agent')`,
  );
  await withIdentitySurface(databasePath, async (surface) => {
    await step(
      'refuse an agent from another account',
      () =>
        surface.authenticate(
          { kind: 'non-human-credential', secret: second.credentialSecret },
          {
            method: 'invoke',
            payloadDigest: '',
            payload: new Uint8Array(),
            requestId: undefined,
            peer: { kind: 'account', uid: 4243 },
          },
        ),
      (principal) =>
        `${principal === undefined ? 'refused' : 'admitted'}, ${String(eventsOf('identity.credential.account-refused'))} records`,
    );
    await step(
      'record an acknowledgment',
      () =>
        Effect.runPromise(
          surface.sessions.resource.write((context) =>
            Effect.sync(() => {
              surface.records.recordAcknowledgment(context, {
                id: 'ack_tour',
                humanId: human.humanId,
                recordedAt: new Date().toISOString(),
                subject: {
                  kind: 'setup_authority_disclosure',
                  explanationTextRevision: 'authority-explanation.v1',
                },
              });
            }),
          ),
        ),
      () =>
        `${String(count("SELECT count(*) FROM stendar_governance_acknowledgments WHERE id = 'ack_tour'"))} recorded`,
    );
  });

  change(EARLIER_VERSION.withAnOwnerNobodyRecorded);
  change(UNREADABLE_CLOCK);
  await step(
    'start with an owner from an upgrade and an unreadable clock',
    () => startAndStop(start),
    () => `${String(eventsOf('identity.owner.established'))} owners recorded`,
  );
  noteNumbers();
  return {
    answers,
    audit,
    exportedCount: exported?.recordCount ?? 0,
    exportedRecords: lines.map(exportedRecordOf),
    numbersGivenTwice: [...idsByNumber].flatMap(([number, ids]) => (ids.size > 1 ? [number] : [])),
  };
};
