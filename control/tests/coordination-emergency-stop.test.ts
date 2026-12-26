import { Effect } from 'effect';
import * as fc from 'fast-check';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { transitionAction, type ActionRow } from '@stendar/control/actions/assembly';
import {
  listActiveStops,
  revokeEmergencyGrants,
  stopHolding,
} from '@stendar/control/authority/emergency/assembly';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { makeCancellation } from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import {
  makeEmergencyStop,
  type EmergencyStopInput,
  type EmergencyStopResult,
} from '@stendar/control/coordination/emergency-stop';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import { newStopNeededText } from '@stendar/control/contracts/emergency-answers';
import { StorageTransactionError, type TransactionContext } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  readableOnly,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { ownerGrant } from './support/owner-decision.js';
import type { AlterableTestDatabase } from './support/sqlite-test-database.js';
import { matching } from '../../tests/matchers.js';
import { propertyRunParameters } from '../../sdk/core/tests/support/property-runs.js';

import {
  iso,
  day,
  workerInstance,
  venueA,
  venueB,
  operationContractDigest,
  globalScope,
  agentPrincipal,
  agent,
  otherAgent,
  human,
  selfScope,
  dependencies,
  stopInput,
  stop,
  attemptStop,
  acceptanceDependencies,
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
      "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'action.execution.ended' ORDER BY json_extract(evidence_json, '$.actionId')",
    )
  ).map((row) => {
    const { stendarAttribution, ...evidence } = z
      .record(z.string(), z.unknown())
      .parse(auditEvidence(row));
    expect(stendarAttribution).toStrictEqual({ actorId: 'kernel', subjectCredentialIds: [] });
    return evidence;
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

      const expectedIds = sortedIds([routed, scheduled]);
      if (result.kind !== 'stopped') throw new Error(`expected a stop ${result.kind}`);
      expect(result.replayed).toBe(false);
      expect(result.cancelledActionIds).toStrictEqual(expectedIds);
      expect(await restrictionRows(harness)).toMatchObject([
        {
          id: result.restriction.id,
          event: 'stop',
          scope_key: 'global',
          actor_kind: 'human',
          actor_id: 'human-1',
          authority_source: 'emergency_grant',
          recorded_at: iso(financialStart),
        },
      ]);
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
        expectedIds.map((actionId) => ({
          actionId,
          state: 'cancelled',
          terminalCause: 'emergency_stop',
          restrictionId: result.restriction.id,
          executionPosture: 'verification_fixture',
        })),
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
        restriction: { scopeKey: 'self:agent:agent-1' },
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

  it('replays a repeated key as the recorded restriction with replayed true and null cancelled IDs and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await pendingAction(harness);
      const input = stopInput(human, globalScope, 'stop-key-1');
      const first = await stop(harness, input);
      if (first.kind !== 'stopped') throw new Error(`expected a stop ${first.kind}`);
      const written = await durableState(harness);

      const replay = await stop(harness, input);

      expect(replay).toStrictEqual({
        kind: 'stopped',
        restriction: first.restriction,
        cancelledActionIds: null,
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
        replayed: true,
      });
      expect(await durableState(harness)).toStrictEqual(written);
    });
  });

  it('answers a repeated key from what holds its scope now, and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const first = stopInput(human, globalScope, 'stop-key-1');
      await stop(harness, first);
      await resume(harness, globalScope, 'resume-key-1');
      const lifted = await durableState(harness);

      expect(await stop(harness, first)).toStrictEqual({
        kind: 'needs_new_stop',
        scopeKey: 'global',
        reason: 'lifted',
      });
      expect(await durableState(harness)).toStrictEqual(lifted);

      const waiting = await pendingAction(harness);
      const later = await stop(harness, stopInput(human, globalScope, 'stop-key-2'));
      expect(later).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: [waiting.record.id],
        replayed: false,
      });
      const stopped = await durableState(harness);

      expect(await stop(harness, first)).toStrictEqual({
        ...later,
        cancelledActionIds: null,
        replayed: true,
      });
      expect(await durableState(harness)).toStrictEqual(stopped);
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

  it('answers a repeat from the stop it recorded, and writes nothing, when the contract version of the stop has changed since', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const first = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      if (first.kind !== 'stopped') throw new Error(`expected a stop ${first.kind}`);
      await pendingAction(harness);
      const before = await durableState(harness);

      const result = await stop(harness, {
        ...stopInput(human, globalScope, 'stop-key-1'),
        operationContractDigest: 'f'.repeat(64),
      });

      expect(result).toStrictEqual({
        kind: 'stopped',
        restriction: first.restriction,
        cancelledActionIds: null,
        replayed: true,
      });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('keeps the stop and its other cancellations when a storage fault hits one of two actions, and leaves that action unchanged', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const cancelled = await pendingAction(harness);
      const faulted = await pendingAction(harness);
      await harness.execute(
        `CREATE TRIGGER inject_storage_fault BEFORE UPDATE ON stendar_actions_records WHEN NEW.id = '${faulted.record.id}' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      const untouched = await actionRecord(harness, faulted.record.id);

      const result = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(result).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: null,
      });
      expect(await restrictionRows(harness)).toHaveLength(1);
      expect(await actionRecord(harness, cancelled.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'emergency_stop',
      });
      expect(await actionRecord(harness, faulted.record.id)).toStrictEqual(untouched);
      expect(await endedAudits(harness)).toMatchObject([{ actionId: cancelled.record.id }]);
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
type ReplayAnswer =
  | 'stopped'
  | 'resumed'
  | 'needs_new_stop'
  | 'not_stopped'
  | 'rejected'
  | 'idempotency_conflict';

interface ReplayModel {
  readonly events: Map<string, ReplayChange[]>;
  readonly stops: Map<string, string>;
  readonly resumeKeys: Map<string, string>;
}

const emptyReplayModel = (): ReplayModel => ({
  events: new Map(),
  stops: new Map(),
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
    const recorded = model.stops.get(key);
    if (recorded !== undefined) {
      if (recorded !== scope) return { answer: 'rejected', writes: false };
      return { answer: modelStopped(model, scope) ? 'stopped' : 'needs_new_stop', writes: false };
    }
    model.stops.set(key, scope);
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
  return { answer: 'resumed', writes: true };
};

describe('emergency stop and resume replays', () => {
  it('answers every stop and resume as a reference model that only reads for a reused key does, holds the stops the model holds, and writes only when the model records an event, over any order of stops and resumes with fresh and reused keys', async () => {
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
                await harness.write(
                  (context) => listActiveStops(context, { access: harness.access }).restrictions,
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

describe('work held by a stop', () => {
  const stopRoutes = [
    ['a human stops everything', human, globalScope],
    ['a human stops one connector', human, { kind: 'connector', bindingId: venueA }],
    ['an agent stops itself', agent, selfScope('agent-1')],
  ] as const;

  const withWaitingWork = (
    count: number,
    run: (
      harness: FinancialHarness<AlterableTestDatabase>,
      waiting: readonly ActionRow[],
    ) => Promise<void>,
  ) =>
    withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await grantHumanResume(harness, globalScope);
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      const waiting: ActionRow[] = [];
      for (let index = 0; index < count; index += 1) waiting.push(await pendingAction(harness));
      await run(
        harness,
        waiting.toSorted((left, right) => (left.record.id < right.record.id ? -1 : 1)),
      );
    });

  const actionStates = async (harness: FinancialHarness) =>
    (await harness.query('SELECT state FROM stendar_actions_records ORDER BY id')).map(
      (row) => row['state'],
    );

  const storageFailure = () =>
    new StorageTransactionError({ kind: 'operation-failed', cause: new Error('write refused') });

  const withWrites = (harness: FinancialHarness, allowed: number) => {
    let left = allowed;
    const resource: FinancialHarness['resource'] = {
      ...harness.resource,
      write: (operation) => {
        left -= 1;
        return left < 0 ? Effect.fail(storageFailure()) : harness.resource.write(operation);
      },
    };
    return { ...dependencies(harness), resource };
  };

  const interruptedStop = async (
    harness: FinancialHarness,
    input = stopInput(human, globalScope, 'stop-key-1'),
  ) => {
    const stopped = await Effect.runPromise(
      makeEmergencyStop(withWrites(harness, 1)).emergencyStop(input),
    );
    if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);
    return stopped;
  };

  const stopWithStepAfterWrite = (
    harness: FinancialHarness,
    input: EmergencyStopInput,
    { write, step }: { readonly write: number; readonly step: () => Promise<unknown> },
  ) => {
    let writes = 0;
    const resource: FinancialHarness['resource'] = {
      ...harness.resource,
      write: (operation) =>
        Effect.tap(harness.resource.write(operation), () => {
          writes += 1;
          return writes === write ? Effect.promise(step) : Effect.void;
        }),
    };
    return Effect.runPromise(
      makeEmergencyStop({ ...dependencies(harness), resource }).emergencyStop(input),
    );
  };

  const cancelledIds = (result: EmergencyStopResult) => {
    if (result.kind !== 'stopped' || result.cancelledActionIds === null) {
      throw new Error('expected a stop that says what it cancelled');
    }
    return result.cancelledActionIds.toSorted();
  };

  const stopIdOf = (result: EmergencyStopResult | undefined) =>
    result?.kind === 'stopped' ? result.restriction.id : null;

  const auditedIds = async (harness: FinancialHarness, result: EmergencyStopResult) => {
    if (result.kind !== 'stopped') throw new Error(`expected a stop ${result.kind}`);
    return z
      .array(z.object({ actionId: z.string(), restrictionId: z.string() }))
      .parse(await endedAudits(harness))
      .filter(({ restrictionId }) => restrictionId === result.restriction.id)
      .map(({ actionId }) => actionId)
      .toSorted();
  };

  const resumeWork = (harness: FinancialHarness, scope: EmergencyScope = globalScope) =>
    Effect.runPromise(
      makeFinancialAuthorityPrograms(dependencies(harness)).resumeScope({
        principal: human,
        scope,
        idempotencyKey: 'resume-key-1',
        callerRequestId: 'caller-resume-key-1',
        operationContractDigest,
        grant: ownerGrant(enrolledHuman, 'authority.emergency.resume'),
      }),
    );

  const activeScopes = async (harness: FinancialHarness) =>
    (
      await harness.write(
        (context) => listActiveStops(context, { access: harness.access }).restrictions,
      )
    ).map((restriction) => restriction.scopeKey);

  it.each(stopRoutes)(
    'cancels every waiting action when %s, with an audit record for each',
    async (_route, principal, scope) => {
      await withWaitingWork(1_000, async (harness, waiting) => {
        const stopped = await stop(harness, stopInput(principal, scope, 'stop-key-1'));

        expect(stopped).toMatchObject({
          kind: 'stopped',
          cancelledActionIds: waiting.map((action) => action.record.id),
        });
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
        const [stopAudit, ...others] = await stopAudits(harness);
        expect(others).toStrictEqual([]);
        const { restrictionId } = z
          .object({ restrictionId: z.string() })
          .parse(auditEvidence(stopAudit));
        expect(await endedAudits(harness)).toMatchObject(
          waiting.map((action) => ({ actionId: action.record.id, restrictionId })),
        );
      });
    },
    60_000,
  );

  it.each(stopRoutes)(
    'resumes at once after an interrupted stop when %s, and ends the work it left without ever starting it',
    async (_route, principal, scope) => {
      await withWaitingWork(3, async (harness, waiting) => {
        const request = stopInput(principal, scope, 'stop-key-1');
        const stopped = await interruptedStop(harness, request);

        expect(stopped.cancelledActionIds).toBeNull();
        const written = await durableState(harness);
        expect(await stop(harness, request)).toStrictEqual({
          kind: 'stopped',
          restriction: stopped.restriction,
          cancelledActionIds: null,
          replayed: true,
        });
        expect(await durableState(harness)).toStrictEqual(written);

        expect(await resumeWork(harness, scope)).toMatchObject({ kind: 'resumed' });
        expect(await activeScopes(harness)).toStrictEqual([]);
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['awaiting_approval']));

        const { endStoppedWork } = makeEmergencyStop(dependencies(harness));
        await Effect.runPromise(endStoppedWork);
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
        expect(await auditedIds(harness, stopped)).toStrictEqual(sortedIds(waiting));
        const tidied = await durableState(harness);
        await Effect.runPromise(endStoppedWork);
        expect(await durableState(harness)).toStrictEqual(tidied);
      });
    },
  );

  it('answers other requests between one cancellation and the next', async () => {
    await withWaitingWork(20, async (harness, waiting) => {
      await interruptedStop(harness, stopInput(human, globalScope, 'stop-key-1'));
      const requests = 5;

      const cancelling = Effect.runPromise(makeEmergencyStop(dependencies(harness)).endStoppedWork);
      const waitingAt: number[] = [];
      for (let request = 0; request < requests; request += 1) {
        const states = await Effect.runPromise(
          harness.resource.read((context) =>
            Effect.sync(() =>
              harness.access.queryRows(
                context,
                "SELECT id FROM stendar_actions_records WHERE state = 'awaiting_approval'",
              ),
            ),
          ),
        );
        waitingAt.push(states.length);
      }
      await cancelling;

      expect(waitingAt).toHaveLength(requests);
      expect(Math.min(...waitingAt)).toBeGreaterThan(waiting.length - 2 * requests);
      expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
    });
  });

  const afterEachRead = (
    harness: FinancialHarness,
    step: (read: number) => Promise<unknown>,
  ): FinancialHarness['resource'] => {
    let reads = 0;
    return {
      ...harness.resource,
      read: (operation) =>
        Effect.tap(harness.resource.read(operation), () => {
          reads += 1;
          return Effect.promise(() => step(reads));
        }),
    };
  };

  const waitingInBothStates = async (harness: FinancialHarness, pairs: number) => {
    const grant = await createStandingGrant(harness);
    const waiting: ActionRow[] = [];
    for (let pair = 0; pair < pairs; pair += 1) {
      waiting.push(await pendingAction(harness), await scheduledAction(harness, grant));
    }
    return waiting;
  };

  it('reads a bounded part of the waiting work, and each scope once, in every step of the cleanup', async () => {
    await withWaitingWork(250, async (harness, waiting) => {
      const scopes = 20;
      for (let index = 0; index < scopes; index += 1) {
        await stop(
          harness,
          stopInput(
            human,
            { kind: 'connector', bindingId: `other-${String(index)}` },
            `other-key-${String(index)}`,
          ),
        );
      }
      const rowsRead = new Map<TransactionContext, number>();
      const access: FinancialHarness['access'] = {
        ...harness.access,
        queryRows: (context, sql, parameters) => {
          const rows = harness.access.queryRows(context, sql, parameters);
          rowsRead.set(context, (rowsRead.get(context) ?? 0) + rows.length);
          return rows;
        },
      };

      await Effect.runPromise(
        makeEmergencyStop({ ...dependencies(harness), access }).endStoppedWork,
      );

      const steps = [...rowsRead.values()];
      expect(Math.max(...steps)).toBe(100 + scopes);
      expect(steps.reduce((total, rows) => total + rows - scopes, 0)).toBe(waiting.length);
      expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['awaiting_approval']));
    });
  });

  it.each([
    ['cancels all of it', venueA, 'cancelled'],
    ['cancels none of it', venueB, 'awaiting_approval'],
  ])(
    'records another stop between two reads of the waiting work when it %s',
    async (_name, bindingId, left) => {
      await withWaitingWork(500, async (harness, waiting) => {
        await interruptedStop(
          harness,
          stopInput(human, { kind: 'connector', bindingId }, 'stop-key-1'),
        );
        let reads = 0;
        const recordAnotherStop = async () => {
          let recordedAfter = Number.POSITIVE_INFINITY;
          const { write } = harness.resource;
          const answer = await Effect.runPromise(
            makeEmergencyStop({
              ...dependencies(harness),
              resource: {
                ...harness.resource,
                write: (operation) =>
                  Effect.tap(write(operation), () =>
                    Effect.sync(() => {
                      recordedAfter = Math.min(recordedAfter, reads);
                    }),
                  ),
              },
            }).emergencyStop(
              stopInput(human, { kind: 'connector', bindingId: 'other' }, 'stop-key-2'),
            ),
          );
          return { recordedAfter, answer };
        };
        const others: ReturnType<typeof recordAnotherStop>[] = [];
        const resource = afterEachRead(harness, async (read) => {
          reads = read;
          if (read === 1) others.push(recordAnotherStop());
        });

        await Effect.runPromise(
          makeEmergencyStop({ ...dependencies(harness), resource }).endStoppedWork,
        );

        expect(reads).toBe(6);
        const [other] = await Promise.all(others);
        expect(other?.recordedAfter).toBeGreaterThanOrEqual(1);
        expect(other?.recordedAfter).toBeLessThan(reads);
        expect(other?.answer).toMatchObject({ kind: 'stopped', replayed: false });
        const stopId = other?.answer.kind === 'stopped' ? stopIdOf(other.answer) : null;
        expect(
          await harness.query(
            'SELECT scope_key, event FROM stendar_authority_emergency_restrictions WHERE id = ?',
            [stopId],
          ),
        ).toEqual([{ scope_key: 'connector:other', event: 'stop' }]);
        expect(
          await harness.query(
            "SELECT COUNT(*) AS count FROM stendar_audit_records WHERE event_type = 'authority.emergency.stopped' AND instr(evidence_json, ?) > 0",
            [stopId],
          ),
        ).toEqual([{ count: 1 }]);
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set([left]));
        expect(waiting).toHaveLength(500);
      });
    },
    60_000,
  );

  it.each([99, 100, 101])(
    'cancels %i approved and as many unapproved actions, whatever order they were accepted in',
    async (pairs) => {
      await withWaitingWork(0, async (harness) => {
        const waiting = await waitingInBothStates(harness, pairs);

        const stopped = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

        expect(cancelledIds(stopped)).toStrictEqual(sortedIds(waiting));
        expect(await auditedIds(harness, stopped)).toStrictEqual(sortedIds(waiting));
      });
    },
  );

  it('ends its pass over the waiting work while other work keeps arriving', async () => {
    await withWaitingWork(150, async (harness, waiting) => {
      const arrived: ActionRow[] = [];
      const resource = afterEachRead(harness, async () => {
        for (let index = 0; index < 100; index += 1) {
          arrived.push(await pendingAction(harness, { bindingId: venueB }));
        }
      });

      const stopped = await Effect.runPromise(
        makeEmergencyStop({ ...dependencies(harness), resource }).emergencyStop(
          stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-1'),
        ),
      );

      expect(cancelledIds(stopped)).toStrictEqual(sortedIds(waiting));
      for (const { record } of arrived) {
        expect(await actionRecord(harness, record.id)).toMatchObject({
          state: 'awaiting_approval',
        });
      }
    });
  });

  it('says that the number is unknown when a later part of the waiting work cannot be read, and cancels the rest in the next pass', async () => {
    await withWaitingWork(150, async (harness, waiting) => {
      const { read } = harness.resource;
      let reads = 0;
      const resource: FinancialHarness['resource'] = {
        ...harness.resource,
        read: (operation) => {
          reads += 1;
          return reads === 2 ? Effect.fail(storageFailure()) : read(operation);
        },
      };

      const stopped = await Effect.runPromise(
        makeEmergencyStop({ ...dependencies(harness), resource }).emergencyStop(
          stopInput(human, globalScope, 'stop-key-1'),
        ),
      );

      expect(stopped).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
      expect(await auditedIds(harness, stopped)).toHaveLength(100);
      expect(await resumeWork(harness)).toMatchObject({ kind: 'resumed' });
      await Effect.runPromise(makeEmergencyStop(dependencies(harness)).endStoppedWork);
      expect(await auditedIds(harness, stopped)).toStrictEqual(sortedIds(waiting));
    });
  });

  it('cancels each action once when two stops go through more work than one step reads', async () => {
    await withWaitingWork(250, async (harness, waiting) => {
      const answers = await Promise.all(
        ['stop-key-1', 'stop-key-2'].map((key) =>
          stop(harness, stopInput(human, globalScope, key)),
        ),
      );

      expect(answers.flatMap(cancelledIds).toSorted()).toStrictEqual(sortedIds(waiting));
      expect(await endedAudits(harness)).toHaveLength(waiting.length);
    });
  });

  it('starts nothing between a stop and the cancellations it could not finish', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const fence = await startWorker(harness);
      const grant = await createStandingGrant(harness);
      const claimed = await scheduledAction(harness, grant);
      const claim = await claimScheduled(harness, fence, claimed);
      const scheduled = await scheduledAction(harness, grant);

      await interruptedStop(harness);

      expect(await actionStates(harness)).toStrictEqual(['scheduled', 'scheduled']);
      const ended = {
        kind: 'ended',
        action: { record: { state: 'cancelled', terminalCause: 'emergency_stop' } },
      };
      expect(
        await Effect.runPromise(
          makeCommitment(dependencies(harness)).commitAttempt({
            actionId: claimed.record.id,
            claim,
            bindingId: venueA,
          }),
        ),
      ).toMatchObject(ended);
      expect(
        await Effect.runPromise(
          makeExecutionStart(acceptanceDependencies(harness)).startExecution({
            actionId: scheduled.record.id,
            ...fence,
            instanceId: workerInstance,
          }),
        ),
      ).toMatchObject(ended);
      expect(await attemptRows(harness, claimed.record.id)).toStrictEqual([]);
    });
  });

  it('cancels the rest when a human stops one connector, says that the number is unknown while the connector of an action cannot be read, and leaves that action for a person to cancel', async () => {
    const scope: EmergencyScope = { kind: 'connector', bindingId: venueA };
    await withWaitingWork(2, async (harness, waiting) => {
      const fence = await startWorker(harness);
      const held = await scheduledAction(harness, await createStandingGrant(harness));
      const claim = await claimScheduled(harness, fence, held);
      await harness.execute(
        "UPDATE stendar_actions_plans SET effect_facts_json = json_remove(effect_facts_json, '$.bindingId') WHERE id = ?",
        [String(held.record.planId)],
      );
      const heldRecords = async () => [
        await actionRecord(harness, held.record.id),
        await activeReservations(harness, held.record.id),
        await claimStatuses(harness, held.record.id),
      ];
      const before = await heldRecords();

      const stopped = await stop(harness, stopInput(human, scope, 'stop-key-1'));
      expect(stopped).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
      expect(await auditedIds(harness, stopped)).toStrictEqual(sortedIds(waiting));
      expect(await heldRecords()).toStrictEqual(before);
      for (const { record } of waiting) {
        expect(await actionRecord(harness, record.id)).toMatchObject({ state: 'cancelled' });
      }
      expect(await resumeWork(harness, scope)).toMatchObject({ kind: 'resumed' });
      await expect(commitAttempt(harness, held, claim)).rejects.toThrow();
      expect(await attemptRows(harness, held.record.id)).toStrictEqual([]);

      await Effect.runPromise(
        makeCancellation(dependencies(harness)).requestCancellation({
          principal: human,
          actionId: held.record.id,
          idempotencyKey: 'cancel-key-1',
          callerRequestId: 'caller-cancel-key-1',
          operationContractDigest,
        }),
      );
      expect(await actionRecord(harness, held.record.id)).toMatchObject({ state: 'cancelled' });
    });
  });

  it.each(stopRoutes)(
    'counts what the stop cancelled itself, and names the stop on what the worker ended, when %s',
    async (_route, principal, scope) => {
      await withWaitingWork(2, async (harness, waiting) => {
        const fence = await startWorker(harness);
        const scheduled = await scheduledAction(harness, await createStandingGrant(harness));

        const stopped = await stopWithStepAfterWrite(
          harness,
          stopInput(principal, scope, 'stop-key-1'),
          {
            write: 1,
            step: () =>
              Effect.runPromise(
                makeExecutionStart(acceptanceDependencies(harness)).startExecution({
                  actionId: scheduled.record.id,
                  ...fence,
                  instanceId: workerInstance,
                }),
              ),
          },
        );

        expect(cancelledIds(stopped)).toStrictEqual(sortedIds(waiting));
        expect(await auditedIds(harness, stopped)).toStrictEqual(
          sortedIds([...waiting, scheduled]),
        );
      });
    },
  );

  it.each([1, 2, 3])(
    'cancels each action once, and names the stop in force in both answers, when a second stop comes after write %i of the first',
    async (write) => {
      await withWaitingWork(4, async (harness, waiting) => {
        const second: EmergencyStopResult[] = [];
        const first = await stopWithStepAfterWrite(
          harness,
          stopInput(human, globalScope, 'stop-key-1'),
          {
            write,
            step: async () => {
              second.push(await stop(harness, stopInput(human, globalScope, 'stop-key-2')));
            },
          },
        );

        const answers = [first, ...second];
        expect(answers).toHaveLength(2);
        expect(answers.map(stopIdOf)).toStrictEqual([stopIdOf(second[0]), stopIdOf(second[0])]);
        expect(answers.flatMap(cancelledIds).toSorted()).toStrictEqual(sortedIds(waiting));
        expect(cancelledIds(first)).toHaveLength(write - 1);
        expect(await endedAudits(harness)).toHaveLength(waiting.length);
      });
    },
  );

  it('leaves work proposed after a resume alone when a stop goes on cancelling, and says that the stop was lifted', async () => {
    await withWaitingWork(0, async (harness) => {
      const proposed: ActionRow[] = [];
      const stopped = await stopWithStepAfterWrite(
        harness,
        stopInput(human, globalScope, 'stop-key-1'),
        {
          write: 1,
          step: async () => {
            expect(await resumeWork(harness)).toMatchObject({ kind: 'resumed' });
            proposed.push(await pendingAction(harness));
          },
        },
      );

      expect(stopped).toStrictEqual({
        kind: 'needs_new_stop',
        scopeKey: 'global',
        reason: 'lifted',
      });
      expect(await actionStates(harness)).toStrictEqual(proposed.map(({ record }) => record.state));
      expect(await endedAudits(harness)).toStrictEqual([]);
    });
  });

  it.each([
    ['the waiting work', 1, 'lifted'],
    ['what holds the scope', 2, 'unconfirmed'],
  ])(
    'never claims that a stop holds when a human lifts it and %s cannot be read for the answer',
    async (_name, failedRead, reason) => {
      await withWaitingWork(0, async (harness) => {
        const { read, write } = harness.resource;
        const lift = () => resumeWork(harness);
        let reads = 0;
        const resource: FinancialHarness['resource'] = {
          ...harness.resource,
          write: (operation) => Effect.tap(write(operation), () => Effect.promise(lift)),
          read: (operation) => {
            reads += 1;
            return reads === failedRead ? Effect.fail(storageFailure()) : read(operation);
          },
        };

        expect(
          await Effect.runPromise(
            makeEmergencyStop({ ...dependencies(harness), resource }).emergencyStop(
              stopInput(human, globalScope, 'stop-key-1'),
            ),
          ),
        ).toStrictEqual({ kind: 'needs_new_stop', scopeKey: 'global', reason });
        expect(reads).toBe(2);
        expect(await activeScopes(harness)).toStrictEqual([]);
      });
    },
  );

  it.each([
    ['the newest record', "event = 'resume'"],
    ['every record', 'true'],
  ])(
    'holds what a new stop covers, and nothing accepted after its resume, when %s of the stops before it is lost',
    async (_name, lost) => {
      await withWaitingWork(0, async (harness) => {
        await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
        await resumeWork(harness);
        const covered = await pendingAction(harness);
        harness.resource.alter((database) => {
          database.pragma('foreign_keys = OFF');
          database.exec(
            `DROP TRIGGER stendar_authority_emergency_restrictions_kept_delete; DELETE FROM stendar_authority_emergency_restrictions WHERE ${lost}`,
          );
        });
        await interruptedStop(harness, stopInput(human, globalScope, 'stop-key-2'));
        expect(await resumeAnswer(harness, globalScope, 'resume-key-2')).toMatchObject({
          kind: 'resumed',
        });
        const later = await pendingAction(harness);

        await Effect.runPromise(makeEmergencyStop(dependencies(harness)).endStoppedWork);

        expect(await actionRecord(harness, covered.record.id)).toMatchObject({
          state: 'cancelled',
        });
        expect(await actionRecord(harness, later.record.id)).toMatchObject({
          state: 'awaiting_approval',
        });
      });
    },
  );

  it.each(["'unreadable'", "''", '-1', '0.5', '1e300'])(
    'neither ends nor offers an action whose number reads %s after a lifted stop, and holds it under the next stop',
    async (number) => {
      await withWaitingWork(0, async (harness) => {
        await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
        await resumeWork(harness);
        const later = await pendingAction(harness);
        const holding = () =>
          harness.write((context) =>
            stopHolding(context, {
              access: harness.access,
              actionId: later.record.id,
              workspaceId: 'default',
              bindingId: venueA,
              principalKind: 'agent',
              principalId: 'agent-1',
            }),
          );
        expect(await holding()).toBeNull();
        harness.resource.alter((database) => {
          database.exec(
            `DROP TRIGGER stendar_authority_emergency_action_numbers_kept_update; PRAGMA ignore_check_constraints = ON; UPDATE stendar_authority_emergency_action_numbers SET accepted_after = ${number}`,
          );
        });

        await expect(holding()).rejects.toMatchObject({ _tag: 'EmergencyStoredFactError' });
        await Effect.runPromise(makeEmergencyStop(dependencies(harness)).endStoppedWork);
        expect(await actionStates(harness)).toEqual([later.record.state]);

        await stop(harness, stopInput(human, globalScope, 'stop-key-2'));
        expect(await holding()).toMatchObject({ scopeKey: 'global' });
      });
    },
  );

  it('says that a scope is stopped although the record of its stop cannot be read, and gives no time for it', async () => {
    await withWaitingWork(0, async (harness) => {
      await installGlobalRoute(harness);
      const input = stopInput(human, globalScope, 'stop-key-1');
      await stop(harness, input);
      harness.resource.alter((database) => {
        database.exec(
          "DROP TRIGGER stendar_authority_emergency_restrictions_kept_update; UPDATE stendar_authority_emergency_restrictions SET recorded_at = 'yesterday'",
        );
      });
      const before = harness.resource.snapshot();

      const repeated = await stop(harness, input);
      expect(repeated).toMatchObject({ kind: 'stopped', replayed: true });
      expect(before.equals(harness.resource.snapshot())).toBe(true);
      const { restrictions, unreadableScopes } = await harness.write((context) =>
        listActiveStops(context, { access: harness.access }),
      );
      expect(restrictions).toStrictEqual([
        {
          id: stopIdOf(repeated),
          scope: globalScope,
          scopeKey: 'global',
          record: matching.any(Object),
        },
      ]);
      expect(restrictions.map(({ record }) => Object.entries(record))).toStrictEqual([
        [
          ['kind', 'unreadable'],
          ['subject', {}],
        ],
      ]);
      expect(unreadableScopes).toStrictEqual([]);
      expect(await propose(harness, agent, 'proposal-key-1')).toMatchObject({
        record: { terminalCause: 'emergency_stop' },
      });
    });
  });

  it.each([
    ['another connector, and counts exactly what it cancelled', venueB, true],
    ['the stopped connector, and says that the number is unknown', venueA, false],
  ])(
    'tells by the connector alone that an action with an unreadable preview belongs to %s',
    async (_name, bindingId, isCounted) => {
      const scope: EmergencyScope = { kind: 'connector', bindingId: venueA };
      await withWaitingWork(2, async (harness, waiting) => {
        const damaged = await pendingAction(harness, { bindingId });
        await harness.execute('PRAGMA ignore_check_constraints = ON');
        await harness.execute(
          "UPDATE stendar_actions_plans SET preview_json = 'unreadable' WHERE id = ?",
          [String(damaged.record.planId)],
        );
        const untouched = await actionRecord(harness, damaged.record.id);

        const stopped = await stop(harness, stopInput(human, scope, 'stop-key-1'));

        expect(stopped).toMatchObject({
          kind: 'stopped',
          cancelledActionIds: isCounted ? sortedIds(waiting) : null,
        });
        expect(await auditedIds(harness, stopped)).toStrictEqual(sortedIds(waiting));
        expect(await actionRecord(harness, damaged.record.id)).toStrictEqual(untouched);
        expect(await resumeWork(harness, scope)).toMatchObject({ kind: 'resumed' });
      });
    },
  );

  it('stops and resumes one agent although the plan of another cannot be read', async () => {
    await withWaitingWork(1, async (harness, waiting) => {
      const other = await pendingAction(harness, { principal: otherAgent });
      await harness.execute(
        "UPDATE stendar_actions_plans SET effect_facts_json = json_remove(effect_facts_json, '$.bindingId') WHERE id = ?",
        [String(other.record.planId)],
      );
      const own = selfScope('agent-1');

      const stopped = await stop(harness, stopInput(agent, own, 'stop-key-1'));

      expect(cancelledIds(stopped)).toStrictEqual(sortedIds(waiting));
      expect(await resumeWork(harness, own)).toMatchObject({ kind: 'resumed' });
      expect(await actionRecord(harness, other.record.id)).toMatchObject({
        state: 'awaiting_approval',
      });
    });
  });

  it.each([
    ['whose own record cannot be read', 'version = 0'],
    ['that names nobody who proposed it', "principal_id = ''"],
  ])(
    'holds an action %s, says that the number is unknown, and still resumes',
    async (_name, damage) => {
      await withWaitingWork(2, async (harness, [readable, damaged]) => {
        if (readable === undefined || damaged === undefined) {
          throw new Error('expected two actions');
        }
        harness.resource.alter((database) => {
          database.exec('PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF');
        });
        await harness.execute(`UPDATE stendar_actions_records SET ${damage} WHERE id = ?`, [
          damaged.record.id,
        ]);

        const stopped = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

        expect(stopped).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
        expect(await auditedIds(harness, stopped)).toStrictEqual([readable.record.id]);
        expect(await resumeWork(harness)).toMatchObject({ kind: 'resumed' });
      });
    },
  );

  it.each([
    ['connector', "effect_facts_json = json_remove(effect_facts_json, '$.bindingId')"],
    ['preview', "preview_json = 'unreadable'"],
  ])(
    'never starts or commits held work when the %s that could not be read at the resume can be read again',
    async (_name, damage) => {
      await withWaitingWork(1, async (harness, waiting) => {
        const fence = await startWorker(harness);
        const grant = await createStandingGrant(harness);
        const claimed = await scheduledAction(harness, grant);
        const claim = await claimScheduled(harness, fence, claimed);
        const scheduled = await scheduledAction(harness, grant);
        const plans = await harness.query(
          'SELECT id, effect_facts_json, preview_json FROM stendar_actions_plans',
        );
        await harness.execute('PRAGMA ignore_check_constraints = ON');
        await harness.execute(`UPDATE stendar_actions_plans SET ${damage}`);
        const stopped = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
        expect(stopped).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
        expect(await resumeWork(harness)).toMatchObject({ kind: 'resumed' });
        expect(await auditedIds(harness, stopped)).toStrictEqual([]);

        for (const plan of plans) {
          await harness.execute(
            'UPDATE stendar_actions_plans SET effect_facts_json = ?, preview_json = ? WHERE id = ?',
            [plan['effect_facts_json'], plan['preview_json'], plan['id']],
          );
        }

        const ended = {
          kind: 'ended',
          action: { record: { state: 'cancelled', terminalCause: 'emergency_stop' } },
        };
        expect(
          await Effect.runPromise(
            makeCommitment(dependencies(harness)).commitAttempt({
              actionId: claimed.record.id,
              claim,
              bindingId: venueA,
            }),
          ),
        ).toMatchObject(ended);
        expect(
          await Effect.runPromise(
            makeExecutionStart(acceptanceDependencies(harness)).startExecution({
              actionId: scheduled.record.id,
              ...fence,
              instanceId: workerInstance,
            }),
          ),
        ).toMatchObject(ended);
        expect(await attemptRows(harness, claimed.record.id)).toStrictEqual([]);
        expect(await attemptRows(harness, scheduled.record.id)).toStrictEqual([]);
        await Effect.runPromise(makeEmergencyStop(dependencies(harness)).endStoppedWork);
        expect(await auditedIds(harness, stopped)).toStrictEqual(
          sortedIds([...waiting, claimed, scheduled]),
        );
      });
    },
  );

  it('cannot confirm a stop whose standing is gone, and does not say that nothing starts there', async () => {
    await withWaitingWork(0, async (harness) => {
      const input = stopInput(human, globalScope, 'stop-key-1');
      await stop(harness, input);
      harness.resource.alter((database) => {
        database.pragma('foreign_keys = OFF');
        database.exec(
          'DROP TRIGGER stendar_authority_emergency_standings_kept; DELETE FROM stendar_authority_emergency_standings',
        );
      });

      const repeated = await stop(harness, input);

      if (repeated.kind !== 'needs_new_stop') throw new Error(`expected doubt ${repeated.kind}`);
      expect(newStopNeededText(repeated)).toBe(
        'Stendar recorded the stop of everything, but cannot confirm that it is still in force.',
      );
      expect((await pendingAction(harness)).record.state).toBe('awaiting_approval');
    });
  });

  it('says only that its own stop was lifted while a wider stop holds the same scope', async () => {
    const scope: EmergencyScope = { kind: 'connector', bindingId: venueA };
    await withWaitingWork(0, async (harness) => {
      await installGlobalRoute(harness);
      const narrow = stopInput(human, scope, 'stop-key-1');
      await stop(harness, narrow);
      await stop(harness, stopInput(human, globalScope, 'stop-key-2'));
      expect(await resumeWork(harness, scope)).toMatchObject({ kind: 'resumed' });

      const repeated = await stop(harness, narrow);

      if (repeated.kind !== 'needs_new_stop') throw new Error(`expected a lift ${repeated.kind}`);
      expect(newStopNeededText(repeated)).toBe(
        'Someone lifted the stop of scope connector:venue-a that this request recorded.',
      );
      expect(await propose(harness, agent, 'proposal-key-1')).toMatchObject({
        record: { state: 'denied', terminalCause: 'emergency_stop' },
      });
    });
  });

  it.each([
    [
      'the state of an action',
      "UPDATE stendar_actions_records SET state = 'unknown' WHERE id = (SELECT max(id) FROM stendar_actions_records)",
    ],
    [
      'the plan of an action',
      "UPDATE stendar_actions_plans SET preview_json = 'unreadable' WHERE id = (SELECT max(id) FROM stendar_actions_plans)",
    ],
  ])('cancels the other actions when %s cannot be read', async (_name, damage) => {
    await withWaitingWork(3, async (harness, waiting) => {
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute(damage);

      await stop(harness, stopInput(human, globalScope, 'stop-key-2'));

      expect((await actionStates(harness)).filter((state) => state === 'cancelled')).toHaveLength(
        waiting.length - 1,
      );
    });
  });

  it.each([
    ['a human', human, globalScope],
    ['an agent', agent, selfScope('agent-1')],
  ])('keeps a new stop by %s in force when it follows a resume', async (_name, by, scope) => {
    await withWaitingWork(20, async (harness) => {
      await interruptedStop(harness, stopInput(by, scope, 'stop-key-1'));

      const resumed = resumeWork(harness, scope);
      const stopped = stop(harness, stopInput(by, scope, 'stop-key-2'));

      expect(await resumed).toMatchObject({ kind: 'resumed' });
      expect(await stopped).toMatchObject({ kind: 'stopped' });
      expect(await activeScopes(harness)).toHaveLength(1);
      expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
    });
  });

  it.each([
    ['a human stops everything', human, globalScope, ['stendar_authority_emergency_grants']],
    [
      'an agent stops itself',
      agent,
      selfScope('agent-1'),
      ['stendar_identity_non_human_principals', 'stendar_authority_self_stop_settings'],
    ],
  ])(
    'records the stop when %s and nothing can be read but the stops, the audit log and who may stop',
    async (_name, principal, scope, authority) => {
      await withWaitingWork(1, async (harness) => {
        const access = readableOnly(harness.access, [
          'stendar_authority_emergency_restrictions',
          'stendar_authority_emergency_standings',
          'stendar_audit_records',
          'stendar_audit_chain_state',
          ...authority,
        ]);

        const stopped = await Effect.runPromise(
          makeEmergencyStop({ ...dependencies(harness), access }).emergencyStop(
            stopInput(principal, scope, 'stop-key-1'),
          ),
        );

        expect(stopped).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
        expect(await activeScopes(harness)).toHaveLength(1);
      });
    },
  );

  it('stops everything when another grant of the person cannot be read', async () => {
    await withWaitingWork(0, async (harness) => {
      await grantHumanStop(harness, { kind: 'connector', bindingId: venueA }, '4');
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute(
        "UPDATE stendar_authority_emergency_grants SET scope_json = 'unreadable' WHERE capability = 'stop' AND scope_kind = 'connector'",
      );

      expect(await stop(harness, stopInput(human, globalScope, 'stop-key-1'))).toMatchObject({
        kind: 'stopped',
      });
    });
  });

  it.each([
    ['actions_records', "workspace_id = 'workspace-beta'"],
    ['actions_records', "principal_id = 'agent-2'"],
    ['actions_records', "principal_kind = 'automation'"],
    ['actions_plans', "workspace_id = 'workspace-beta'"],
    ['actions_plans', "principal_id = 'agent-2'"],
    ['actions_plans', "principal_kind = 'automation'"],
    [
      'actions_plans',
      "effect_facts_json = json_set(effect_facts_json, '$.workspaceId', 'workspace-beta')",
    ],
  ])(
    'refuses to store an action and a plan that would place it in different scopes (%s, %s)',
    async (table, change) => {
      await withWaitingWork(1, async (harness) => {
        await expect(harness.execute(`UPDATE stendar_${table} SET ${change}`)).rejects.toThrow();
        expect(
          await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1')),
        ).toMatchObject({
          cancelledActionIds: [matching.any(String)],
        });
      });
    },
  );
});
