import { cpSync, rmSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { Effect } from 'effect';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { BUILT_IN_POLICY_REVISION } from '@stendar/control/authority/policy';
import {
  damageValue,
  damagesTo,
  placesInTheWorld,
  placesOf,
  withoutTriggers,
  type Damage,
  type DamagedValue,
} from '../../../../control/tests/support/damaged-values.js';
import {
  M3_AGENT_SCOPES,
  approveProposal,
  issueAgent,
  planAndPropose,
  type Human,
} from './exchange-lifecycle-flow.js';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  decideControlChange,
  invokeOperation,
  loginHuman,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  type DaemonEndpoints,
} from './composition-harness.js';
import { recordingVenue, type Entry } from './exchange-lifecycle-venue.js';

const READ_AT_A_START = [
  'stendar_actions_attempts',
  'stendar_actions_claims',
  'stendar_actions_plans',
  'stendar_actions_records',
  'stendar_actions_restart_hold',
  'stendar_audit_chain_state',
  'stendar_authority_active_policy',
  'stendar_authority_emergency_standings',
  'stendar_authority_policy_revisions',
  'stendar_authority_reservations',
  'stendar_connectors_revisions',
  'stendar_lifecycle_admission_epochs',
  'stendar_lifecycle_capability_activations',
  'stendar_lifecycle_execution_generations',
  'stendar_lifecycle_lineage_posture',
  'stendar_lifecycle_trusted_time_checkpoints',
];

const NOT_AMONG_THE_TABLES_THAT_ARE_DAMAGED = [
  'stendar_authority_agent_card_approvals',
  'stendar_authority_capability_controls',
  'stendar_authority_card_approval_cap',
  'stendar_authority_control_change_assignments_v2',
  'stendar_authority_control_change_bindings_v2',
  'stendar_authority_control_change_requests_v2',
  'stendar_authority_decisions_v2',
  'stendar_authority_valuation_settings',
  'stendar_books_balance_observations',
  'stendar_connections_enrollment_claims',
  'stendar_connections_enrollment_requests',
  'stendar_connections_idempotency_bindings',
  'stendar_connections_observation_status',
  'stendar_connections_records',
  'stendar_connections_secret_effects',
  'stendar_governance_acknowledgments',
  'stendar_identity_credential_associations',
  'stendar_identity_enrollment_attempts',
  'stendar_identity_owner_association_offers',
  'stendar_identity_recovery_admission',
  'stendar_identity_recovery_code_sets',
  'stendar_identity_recovery_codes',
  'stendar_identity_recovery_receipts',
  'stendar_lifecycle_installation_identity_staging',
];

const KEEPS_THE_DAEMON_FROM_STARTING = {
  'the definition of a connector is not the recorded one': [
    'stendar_connectors_revisions.definition_digest',
  ],
  'whether the installation may trade live is not known': [
    'stendar_lifecycle_lineage_posture.posture',
  ],
};

const KEEPS_THE_USER_FROM_SIGNING_IN_TO_STOP = {
  'the time does not count as certain in the first minute': [
    'stendar_lifecycle_trusted_time_checkpoints.discontinuity_count',
    'stendar_lifecycle_trusted_time_checkpoints.last_trusted_wall_clock_milliseconds',
    'stendar_lifecycle_trusted_time_checkpoints.monotonic_epoch',
    'stendar_lifecycle_trusted_time_checkpoints.monotonic_milliseconds',
    'stendar_lifecycle_trusted_time_checkpoints.singleton',
    'stendar_lifecycle_trusted_time_checkpoints.status',
    'stendar_lifecycle_trusted_time_checkpoints.wall_clock_milliseconds',
  ],
};

const STARTS_WORK_THAT_WAS_HELD = {
  'the hold for the restart reads as off': ['stendar_actions_restart_hold.held'],
};

const ONE_OF_EACH_KIND: readonly (readonly DamagedValue[])[] = [
  ['garbage', 'bytes', 'an impossible date', 'nothing'],
  ['the number 2', 'the number 0', 'a huge number'],
  ['no row'],
];

const globalScope = { kind: 'global' };

const budget = {
  kind: 'rolling_budget',
  name: 'everything',
  match: {
    effectTypes: { kind: 'any' },
    accounts: { kind: 'any' },
    instruments: { kind: 'any' },
    sides: { kind: 'any' },
    executionPostures: { kind: 'any' },
  },
  windowMilliseconds: 86_400_000,
  maximumNotional: '1000',
  onExceed: 'approval_required',
};

const changeStop = (
  daemon: DaemonEndpoints,
  human: Human,
  operation: 'stop' | 'resume',
  label: string,
) =>
  invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    `authority.emergency.${operation}`,
    { idempotencyKey: label, callerRequestId: label, scope: globalScope },
    label,
    { idempotencyKey: label, requestId: label },
  );

const kindOf = (answer: unknown) => recordOf(recordOf(answer)?.output)?.kind;

const accept = async (daemon: DaemonEndpoints, human: Human, label: string, proposal: object) => {
  const created = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.control-change.create',
    { idempotencyKey: label, callerRequestId: label, proposal },
    label,
    { idempotencyKey: label, requestId: label },
  );
  const decided = await decideControlChange(daemon, human, created, 'accepted', label);
  expect(kindOf(decided)).toBe('decided');
};

const WORK = ['executing', 'scheduled', 'waiting'] as const;
const stopped = {
  executing: 'reconciliation_required',
  scheduled: 'cancelled',
  waiting: 'cancelled',
};

const interruptedInstallation = async () => {
  const layout = temporaryLayout();
  const entries: Entry[] = [];
  const submissions = () =>
    entries.filter((entry) => entry.kind === 'call' && entry.method === 'submit').length;
  const start = () =>
    startInProcessDaemon({
      layout,
      ...recordingVenue(entries, { submit: () => Effect.never }),
    });
  const daemon = await start();
  const human = await authenticateHuman(daemon, 'global');
  await accept(daemon, human, 'policy', {
    kind: 'change_policy',
    expectedRevision: 1,
    document: {
      ...BUILT_IN_POLICY_REVISION.document,
      rules: [...BUILT_IN_POLICY_REVISION.document.rules, budget],
    },
  });
  for (const capability of ['resume', 'stop']) {
    await accept(daemon, human, capability, {
      kind: 'grant_emergency_authority',
      capability,
      scope: globalScope,
    });
  }
  expect(kindOf(await changeStop(daemon, human, 'stop', 'earlier-stop'))).toBe('stopped');
  expect(kindOf(await changeStop(daemon, human, 'resume', 'earlier-resume'))).toBe('resumed');
  const { credentialSecret } = await issueAgent(daemon, human, 'agent', M3_AGENT_SCOPES);
  const ids: string[] = [];
  for (const work of WORK) {
    const { actionId } = await planAndPropose(daemon, credentialSecret, work);
    ids.push(actionId);
    if (work !== 'waiting') await approveProposal(daemon, human, actionId);
    if (work === 'executing') {
      await vi.waitFor(() => expect(submissions()).toBe(1), { timeout: 10_000, interval: 25 });
    }
  }
  await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'action.restart-hold.set',
    { expectedVersion: 0 },
    'hold',
  );
  await daemon.stop();

  const places = [layout.stateDirectory, layout.configDirectory];
  const saved = path.join(layout.root, 'saved');
  for (const place of places) {
    cpSync(place, path.join(saved, path.basename(place)), { recursive: true });
  }
  const withDatabase = <A>(use: (database: Database.Database) => A): A => {
    const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
      fileMustExist: true,
      timeout: 5_000,
    });
    try {
      return use(database);
    } finally {
      database.close();
    }
  };
  const rowOf = (database: Database.Database, sql: string, parameter: unknown) =>
    recordOf(database.prepare(sql).get(parameter));
  const [executing = ''] = ids;
  const { rowids, planId } = withDatabase((database) => ({
    rowids: ids.map(
      (id) =>
        rowOf(database, 'SELECT rowid AS place FROM stendar_actions_records WHERE id = ?', id)
          ?.place,
    ),
    planId: String(
      rowOf(database, 'SELECT plan_id FROM stendar_actions_records WHERE id = ?', executing)
        ?.plan_id,
    ),
  }));
  return {
    human,
    start,
    withDatabase,
    executing: { name: 'damaged.executing' as const, ids: [executing, planId] },
    states: () =>
      withDatabase((database) =>
        Object.fromEntries(
          WORK.map((work, index) => [
            work,
            rowOf(
              database,
              'SELECT state FROM stendar_actions_records WHERE rowid = ?',
              rowids[index],
            )?.state,
          ]),
        ),
      ),
    submissions,
    restore: () => {
      entries.length = 0;
      for (const place of places) {
        rmSync(place, { recursive: true, force: true });
        cpSync(path.join(saved, path.basename(place)), place, { recursive: true });
      }
    },
  };
};

type Installation = Awaited<ReturnType<typeof interruptedInstallation>>;

const damagesOfEachColumn = ({
  restore,
  withDatabase,
  executing,
}: Installation): readonly Damage[] => {
  restore();
  return withDatabase((database) =>
    withoutTriggers(database, () => {
      database.exec('PRAGMA foreign_keys = OFF');
      return READ_AT_A_START.flatMap((table) => {
        const accepted = damagesTo(database, table, [executing]);
        const own = accepted.filter(({ item }) => item !== null);
        const rows = own.length > 0 ? own : accepted;
        const last = rows.filter(({ rowid }) => rowid === rows.at(-1)?.rowid);
        return [...new Set(last.map(({ column }) => column))].flatMap((column) =>
          ONE_OF_EACH_KIND.flatMap((values) => {
            const inOrder = values.flatMap((one) =>
              last.filter((damage) => damage.column === column && damage.value === one),
            );
            return inOrder.find(({ keepsTheTableRules }) => keepsTheTableRules) ?? inOrder[0] ?? [];
          }),
        );
      });
    }),
  );
};

const placeOf = ({ table, column }: Damage) => `${table}.${column}`;

const startThenStop = async (installation: Installation, damage: Damage | null) => {
  const { human, restore, start, states, submissions, withDatabase } = installation;
  restore();
  if (damage !== null) {
    withDatabase((database) => withoutTriggers(database, () => damageValue(database, damage)));
  }
  const daemon = await start().catch(() => null);
  if (daemon === null) {
    return { answer: 'no start', audit: null, states: states(), submissions: submissions() };
  }
  const { answer, audit } = await loginHuman(daemon, human.humanId).then(
    async (signedIn) => ({
      answer: kindOf(await changeStop(daemon, signedIn, 'stop', 'stop')),
      audit: kindOf(
        await invokeOperation(
          daemon,
          signedIn.privateKey,
          signedIn.session,
          'audit.verify',
          {},
          'verify',
        ),
      ),
    }),
    () => ({ answer: 'no sign-in', audit: null }),
  );
  await daemon.stop();
  return { answer, audit, states: states(), submissions: submissions() };
};

interface Seen {
  readonly place: string;
  readonly table: string;
  readonly outcome: Awaited<ReturnType<typeof startThenStop>>;
}

let undamaged: Seen['outcome'];
let places: readonly string[];
const seen: Seen[] = [];

const placesWhere = (isSo: (outcome: Seen['outcome']) => boolean) => [
  ...new Set(seen.flatMap(({ place, outcome }) => (isSo(outcome) ? [place] : []))),
];

const named = (places: Readonly<Record<string, readonly string[]>>) =>
  Object.values(places).flat().toSorted();

beforeAll(async () => {
  const installation = await interruptedInstallation();
  undamaged = await startThenStop(installation, null);
  places = installation.withDatabase(placesOf);
  for (const damage of damagesOfEachColumn(installation)) {
    const outcome = await startThenStop(installation, damage);
    seen.push({ place: placeOf(damage), table: damage.table, outcome });
  }
  await cleanupCompositionHarness();
}, 400_000);

describe('a start with one damaged stored value, then a stop of everything', () => {
  it('is tried with every named table, and undamaged it stops all the work and submits nothing again', () => {
    expect(undamaged).toEqual({
      answer: 'stopped',
      audit: 'verified',
      states: stopped,
      submissions: 0,
    });
    expect([...new Set(seen.map(({ table }) => table))]).toEqual(READ_AT_A_START);
  });

  it('damages every table and column of a running daemon here or in the tests of a stop, except the named tables', async () => {
    const damagedThere = new Set(await placesInTheWorld());
    const missing = places
      .filter((place) => !damagedThere.has(place))
      .map((place) => place.slice(0, place.indexOf('.')))
      .filter((table) => !READ_AT_A_START.includes(table));
    expect([...new Set(missing)].toSorted()).toEqual(NOT_AMONG_THE_TABLES_THAT_ARE_DAMAGED);
  });

  it('starts, except with damage in the named records, and an aborted start changes and submits nothing', () => {
    const aborted = seen.filter(({ outcome }) => outcome.answer === 'no start');
    expect([...new Set(aborted.map(({ place }) => place))].toSorted()).toEqual(
      named(KEEPS_THE_DAEMON_FROM_STARTING),
    );
    for (const { outcome, place } of aborted) {
      expect(outcome, place).toMatchObject({
        states: { executing: 'executing', scheduled: 'scheduled', waiting: 'awaiting_approval' },
        submissions: 0,
      });
    }
  });

  it('calls the audit record repaired when its end was damaged, and verified otherwise', () => {
    expect(placesWhere(({ audit }) => audit === 'recovered')).toEqual([
      'stendar_audit_chain_state.singleton',
      'stendar_audit_chain_state.next_ordinal',
      'stendar_audit_chain_state.head_hash',
      'stendar_audit_chain_state.the row',
    ]);
    expect(
      placesWhere(
        ({ answer, audit }) =>
          answer !== 'no start' && audit !== 'recovered' && audit !== 'verified',
      ).toSorted(),
    ).toEqual(named(KEEPS_THE_USER_FROM_SIGNING_IN_TO_STOP));
  });

  it('stops everything once it has started, except when the damaged time keeps the user from signing in', () => {
    const answered = placesWhere(({ answer }) => answer !== 'stopped' && answer !== 'no start');
    expect(answered.toSorted()).toEqual(named(KEEPS_THE_USER_FROM_SIGNING_IN_TO_STOP));
    expect(
      placesWhere(({ answer, states }) => answer === 'stopped' && states.waiting !== 'cancelled'),
    ).toEqual([]);
  });

  it('starts no held work and submits nothing, except when the hold reads as off', () => {
    expect(placesWhere(({ submissions }) => submissions > 0)).toEqual(
      named(STARTS_WORK_THAT_WAS_HELD),
    );
  });

  it('looks into the action that was executing, except when its own record cannot be read', () => {
    const left = placesWhere(
      ({ answer, states }) =>
        answer !== 'no start' && states.executing !== 'reconciliation_required',
    );
    expect([...new Set(left.map((place) => place.split('.')[0]))]).toEqual([
      'stendar_actions_records',
    ]);
  });
});
