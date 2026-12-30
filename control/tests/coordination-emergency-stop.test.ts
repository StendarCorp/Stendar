import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Effect } from 'effect';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { transitionAction, type ActionRow } from '@stendar/control/actions/assembly';
import {
  listActiveRestrictions,
  revokeEmergencyGrants,
} from '@stendar/control/authority/emergency/assembly';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import {
  MessagingChannelIdSchema,
  PairedPhoneDeviceTokenHashSchema,
  PairedPhoneKeySchema,
  PairedPhoneNameSchema,
  RelayCredentialHandleSchema,
} from '@stendar/control/authority/messaging';
import {
  createPairedPhoneChannel,
  MESSAGING_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/messaging/assembly';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import { makeStoppedWork } from '@stendar/control/coordination/stopped-work';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { damageStopFacts, hideFromIndex, restrictionsTable } from './support/stop-check.js';
import { propertyRunParameters } from '../../sdk/core/tests/support/property-runs.js';
import {
  iso,
  day,
  venueA,
  venueB,
  operationContractDigest,
  globalScope,
  agentPrincipal,
  agent,
  dependencies,
  otherAgent,
  human,
  selfScope,
  stopInput,
  stop,
  attemptStop,
  startWorker,
  pendingAction,
  installGlobalRoute,
  propose,
  routedProposal,
  createStandingGrant,
  grantHumanResume,
  resumeAnswer,
  resume,
  grantHumanStop,
  claimScheduled,
  scheduledAction,
  commitAttempt,
} from './support/emergency-stop-fixtures.js';

const waitingActions = async (harness: FinancialHarness, count: number): Promise<ActionRow[]> => {
  const waiting: ActionRow[] = [];
  for (let index = 0; index < count; index += 1) waiting.push(await pendingAction(harness));
  return waiting;
};

const pairedPhone = MessagingChannelIdSchema.parse(`mch_${'d'.repeat(32)}`);

const pairPhone = (harness: FinancialHarness) =>
  harness.write((context) => {
    for (const definition of MESSAGING_PERSISTENCE_DEFINITIONS) {
      harness.access.execute(context, definition.createStatement);
    }
    createPairedPhoneChannel(context, {
      access: harness.access,
      channelId: pairedPhone,
      humanId: enrolledHuman,
      name: PairedPhoneNameSchema.parse('Phone'),
      link: {
        phoneKey: PairedPhoneKeySchema.parse(`${'a'.repeat(42)}A`),
        deviceTokenHash: PairedPhoneDeviceTokenHashSchema.parse(`${'b'.repeat(42)}A`),
        relayCredentialHandle: RelayCredentialHandleSchema.parse(`rcr_${'c'.repeat(32)}`),
      },
      recordedAt: iso(financialStart),
    });
  });

setFlagsFromString('--expose-gc');
const collectGarbage: unknown = runInNewContext('gc');

const liveHeapBytes = (): number => {
  if (typeof collectGarbage !== 'function') throw new Error('expected a garbage collector');
  Reflect.apply(collectGarbage, undefined, []);
  return process.memoryUsage().heapUsed;
};

const stopAs = (principal: unknown, scope: EmergencyScope) => (harness: FinancialHarness) =>
  stop(harness, stopInput(principal, scope, 'stop-key-1'));

const stopFromPhone = (harness: FinancialHarness) =>
  Effect.runPromise(
    makeEmergencyStop(dependencies(harness)).emergencyStopFromPairedPhone({
      humanId: enrolledHuman,
      messagingChannelId: pairedPhone,
      phoneName: 'Phone',
      idempotencyKey: 'phone-stop-1',
      callerRequestId: 'caller-phone-stop-1',
    }),
  );

const issueAgentThroughM2 = async (harness: FinancialHarness) => {
  const credential = await harness.write((context) => {
    const issued = createCredentialOwner({
      access: harness.access,
      scopes: ['actions:propose'],
    }).issueCredential(context, {
      kind: 'agent',
      displayName: 'Trading agent',
      decidingHumanId: enrolledHuman,
      decisionReference: decisionReference('decision-agent'),
      scopes: ['actions:propose'],
      issuedAt: iso(financialStart),
      expiresAt: iso(financialStart + day),
    });
    if (issued.kind !== 'issued') throw new Error(`expected an issued credential ${issued.kind}`);
    return issued.credential;
  });
  return NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: credential.principalId,
    principalKind: 'agent',
    credentialId: credential.id,
    expiresAt: iso(financialStart + day),
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: ['actions:propose'],
  });
};

const setClock = (harness: FinancialHarness, wallClock: number, monotonic = wallClock): void => {
  harness.readings.wallClockMilliseconds = wallClock;
  harness.readings.monotonicMilliseconds = monotonic;
};

const actionRecord = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT state, terminal_cause, version FROM stendar_actions_records WHERE id = ?',
      [actionId],
    )
  )[0];

const storedTerminalCause = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query('SELECT terminal_cause FROM stendar_actions_records WHERE id = ?', [
      actionId,
    ])
  )[0]?.terminal_cause;

const activeReservations = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    "SELECT capacity_kind, capacity_ref, notional, count FROM stendar_authority_reservations WHERE action_id = ? AND status = 'active' ORDER BY rowid",
    [actionId],
  );

const claimStatuses = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT status FROM stendar_actions_claims WHERE action_id = ? ORDER BY rowid',
      [actionId],
    )
  ).map((row) => row.status);

const assignmentStatuses = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT status FROM stendar_authority_proposal_assignments WHERE action_id = ? ORDER BY assignment_version',
      [actionId],
    )
  ).map((row) => row.status);

const attemptRows = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT kind, ordinal, status FROM stendar_actions_attempts WHERE action_id = ? ORDER BY rowid',
    [actionId],
  );

const restrictionRows = (harness: FinancialHarness) =>
  harness.query('SELECT * FROM stendar_authority_emergency_restrictions ORDER BY sequence, rowid');

const stopAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT scope, event_type, actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'authority.emergency.stopped' ORDER BY ordinal",
  );

const endedAudits = async (harness: FinancialHarness) =>
  (
    await harness.query(
      "SELECT scope, actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'action.execution.ended' ORDER BY json_extract(evidence_json, '$.actionId')",
    )
  ).map((row) => ({
    scope: row.scope,
    actorId: row.actor_id,
    evidence: auditEvidence(row),
  }));

const endedByStop = (actionId: string, restrictionId: string) => ({
  scope: 'default',
  actorId: 'kernel',
  evidence: {
    actionId,
    state: 'cancelled',
    terminalCause: 'emergency_stop',
    restrictionId,
    executionPosture: 'verification_fixture',
    stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
  },
});

const auditEvidence = (row: Readonly<Record<string, unknown>> | undefined): unknown =>
  JSON.parse(String(row?.evidence_json));

const durableState = async (harness: FinancialHarness) => ({
  actions: await harness.query(
    'SELECT id, state, terminal_cause, version FROM stendar_actions_records ORDER BY id',
  ),
  reservations: await harness.query(
    'SELECT action_id, status FROM stendar_authority_reservations ORDER BY rowid',
  ),
  claims: await harness.query(
    'SELECT action_id, status FROM stendar_actions_claims ORDER BY rowid',
  ),
  assignments: await harness.query(
    'SELECT action_id, assignment_version, status FROM stendar_authority_proposal_assignments ORDER BY rowid',
  ),
  restrictions: await restrictionRows(harness),
  audits: await harness.query(
    'SELECT event_type, evidence_json FROM stendar_audit_records ORDER BY ordinal',
  ),
});

const unreadableStop = {
  _tag: 'Failure',
  failure: { cause: { _tag: 'EmergencyStoredFactError', fact: 'restriction' } },
};

const newestFirst = (actions: readonly ActionRow[]): string[] =>
  actions.map(({ record }) => record.id).toReversed();

const sortedIds = (actions: readonly ActionRow[]): string[] =>
  actions.map((action) => action.record.id).sort();

afterEach(removeFinancialDatabases);

describe('emergency stop transition', () => {
  it('cancels an awaiting_approval and a claimed scheduled action with emergency_stop under a global stop by the human holding a global stop grant, releasing their reservation and claim, invalidating the assignment, and auditing the cancellations', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const routed = await routedProposal(harness);
      const fence = await startWorker(harness);
      const grant = await createStandingGrant(harness);
      const scheduled = await scheduledAction(harness, grant);
      await claimScheduled(harness, fence, scheduled);
      expect(await assignmentStatuses(harness, routed.record.id)).toStrictEqual(['active']);
      expect(await activeReservations(harness, scheduled.record.id)).toHaveLength(1);
      expect(await claimStatuses(harness, scheduled.record.id)).toStrictEqual(['active']);

      const result = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      const expectedIds = newestFirst([routed, scheduled]);
      if (result.kind !== 'stopped') throw new Error(`expected a stop ${result.kind}`);
      expect(result.replayed).toBe(false);
      expect(result.cancelledActionIds).toStrictEqual(expectedIds);
      expect(result.restriction).toMatchObject({
        event: 'stop',
        scope: globalScope,
        scopeKey: 'global',
        actor: { principalKind: 'human', principalId: 'human-1' },
        authority: { kind: 'emergency_grant' },
        recordedAt: iso(financialStart),
      });
      for (const action of [routed, scheduled]) {
        expect(await actionRecord(harness, action.record.id)).toMatchObject({
          state: 'cancelled',
          terminal_cause: 'emergency_stop',
        });
        expect(await storedTerminalCause(harness, action.record.id)).toBe('emergency_stop');
        expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      }
      expect(await claimStatuses(harness, scheduled.record.id)).toStrictEqual(['released']);
      expect(await assignmentStatuses(harness, routed.record.id)).toStrictEqual(['invalidated']);
      const audits = await stopAudits(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        scope: 'default',
        event_type: 'authority.emergency.stopped',
        actor_id: 'human-1',
      });
      expect(auditEvidence(audits[0])).toStrictEqual({
        restrictionId: result.restriction.id,
        scopeKey: 'global',
        authoritySource: 'emergency_grant',
        stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
      });
      expect(await endedAudits(harness)).toStrictEqual(
        sortedIds([routed, scheduled]).map((actionId) =>
          endedByStop(actionId, result.restriction.id),
        ),
      );
    });
  });

  it('leaves an executing and a reconciliation_required action with their state, submission attempt, and reservation unchanged', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const fence = await startWorker(harness);
      const grant = await createStandingGrant(harness);
      const executing = await scheduledAction(harness, grant);
      await commitAttempt(harness, executing, await claimScheduled(harness, fence, executing));
      const reconciling = await scheduledAction(harness, grant);
      await commitAttempt(harness, reconciling, await claimScheduled(harness, fence, reconciling));
      const committedVersion = Number(
        (await actionRecord(harness, reconciling.record.id))?.version,
      );
      await harness.write((context) =>
        transitionAction(context, {
          access: harness.access,
          actionId: reconciling.record.id,
          expectedVersion: committedVersion,
          next: { state: 'reconciliation_required', terminalCause: null, pendingReason: null },
          recordedAt: iso(financialStart),
        }),
      );
      const snapshot = async (actionId: string) => ({
        record: await actionRecord(harness, actionId),
        attempts: await attemptRows(harness, actionId),
        reservations: await activeReservations(harness, actionId),
      });
      const before = [await snapshot(executing.record.id), await snapshot(reconciling.record.id)];
      expect(before.map((entry) => entry.record?.state)).toStrictEqual([
        'executing',
        'reconciliation_required',
      ]);
      expect(before.map((entry) => entry.attempts.length)).toStrictEqual([1, 1]);
      expect(before.map((entry) => entry.reservations.length)).toStrictEqual([1, 1]);

      const result = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(result).toMatchObject({ kind: 'stopped', cancelledActionIds: [], replayed: false });
      expect([
        await snapshot(executing.record.id),
        await snapshot(reconciling.record.id),
      ]).toStrictEqual(before);
      expect(await endedAudits(harness)).toStrictEqual([]);
    });
  });

  it('cancels only the action on the stopped connector binding and leaves the action on another binding unchanged', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const onA = await pendingAction(harness, { bindingId: venueA });
      const onB = await pendingAction(harness, { bindingId: venueB });
      const untouched = await actionRecord(harness, onB.record.id);

      const result = await stop(
        harness,
        stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-1'),
      );

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: { scopeKey: `connector:${venueA}` },
        cancelledActionIds: [onA.record.id],
      });
      expect(await actionRecord(harness, onA.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'emergency_stop',
      });
      expect(await actionRecord(harness, onB.record.id)).toStrictEqual(untouched);
      expect((await stopAudits(harness))[0]).toMatchObject({ scope: 'default' });
    });
  });

  it('audits a workspace stop in the stopped workspace', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);

      const result = await stop(
        harness,
        stopInput(human, { kind: 'workspace', workspaceId: 'workspace-beta' }, 'stop-key-1'),
      );

      expect(result).toMatchObject({ kind: 'stopped' });
      expect(await stopAudits(harness)).toMatchObject([
        { scope: 'workspace-beta', actor_id: 'human-1' },
      ]);
    });
  });

  it('audits a human stop of an agent self scope in the workspace of that agent, not the workspace of the human', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await seedAgentInWorkspace(harness, 'agent-beta', 'workspace-beta');

      const result = await stop(harness, stopInput(human, selfScope('agent-beta'), 'stop-key-1'));

      expect(result).toMatchObject({ kind: 'stopped' });
      expect(await stopAudits(harness)).toMatchObject([
        { scope: 'workspace-beta', actor_id: 'human-1' },
      ]);
    });
  });

  it('refuses a global stop grant holder stopping the self scope of a principal that no identity record knows with unknown, writing no restriction, cancellation, or audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await pendingAction(harness, { principal: agentPrincipal('agent-unknown') });
      const before = await durableState(harness);

      const result = await stop(
        harness,
        stopInput(human, selfScope('agent-unknown'), 'stop-key-1'),
      );

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('refuses an agent stopping its own self scope with unknown and writes nothing when no identity record knows it', async () => {
    await withFinancialDatabase(async (harness) => {
      const unrecorded = agentPrincipal('agent-unknown');
      await pendingAction(harness, { principal: unrecorded });
      const before = await durableState(harness);

      const result = await stop(
        harness,
        stopInput(unrecorded, selfScope('agent-unknown'), 'stop-key-1'),
      );

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('refuses a self stop with unknown and writes nothing when its principal identifier is recorded only under another principal kind', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await seedAgentInWorkspace(harness, 'agent-beta', 'workspace-beta');
      const before = await durableState(harness);

      const result = await stop(
        harness,
        stopInput(
          human,
          { kind: 'self', principalKind: 'automation', principalId: 'agent-beta' },
          'stop-key-1',
        ),
      );

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('cancels only the stopping agent unstarted actions under its self-stop', async () => {
    await withFinancialDatabase(async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      const own = await pendingAction(harness, { principal: agent });
      const others = await pendingAction(harness, { principal: otherAgent });
      const untouched = await actionRecord(harness, others.record.id);

      const result = await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1'));

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: {
          scopeKey: 'self:agent:agent-1',
          authority: { kind: 'derived_self_stop' },
        },
        cancelledActionIds: [own.record.id],
      });
      expect(await actionRecord(harness, own.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'emergency_stop',
      });
      expect(await actionRecord(harness, others.record.id)).toStrictEqual(untouched);
      expect((await stopAudits(harness))[0]).toMatchObject({ actor_id: 'agent-1' });
    });
  });

  it('returns unknown and writes nothing when an agent stops the workspace it holds no stop authority over', async () => {
    await withFinancialDatabase(async (harness) => {
      await pendingAction(harness);
      const before = await durableState(harness);

      const result = await stop(
        harness,
        stopInput(agent, { kind: 'workspace', workspaceId: 'default' }, 'stop-key-1'),
      );

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('returns forbidden and writes nothing when the enrolled human holds no stop grant', async () => {
    await withFinancialDatabase(async (harness) => {
      await pendingAction(harness);
      const before = await durableState(harness);

      const result = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(result).toStrictEqual({ kind: 'forbidden' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('returns unknown and writes nothing for a principal or scope that does not parse', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await pendingAction(harness);
      const before = await durableState(harness);

      const anonymous = await stop(harness, stopInput({ kind: 'anonymous' }, globalScope, 'k-1'));
      const malformed = await stop(
        harness,
        stopInput(human, { kind: 'global', bindingId: venueA }, 'k-2'),
      );

      expect(anonymous).toStrictEqual({ kind: 'unknown' });
      expect(malformed).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('lets a credential issued through the M2 path stop its own self scope by default with authority source derived_self_stop and no stored self-stop setting', async () => {
    await withFinancialDatabase(async (harness) => {
      const issued = await issueAgentThroughM2(harness);
      const action = await pendingAction(harness, { principal: issued });

      const result = await stop(
        harness,
        stopInput(issued, selfScope(issued.principalId), 'stop-key-1'),
      );

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: { authority: { kind: 'derived_self_stop' } },
        cancelledActionIds: [action.record.id],
      });
      expect(await restrictionRows(harness)).toMatchObject([
        {
          event: 'stop',
          scope_key: `self:agent:${issued.principalId}`,
          actor_kind: 'agent',
          actor_id: issued.principalId,
          authority_source: 'derived_self_stop',
          emergency_grant_id: null,
        },
      ]);
      expect(auditEvidence((await stopAudits(harness))[0])).toMatchObject({
        authoritySource: 'derived_self_stop',
      });
      expect(
        await harness.query('SELECT principal_id FROM stendar_authority_self_stop_settings'),
      ).toStrictEqual([]);
    });
  });

  it('durably denies the agent next accepted proposal with emergency_stop and the stop blocker after the stop', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      const stopped = await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1'));
      if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);

      const action = await propose(harness, agent, 'proposal-key-1');

      expect(action).toMatchObject({
        record: {
          state: 'denied',
          terminalCause: 'emergency_stop',
          coverage: { kind: 'pending_selection' },
        },
        blocker: {
          code: 'EMERGENCY_STOP',
          message: 'emergency stop at self:agent:agent-1 is active',
          details: { restrictionId: stopped.restriction.id, scopeKey: 'self:agent:agent-1' },
        },
      });
    });
  });

  it('commits the stop and its cancellations while trusted time is uncertain and records the checkpoint time', async () => {
    await withFinancialDatabase(async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      const action = await pendingAction(harness);
      await harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      setClock(harness, financialStart - 600_000, financialStart + 1_000);

      const result = await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1'));

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: { recordedAt: iso(financialStart - 600_000) },
        cancelledActionIds: [action.record.id],
      });
      expect(await restrictionRows(harness)).toMatchObject([
        { recorded_at: iso(financialStart - 600_000) },
      ]);
      expect(await actionRecord(harness, action.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'emergency_stop',
      });
    });
  });

  it('stores the stop first and then its audit record whole or not at all', async () => {
    await withFinancialDatabase(async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      await waitingActions(harness, 3);
      const before = await durableState(harness);
      const counters = () => harness.query('SELECT next_ordinal FROM stendar_audit_chain_state');
      const countersBefore = await counters();
      const { resource, access } = harness;
      let counted = 0;
      const { emergencyStop } = makeEmergencyStop({
        ...dependencies(harness),
        resource: {
          ...resource,
          write: (operation) =>
            resource.write((context) => {
              access.execute(context, 'COMMIT');
              return operation(context);
            }),
        },
        access: {
          ...access,
          execute: (context, sql, parameters) => {
            if (sql.startsWith('INSERT INTO stendar_audit_chain_state')) counted += 1;
            if (counted === 1) {
              throw new StorageTransactionError({ kind: 'operation-failed', cause: null });
            }
            access.execute(context, sql, parameters);
          },
        },
      });

      const answer = await Effect.runPromise(
        Effect.result(emergencyStop(stopInput(agent, selfScope('agent-1'), 'stop-key-1'))),
      );

      expect(answer._tag).toBe('Failure');
      expect(counted).toBe(1);
      expect(await durableState(harness)).toMatchObject({
        ...before,
        restrictions: [{ scope_key: 'self:agent:agent-1' }],
      });
      expect(await counters()).toEqual(countersBefore);
    });
  });

  it('replays a repeated key as the recorded restriction with replayed true and null cancelled IDs and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await pendingAction(harness);
      const input = stopInput(human, globalScope, 'stop-key-1');
      const first = await stop(harness, input);
      if (first.kind !== 'stopped') throw new Error(`expected a stop ${first.kind}`);
      await pendingAction(harness);
      const written = await durableState(harness);

      const replay = await stop(harness, input);

      expect(replay).toStrictEqual({
        kind: 'stopped',
        restriction: first.restriction,
        cancelledActionIds: null,
        coversUnlistedActions: null,
        replayed: true,
      });
      expect(await durableState(harness)).toStrictEqual(written);
    });
  });

  it('replays a repeated key as the recorded restriction after the stop grant that made it is revoked, writing nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const input = stopInput(human, globalScope, 'stop-key-1');
      const first = await stop(harness, input);
      if (first.kind !== 'stopped') throw new Error(`expected a stop ${first.kind}`);
      await harness.write((context) =>
        revokeEmergencyGrants(context, {
          access: harness.access,
          holderHumanId: enrolledHuman,
          capability: 'stop',
          scope: globalScope,
          humanId: enrolledHuman,
          workspaceId: 'default',
          recordedAt: iso(financialStart),
          appendAudit: () => undefined,
        }),
      );
      const written = await durableState(harness);

      const replay = await stop(harness, input);

      expect(replay).toStrictEqual({
        kind: 'stopped',
        restriction: first.restriction,
        cancelledActionIds: null,
        coversUnlistedActions: null,
        replayed: true,
      });
      expect(await durableState(harness)).toStrictEqual(written);
    });
  });

  it.each([
    { contract: 'unchanged', digest: operationContractDigest },
    { contract: 'changed', digest: 'f'.repeat(64) },
  ])(
    'stops again after resume with the same key and a $contract operation contract',
    async ({ digest }) => {
      await withFinancialDatabase(async (harness) => {
        await grantHumanStop(harness, globalScope);
        const input = stopInput(human, globalScope, 'stop-key-1');
        const first = await stop(harness, input);
        if (first.kind !== 'stopped') throw new Error(`expected a stop ${first.kind}`);
        await resume(harness, globalScope, 'resume-key-1');
        const waiting = await pendingAction(harness);

        const again = await stop(harness, { ...input, operationContractDigest: digest });

        expect(again).toMatchObject({
          kind: 'stopped',
          cancelledActionIds: [waiting.record.id],
          replayed: false,
        });
        if (again.kind !== 'stopped') throw new Error(`expected a stop ${again.kind}`);
        expect(again.restriction.id).not.toBe(first.restriction.id);
        const audits = await stopAudits(harness);
        expect(audits).toHaveLength(2);
        expect(auditEvidence(audits[1])).toMatchObject({
          restrictionId: again.restriction.id,
        });
        expect(await endedAudits(harness)).toStrictEqual([
          endedByStop(waiting.record.id, again.restriction.id),
        ]);
        expect((await restrictionRows(harness)).map((row) => row.event)).toStrictEqual([
          'stop',
          'resume',
          'stop',
        ]);
        expect(await actionRecord(harness, waiting.record.id)).toMatchObject({
          state: 'cancelled',
          terminal_cause: 'emergency_stop',
        });
      });
    },
  );

  it.each([
    { lift: 'first', name: 'the number 0', sequence: 0, answer: 'a new stop' },
    { lift: 'first', name: 'a negative number', sequence: -5, answer: 'a new stop' },
    { lift: 'first', name: 'a text', sequence: 'x', answer: 'an error' },
    { lift: 'first', name: 'a number that is too large', sequence: 2 ** 60, answer: 'an error' },
    { lift: 'last', name: 'the number 0', sequence: 0, answer: 'an error' },
    { lift: 'last', name: 'a negative number', sequence: -5, answer: 'an error' },
    { lift: 'last', name: 'a text', sequence: 'x', answer: 'an error' },
    { lift: 'last', name: 'a number that is too large', sequence: 2 ** 60, answer: 'an error' },
  ] as const)(
    'a used key beside a $lift resume with $name gets $answer',
    async ({ lift, sequence, answer }) => {
      await withFinancialDatabase(async (harness) => {
        await grantHumanStop(harness, globalScope);
        const input = stopInput(human, globalScope, 'stop-key-1');
        await stop(harness, input);
        await resume(harness, globalScope, 'resume-key-1');
        await stop(harness, input);
        const lastLift = await resumeAnswer(harness, globalScope, 'resume-key-2');
        expect(lastLift.kind).toBe('resumed');
        const waiting = await pendingAction(harness);
        await damageStopFacts(
          harness,
          `UPDATE ${restrictionsTable} SET sequence = ? WHERE sequence = ?`,
          [sequence, lift === 'first' ? 2 : 4],
        );
        const before = await durableState(harness);

        const again = await attemptStop(harness, input);
        const atOtherScope = await attemptStop(
          harness,
          stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-1'),
        );

        expect(atOtherScope).toMatchObject(unreadableStop);
        if (answer === 'an error') {
          expect(again).toMatchObject(unreadableStop);
          expect(await durableState(harness)).toStrictEqual(before);
          return;
        }
        expect(again).toMatchObject({
          _tag: 'Success',
          success: {
            kind: 'stopped',
            replayed: false,
            cancelledActionIds: [],
            coversUnlistedActions: true,
          },
        });
        expect(await actionRecord(harness, waiting.record.id)).toMatchObject({
          state: 'awaiting_approval',
        });
        expect(await restrictionRows(harness)).toHaveLength(before.restrictions.length + 1);
      });
    },
  );

  it('fails and writes nothing when a used key finds a lifted stop because the index of resumes lacks the resume', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const input = stopInput(human, globalScope, 'stop-key-1');
      await stop(harness, input);
      await resume(harness, globalScope, 'resume-key-1');
      await pendingAction(harness);
      await hideFromIndex(harness, `${restrictionsTable}_resume`, 'AND sequence < 2');
      const before = await durableState(harness);

      expect(await attemptStop(harness, input)).toMatchObject(unreadableStop);

      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('reads the stops by their numbers, whatever order the table stores them in', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      await resume(harness, globalScope, 'resume-key-1');
      const again = await stop(harness, stopInput(human, globalScope, 'stop-key-2'));
      if (again.kind !== 'stopped') throw new Error(`expected a stop ${again.kind}`);
      await damageStopFacts(harness, `UPDATE ${restrictionsTable} SET rowid = 10 - sequence`, []);

      const listed = await harness.write((context) =>
        listActiveRestrictions(context, { access: harness.access }),
      );

      expect(listed.map(({ id }) => id)).toStrictEqual([again.restriction.id]);
    });
  });

  it('lists a stop in force and denies a proposal under it although the index of scopes lacks it', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await grantHumanStop(harness, globalScope);
      const stopped = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);
      await hideFromIndex(harness, `${restrictionsTable}_scope`, 'WHERE sequence < 1');

      const listed = await harness.write((context) =>
        listActiveRestrictions(context, { access: harness.access }),
      );
      const denied = await propose(harness, agent, 'proposal-key-1');

      expect(listed.map(({ id }) => id)).toStrictEqual([stopped.restriction.id]);
      expect(denied.record).toMatchObject({ state: 'denied', terminalCause: 'emergency_stop' });
    });
  });

  it('returns idempotency-mismatch and writes nothing when a key is reused for another scope', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      await pendingAction(harness);
      const before = await durableState(harness);

      const result = await stop(
        harness,
        stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-1'),
      );

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('returns idempotency-mismatch and writes nothing when a key is reused for another scope after a human lifted a stop at either scope', async () => {
    await withFinancialDatabase(async (harness) => {
      const lifted: EmergencyScope = { kind: 'connector', bindingId: venueA };
      const neverLifted: EmergencyScope = { kind: 'connector', bindingId: venueB };
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, lifted, 'stop-key-0'));
      await resume(harness, lifted, 'resume-key-0');
      await stop(harness, stopInput(human, lifted, 'stop-key-1'));
      await stop(harness, stopInput(human, neverLifted, 'stop-key-2'));
      await pendingAction(harness);
      const before = await durableState(harness);

      const reusedFromLifted = await stop(harness, stopInput(human, neverLifted, 'stop-key-1'));
      const reusedAtLifted = await stop(harness, stopInput(human, lifted, 'stop-key-2'));

      expect([reusedFromLifted, reusedAtLifted]).toStrictEqual([
        { kind: 'rejected', reason: 'idempotency-mismatch' },
        { kind: 'rejected', reason: 'idempotency-mismatch' },
      ]);
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('records a new stop when the key was never used at another scope, though another scope holds a stop whose plain key equals this key bound to a lift elsewhere', async () => {
    await withFinancialDatabase(async (harness) => {
      const liftedElsewhere: EmergencyScope = { kind: 'connector', bindingId: venueA };
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, liftedElsewhere, 'stop-key-0'));
      await resume(harness, liftedElsewhere, 'resume-key-0');
      const lift = (await restrictionRows(harness)).find((row) => row['event'] === 'resume');
      await stop(
        harness,
        stopInput(
          human,
          { kind: 'connector', bindingId: venueB },
          canonicalJsonSha256({ idempotencyKey: 'stop-key-1', resumedBy: lift?.['id'] }),
        ),
      );

      const result = await stop(
        harness,
        stopInput(human, { kind: 'workspace', workspaceId: 'workspace-beta' }, 'stop-key-1'),
      );

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: { scopeKey: 'workspace:workspace-beta' },
        replayed: false,
      });
    });
  });

  it('records a new stop when another agent reuses a key that an agent used at its own scope after a human lifted it', async () => {
    await withFinancialDatabase(async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      await seedAgentInWorkspace(harness, 'agent-2', 'default');
      await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-0'));
      await resume(harness, selfScope('agent-1'), 'resume-key-0');
      await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1'));

      const results = await Promise.all(
        ['stop-key-0', 'stop-key-1'].map((key) =>
          stop(harness, stopInput(otherAgent, selfScope('agent-2'), key)),
        ),
      );

      expect(results).toMatchObject([
        { kind: 'stopped', restriction: { scopeKey: 'self:agent:agent-2' } },
        { kind: 'stopped', restriction: { scopeKey: 'self:agent:agent-2' } },
      ]);
    });
  });

  it('records a new stop when a human in another workspace reuses a key used at another scope after a human lifted it', async () => {
    await withFinancialDatabase(async (harness) => {
      const lifted: EmergencyScope = { kind: 'connector', bindingId: venueA };
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, lifted, 'stop-key-0'));
      await resume(harness, lifted, 'resume-key-0');
      await stop(harness, stopInput(human, lifted, 'stop-key-1'));

      const result = await stop(
        harness,
        stopInput(
          { ...human, workspaceId: 'workspace-beta' },
          { kind: 'connector', bindingId: venueB },
          'stop-key-1',
        ),
      );

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: { scopeKey: `connector:${venueB}` },
        replayed: false,
      });
    });
  });

  it('fails and writes nothing when a repeated stop finds a recorded stop whose stored intent does not match its scope', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      await harness.execute('DROP TRIGGER stendar_authority_emergency_restrictions_kept_update');
      await harness.execute(
        `UPDATE stendar_authority_emergency_restrictions SET intent_digest = ? WHERE event = 'stop'`,
        ['e'.repeat(64)],
      );
      const before = await durableState(harness);

      const result = await attemptStop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(result).toMatchObject(unreadableStop);
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('returns idempotency-mismatch and writes nothing when a key is repeated for the same scope under a changed operation contract digest', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      await pendingAction(harness);
      const before = await durableState(harness);

      const result = await stop(harness, {
        ...stopInput(human, globalScope, 'stop-key-1'),
        operationContractDigest: 'f'.repeat(64),
      });

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('fails a self stop with a storage error and writes no restriction, cancellation, or audit record when the identity lookup fails', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await pendingAction(harness);
      await harness.execute(
        'ALTER TABLE stendar_identity_non_human_principals RENAME TO unavailable_principals',
      );
      const before = await durableState(harness);

      const result = await attemptStop(harness, stopInput(human, selfScope('agent-1'), 'k-1'));

      if (result._tag !== 'Failure') throw new Error('expected the stop to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });
});

type ReplayChange = 'stop' | 'resume';
type ReplayCall = { change: ReplayChange; binding: string; key: string };
type ReplayAnswer = 'stopped' | 'resumed' | 'not_stopped' | 'rejected' | 'idempotency_conflict';

interface ReplayModel {
  readonly events: Map<string, ReplayChange[]>;
  readonly lastResume: Map<string, number>;
  readonly stopScopes: Map<string, string>;
  readonly stopKeys: Set<string>;
  readonly resumeKeys: Map<string, string>;
}

const emptyReplayModel = (): ReplayModel => ({
  events: new Map(),
  lastResume: new Map(),
  stopScopes: new Map(),
  stopKeys: new Set(),
  resumeKeys: new Map(),
});

const modelStopped = (model: ReplayModel, scope: string): boolean =>
  model.events.get(scope)?.at(-1) === 'stop';

const modelRecord = (model: ReplayModel, scope: string, change: ReplayChange): void => {
  const events = model.events.get(scope) ?? [];
  events.push(change);
  model.events.set(scope, events);
};

const modelCall = (
  model: ReplayModel,
  call: { readonly change: ReplayChange; readonly scope: string; readonly key: string },
): { readonly answer: ReplayAnswer; readonly writes: boolean } => {
  const { change, scope, key } = call;
  if (change === 'stop') {
    const keyScope = model.stopScopes.get(key);
    if (keyScope !== undefined && keyScope !== scope) return { answer: 'rejected', writes: false };
    const resumed = model.lastResume.get(scope);
    const bound = resumed === undefined ? key : `${key} after resume ${String(resumed)}`;
    if (model.stopKeys.has(bound)) return { answer: 'stopped', writes: false };
    model.stopScopes.set(key, scope);
    model.stopKeys.add(bound);
    modelRecord(model, scope, 'stop');
    return { answer: 'stopped', writes: true };
  }
  const boundScope = model.resumeKeys.get(key);
  if (boundScope !== undefined) {
    return {
      answer:
        boundScope === scope && !modelStopped(model, scope) ? 'resumed' : 'idempotency_conflict',
      writes: false,
    };
  }
  if (!modelStopped(model, scope)) return { answer: 'not_stopped', writes: false };
  modelRecord(model, scope, 'resume');
  model.resumeKeys.set(key, scope);
  model.lastResume.set(scope, model.resumeKeys.size);
  return { answer: 'resumed', writes: true };
};

describe('emergency stop audit records', () => {
  const stopRoutes = [
    ['a human stops everything', stopAs(human, globalScope)],
    ['an agent stops itself', stopAs(agent, selfScope('agent-1'))],
    ['a paired phone stops everything', stopFromPhone],
  ] as const;

  it.each(stopRoutes)(
    '%s, and every action the stop cancels has its own audit record that names the stop',
    async (_route, send) => {
      await withFinancialDatabase(async (harness) => {
        await grantHumanStop(harness, globalScope);
        await seedAgentInWorkspace(harness, 'agent-1', 'default');
        await pairPhone(harness);
        const waiting = await waitingActions(harness, 2_000);

        const result = await send(harness);

        if (result.kind !== 'stopped') throw new Error(`expected a stop ${result.kind}`);
        expect(result.cancelledActionIds).toStrictEqual(newestFirst(waiting).slice(0, 100));
        expect(result.coversUnlistedActions).toBe(true);
        const { endHeldWork } = makeStoppedWork(dependencies(harness));
        for (let round = 0; round < 19; round += 1) await Effect.runPromise(endHeldWork);
        expect(
          await harness.query(
            'SELECT state, terminal_cause, COUNT(*) AS actions FROM stendar_actions_records GROUP BY state, terminal_cause',
          ),
        ).toStrictEqual([
          { state: 'cancelled', terminal_cause: 'emergency_stop', actions: waiting.length },
        ]);
        expect((await restrictionRows(harness)).map((row) => row.id)).toStrictEqual([
          result.restriction.id,
        ]);
        expect(await stopAudits(harness)).toHaveLength(1);
        expect(await endedAudits(harness)).toStrictEqual(
          sortedIds(waiting).map((actionId) => endedByStop(actionId, result.restriction.id)),
        );
      });
    },
    60_000,
  );

  it('ends the work of a stopped connector, and no other work', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const covered = await waitingActions(harness, 60);
      const others = [];
      for (let index = 0; index < 60; index += 1) {
        others.push(await pendingAction(harness, { bindingId: venueB }));
      }

      const result = await stop(
        harness,
        stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-1'),
      );

      if (result.kind !== 'stopped') throw new Error(`expected a stop ${result.kind}`);
      expect(result.cancelledActionIds).toStrictEqual(newestFirst(covered));
      expect(await endedAudits(harness)).toStrictEqual(
        sortedIds(covered).map((actionId) => endedByStop(actionId, result.restriction.id)),
      );
      expect(
        await harness.query(
          "SELECT id FROM stendar_actions_records WHERE state = 'awaiting_approval' ORDER BY id",
        ),
      ).toStrictEqual(sortedIds(others).map((id) => ({ id })));
    });
  });

  it('keeps no plan in memory after it has read it, in the answer to the stop and in the round after it', async () => {
    await withFinancialDatabase(async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      const covered = await waitingActions(harness, 160);
      const others = [];
      for (let index = 0; index < 60; index += 1) {
        others.push(await pendingAction(harness, { principal: otherAgent }));
      }
      const planCharacters = 200_000;
      await harness.execute('UPDATE stendar_actions_plans SET preview_json = ?', [
        JSON.stringify({ summary: 'é'.repeat(planCharacters) }),
      ]);
      const { access } = harness;
      const heapAtEachRead: number[] = [];
      const measured: ReturnType<typeof dependencies> = {
        ...dependencies(harness),
        access: {
          ...access,
          queryRows: (context, sql, parameters) => {
            if (sql.includes('FROM stendar_actions_plans')) heapAtEachRead.push(liveHeapBytes());
            return access.queryRows(context, sql, parameters);
          },
        },
      };
      const heapBefore = liveHeapBytes();

      const result = await Effect.runPromise(
        makeEmergencyStop(measured).emergencyStop(
          stopInput(agent, selfScope('agent-1'), 'stop-key-1'),
        ),
      );
      const { endHeldWork } = makeStoppedWork(measured);
      await Effect.runPromise(endHeldWork);
      await Effect.runPromise(endHeldWork);

      if (result.kind !== 'stopped') throw new Error(`expected a stop ${result.kind}`);
      expect(result.cancelledActionIds).toStrictEqual(newestFirst(covered).slice(0, 100));
      expect(await endedAudits(harness)).toStrictEqual(
        sortedIds(covered).map((actionId) => endedByStop(actionId, result.restriction.id)),
      );
      expect(
        await harness.query(
          "SELECT id FROM stendar_actions_records WHERE state = 'awaiting_approval' ORDER BY id",
        ),
      ).toStrictEqual(sortedIds(others).map((id) => ({ id })));
      expect(heapAtEachRead).toHaveLength(covered.length);
      expect(Math.max(...heapAtEachRead) - heapBefore).toBeLessThan(10 * planCharacters);
    });
  }, 60_000);
});

describe('emergency stop and resume replays', () => {
  it('answers every stop and resume as a reference model that replays a reused resume key while its scope is not stopped now does, holds the stops the model holds, and writes only when the model records an event, over any order of stops and resumes with fresh and reused keys', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await grantHumanResume(harness, globalScope);
      let run = 0;
      const call = fc.record({
        change: fc.constantFrom<ReplayChange>('stop', 'resume'),
        binding: fc.constantFrom('a', 'b'),
        key: fc.constantFrom('k0', 'k1'),
      });
      await fc.assert(
        fc.asyncProperty(
          fc.array(call, { minLength: 1, maxLength: 10, size: 'max' }),
          async (calls) => {
            run += 1;
            const model = emptyReplayModel();
            const bindingIds = ['a', 'b'].map((binding) => `run-${run}-binding-${binding}`);
            for (const { change, binding, key } of calls) {
              const bindingId = `run-${run}-binding-${binding}`;
              const scope: EmergencyScope = { kind: 'connector', bindingId };
              const idempotencyKey = `run-${run}-${key}`;
              const before = await restrictionRows(harness);
              const answer =
                change === 'stop'
                  ? (await stop(harness, stopInput(human, scope, idempotencyKey))).kind
                  : (await resumeAnswer(harness, scope, idempotencyKey)).kind;
              const expected = modelCall(model, { change, scope: bindingId, key: idempotencyKey });
              const stopped = (
                await harness.write((context) =>
                  listActiveRestrictions(context, { access: harness.access }),
                )
              ).flatMap((restriction) =>
                restriction.scope.kind === 'connector' ? [restriction.scope.bindingId] : [],
              );

              expect(answer).toBe(expected.answer);
              const after = await restrictionRows(harness);
              expect(after.length - before.length).toBe(expected.writes ? 1 : 0);
              if (!expected.writes) expect(after).toStrictEqual(before);
              expect(bindingIds.filter((id) => stopped.includes(id))).toStrictEqual(
                bindingIds.filter((id) => modelStopped(model, id)),
              );
            }
          },
        ),
        {
          ...propertyRunParameters(process.env.STENDAR_PROPERTY_SEED, { seeded: 60, random: 300 }),
          examples: [
            ...[2, 3, 4].map((lifts): [ReplayCall[]] => {
              const history: ReplayCall[] = [];
              for (let index = 0; index < lifts; index++) {
                history.push({ change: 'stop', binding: 'a', key: `stop-${index}` });
                history.push({ change: 'resume', binding: 'a', key: `lift-${index}` });
              }
              return [
                [
                  ...history,
                  { change: 'stop', binding: 'b', key: 'stop-1' },
                  { change: 'stop', binding: 'a', key: 'stop-1' },
                  { change: 'stop', binding: 'a', key: 'stop-1' },
                ],
              ];
            }),
            [
              [
                { change: 'stop', binding: 'a', key: 'k0' },
                { change: 'resume', binding: 'a', key: 'k1' },
                { change: 'stop', binding: 'a', key: 'k0' },
                { change: 'resume', binding: 'a', key: 'k1' },
              ],
            ],
            [
              [
                { change: 'stop', binding: 'a', key: 'k0' },
                { change: 'resume', binding: 'a', key: 'k0' },
                { change: 'stop', binding: 'a', key: 'k1' },
                { change: 'stop', binding: 'b', key: 'k1' },
              ],
            ],
          ],
        },
      );
    });
  }, 120_000);
});
