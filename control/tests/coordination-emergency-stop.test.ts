import { constants, DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { Effect } from 'effect';
import * as fc from 'fast-check';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionClaim, ActionState } from '@stendar/control/actions';
import { readActionRow, transitionAction, type ActionRow } from '@stendar/control/actions/assembly';
import {
  configureSelfStop,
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
  MESSAGING_PERSISTENCE_DEFINITIONS,
  createPairedPhoneChannel,
} from '@stendar/control/authority/messaging/assembly';
import { canonicalJsonStringify } from '@stendar/control/contracts';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { makeCancellation } from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import {
  makeEmergencyStop,
  type EmergencyStopInput,
  type EmergencyStopResult,
} from '@stendar/control/coordination/emergency-stop';
import { financialAuditAppender } from '@stendar/control/coordination/financial-support';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  readableOnly,
  recordTrustedCheckpoint,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { ownerGrant } from './support/owner-decision.js';
import {
  openSqliteTestDatabase,
  withSnapshot,
  type SnapshotDatabase,
  type AlterableTestDatabase,
} from './support/sqlite-test-database.js';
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
import { describeInterruptedStops } from './support/interrupted-stop-contract.js';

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
      "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'action.execution.ended' ORDER BY ordinal",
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

  it.each([
    ['lifted', async () => undefined, 'needs_new_stop'],
    [
      'lifted and followed by another stop',
      (harness: FinancialHarness) => stop(harness, stopInput(human, globalScope, 'stop-key-2')),
      'needs_new_stop',
    ],
  ])(
    'says that a new stop is needed, and writes nothing, when a repeated key names a stop that was %s',
    async (_name, afterwards, kind) => {
      await withFinancialDatabase(async (harness) => {
        await grantHumanStop(harness, globalScope);
        const first = stopInput(human, globalScope, 'stop-key-1');
        await stop(harness, first);
        await resume(harness, globalScope, 'resume-key-1');
        await afterwards(harness);
        const waiting = await pendingAction(harness);
        const written = await durableState(harness);

        expect(await stop(harness, first)).toStrictEqual({ kind });
        expect(await durableState(harness)).toStrictEqual(written);

        expect(await stop(harness, stopInput(human, globalScope, 'stop-key-3'))).toMatchObject({
          kind: 'stopped',
          cancelledActionIds: [waiting.record.id],
          replayed: false,
        });
      });
    },
  );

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
  readonly stops: Map<string, { readonly scope: string; readonly position: number }>;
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
      const later = (model.events.get(recorded.scope) ?? []).slice(recorded.position);
      if (recorded.scope !== scope) return { answer: 'rejected', writes: false };
      return { answer: later.includes('resume') ? 'needs_new_stop' : 'stopped', writes: false };
    }
    model.stops.set(key, { scope, position: model.events.get(scope)?.length ?? 0 });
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
      await harness.write((context) => listActiveRestrictions(context, { access: harness.access }))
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
    'refuses to resume after %s until a new stop cancels what an interrupted one left waiting, which the same stop sent again does not',
    async (_route, principal, scope) => {
      await withWaitingWork(3, async (harness, waiting) => {
        const request = stopInput(principal, scope, 'stop-key-1');
        const stopped = await interruptedStop(harness, request);

        expect(stopped.cancelledActionIds).toBeNull();
        expect(await resumeWork(harness, scope)).toStrictEqual({
          kind: 'work_waiting',
          scopeKey: stopped.restriction.scopeKey,
          waitingActionIds: waiting.map((action) => action.record.id),
          unplacedActionIds: [],
          unreadableActionIds: [],
          unreadableActionCount: 0,
        });
        expect(await activeScopes(harness)).toStrictEqual([stopped.restriction.scopeKey]);
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['awaiting_approval']));

        const written = await durableState(harness);
        expect(await stop(harness, request)).toStrictEqual({
          kind: 'stopped',
          restriction: stopped.restriction,
          cancelledActionIds: null,
          replayed: true,
        });
        expect(await durableState(harness)).toStrictEqual(written);

        expect(await stop(harness, stopInput(principal, scope, 'stop-key-2'))).toMatchObject({
          replayed: false,
          cancelledActionIds: waiting.map((action) => action.record.id),
        });
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
        expect(await resumeWork(harness, scope)).toMatchObject({ kind: 'resumed' });
        expect(await activeScopes(harness)).toStrictEqual([]);
      });
    },
  );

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

  it('cancels the rest when a human stops one connector, and holds an action whose connector cannot be read with its reservation and claim until a person cancels it', async () => {
    const scope: EmergencyScope = { kind: 'connector', bindingId: venueA };
    await withWaitingWork(2, async (harness, waiting) => {
      const fence = await startWorker(harness);
      const held = await scheduledAction(harness, await createStandingGrant(harness));
      await claimScheduled(harness, fence, held);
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

      expect(await stop(harness, stopInput(human, scope, 'stop-key-1'))).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: null,
      });
      expect(await heldRecords()).toStrictEqual(before);
      for (const { record } of waiting) {
        expect(await actionRecord(harness, record.id)).toMatchObject({ state: 'cancelled' });
      }
      expect(await resumeWork(harness, scope)).toMatchObject({
        kind: 'work_waiting',
        waitingActionIds: [],
        unplacedActionIds: [held.record.id],
        unreadableActionIds: [],
      });

      await Effect.runPromise(
        makeCancellation(dependencies(harness)).requestCancellation({
          principal: human,
          actionId: held.record.id,
          idempotencyKey: 'cancel-key-1',
          callerRequestId: 'caller-cancel-key-1',
          operationContractDigest,
        }),
      );
      expect(await resumeWork(harness, scope)).toMatchObject({ kind: 'resumed' });
    });
  });

  it.each(stopRoutes)(
    'lists an action that the worker ended because of the stop when %s',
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

        expect(cancelledIds(stopped)).toStrictEqual(sortedIds([...waiting, scheduled]));
        expect(await auditedIds(harness, stopped)).toStrictEqual(cancelledIds(stopped));
      });
    },
  );

  it.each([1, 2, 3])(
    'gives two overlapping stops the actions their own audit records name when the second comes after write %i of the first',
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
        for (const answer of answers) {
          expect(cancelledIds(answer)).toStrictEqual(await auditedIds(harness, answer));
        }
        expect(answers.flatMap(cancelledIds).toSorted()).toStrictEqual(sortedIds(waiting));
        expect(cancelledIds(first)).toHaveLength(write - 1);
      });
    },
  );

  it.each([
    ['resumed', async () => undefined, []],
    [
      'resumed and stopped again',
      (harness: FinancialHarness) => stop(harness, stopInput(human, globalScope, 'stop-key-2')),
      ['global'],
    ],
  ])(
    'leaves work proposed after the resume alone when a stop goes on cancelling once its scope is %s',
    async (_name, afterwards, scopes) => {
      await withWaitingWork(0, async (harness) => {
        const proposed: ActionRow[] = [];
        const stopped = await stopWithStepAfterWrite(
          harness,
          stopInput(human, globalScope, 'stop-key-1'),
          {
            write: 1,
            step: async () => {
              expect(await resumeWork(harness)).toMatchObject({ kind: 'resumed' });
              await afterwards(harness);
              proposed.push(await pendingAction(harness));
            },
          },
        );

        expect(cancelledIds(stopped)).toStrictEqual([]);
        expect(await actionStates(harness)).toStrictEqual(
          proposed.map(({ record }) => record.state),
        );
        expect(await endedAudits(harness)).toStrictEqual([]);
        expect(await activeScopes(harness)).toStrictEqual(scopes);
      });
    },
  );

  it('says that the number is unknown when the audit log cannot be read after the cancelling', async () => {
    await withWaitingWork(2, async (harness) => {
      const access: FinancialHarness['access'] = {
        ...harness.access,
        queryRows: (context, sql, parameters) => {
          if (sql.includes('ordinal >=')) throw new Error('the audit log cannot be read');
          return harness.access.queryRows(context, sql, parameters);
        },
      };

      expect(
        await Effect.runPromise(
          makeEmergencyStop({ ...dependencies(harness), access }).emergencyStop(
            stopInput(human, globalScope, 'stop-key-1'),
          ),
        ),
      ).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
      expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
    });
  });

  it.each(
    ['first', 'last'].flatMap((which) => [
      { which, is: 'missing', damage: 'DELETE FROM stendar_audit_records' },
      {
        which,
        is: 'unreadable',
        damage: "UPDATE stendar_audit_records SET evidence_json = x'ff'",
      },
      {
        which,
        is: 'about another stop',
        damage:
          "UPDATE stendar_audit_records SET evidence_json = json_set(evidence_json, '$.restrictionId', 'emr_00000000000000000000000000000000')",
      },
    ]),
  )(
    'says that the number is unknown when the $which audit record of what it cancelled is $is',
    async ({ which, damage }) => {
      await withWaitingWork(3, async (harness, waiting) => {
        const stopped = await stopWithStepAfterWrite(
          harness,
          stopInput(human, globalScope, 'stop-key-1'),
          {
            write: 1 + waiting.length,
            step: async () => {
              harness.resource.alter((database) => {
                const triggers = database
                  .prepare(
                    "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'stendar_audit_records'",
                  )
                  .pluck()
                  .all();
                for (const name of triggers) database.exec(`DROP TRIGGER ${String(name)}`);
                database.exec('PRAGMA ignore_check_constraints = ON');
                const changed = database
                  .prepare(
                    `${damage} WHERE ordinal = (SELECT ${which === 'first' ? 'min' : 'max'}(ordinal) FROM stendar_audit_records WHERE event_type = 'action.execution.ended')`,
                  )
                  .run();
                expect(changed.changes).toBe(1);
              });
            },
          },
        );

        expect(stopped).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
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

  it('names an action whose own record cannot be read apart from those that wait, at every scope', async () => {
    await withWaitingWork(2, async (harness, [readable, damaged]) => {
      if (readable === undefined || damaged === undefined) throw new Error('expected two actions');
      await interruptedStop(harness);
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute('UPDATE stendar_actions_records SET version = 0 WHERE id = ?', [
        damaged.record.id,
      ]);

      expect(await resumeWork(harness)).toStrictEqual({
        kind: 'work_waiting',
        scopeKey: 'global',
        waitingActionIds: [readable.record.id],
        unplacedActionIds: [],
        unreadableActionIds: [damaged.record.id],
        unreadableActionCount: 1,
      });
      await stop(harness, stopInput(human, globalScope, 'stop-key-2'));
      expect(await resumeWork(harness)).toMatchObject({
        waitingActionIds: [],
        unreadableActionIds: [damaged.record.id],
      });
    });
  });

  it.each([
    [
      'the state of an action',
      "UPDATE stendar_actions_records SET state = 'unknown' WHERE id = (SELECT max(id) FROM stendar_actions_records)",
      1,
    ],
    [
      'the record of a stop of another scope',
      "UPDATE stendar_authority_emergency_restrictions SET scope_json = 'unreadable' WHERE scope_key = 'workspace:elsewhere'",
      0,
    ],
  ])(
    'cancels what it can when %s cannot be read, and counts that state as waiting',
    async (_name, damage, left) => {
      await withWaitingWork(3, async (harness, waiting) => {
        await stop(
          harness,
          stopInput(human, { kind: 'workspace', workspaceId: 'elsewhere' }, 'stop-key-1'),
        );
        await harness.execute('PRAGMA ignore_check_constraints = ON');
        await harness.execute(damage);

        await stop(harness, stopInput(human, globalScope, 'stop-key-2'));

        expect((await actionStates(harness)).filter((state) => state === 'cancelled')).toHaveLength(
          waiting.length - left,
        );
        expect((await resumeWork(harness)).kind).toBe(left === 0 ? 'resumed' : 'work_waiting');
      });
    },
  );

  it.each([
    ['a human', human, globalScope],
    ['an agent', agent, selfScope('agent-1')],
  ])('keeps a new stop by %s in force when it follows a resume', async (_name, by, scope) => {
    await withWaitingWork(20, async (harness) => {
      await interruptedStop(harness, stopInput(by, scope, 'stop-key-1'));

      const resumed = resumeWork(harness, scope);
      const stopped = stop(harness, stopInput(by, scope, 'stop-key-2'));

      expect(await resumed).toMatchObject({ kind: 'work_waiting' });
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

  it.each([
    [
      'the record of the resume before it',
      "UPDATE stendar_authority_emergency_restrictions SET scope_json = 'unreadable' WHERE event = 'resume'",
    ],
    [
      'another grant of the person',
      "UPDATE stendar_authority_emergency_grants SET scope_json = 'unreadable' WHERE capability = 'stop' AND scope_kind = 'connector'",
    ],
  ])('stops everything when %s cannot be read', async (_name, damage) => {
    await withWaitingWork(0, async (harness) => {
      await grantHumanStop(harness, { kind: 'connector', bindingId: venueA }, '4');
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      expect(await resumeWork(harness)).toMatchObject({ kind: 'resumed' });
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute(damage);

      expect(await stop(harness, stopInput(human, globalScope, 'stop-key-2'))).toMatchObject({
        kind: 'stopped',
        replayed: false,
      });
      expect(await activeScopes(harness)).toStrictEqual(['global']);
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

  it('never leaves an action with a submission attempt among the work that a stop cancels', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const fence = await startWorker(harness);
      const action = await scheduledAction(harness, await createStandingGrant(harness));
      const claim = await claimScheduled(harness, fence, action);
      const actionId = action.record.id;
      await harness.execute(
        "CREATE TRIGGER refuse_executing BEFORE UPDATE ON stendar_actions_records WHEN NEW.state = 'executing' BEGIN SELECT RAISE(ABORT, 'refused'); END",
      );
      await expect(commitAttempt(harness, action, claim)).rejects.toThrow();
      expect(await attemptRows(harness, actionId)).toStrictEqual([]);
      await harness.execute('DROP TRIGGER refuse_executing');

      await commitAttempt(harness, action, claim);

      const { access } = harness;
      const move = (state: ActionState) =>
        harness.write((context) => {
          const stored = readActionRow(context, access, actionId);
          if (stored === null) throw new Error('expected the action');
          return transitionAction(context, {
            access,
            actionId,
            expectedVersion: stored.record.version,
            next: { state, terminalCause: null, pendingReason: null },
            recordedAt: iso(financialStart),
          });
        });
      for (const state of ['executing', 'reconciliation_required'] as const) {
        await move(state);
        await expect(move('scheduled')).rejects.toThrow();
        await expect(move('awaiting_approval')).rejects.toThrow();
        expect(await stop(harness, stopInput(human, globalScope, `stop-${state}`))).toMatchObject({
          cancelledActionIds: [],
        });
        expect(await actionRecord(harness, actionId)).toMatchObject({ state });
      }
    });
  });
});

describe('a stop over damaged records', () => {
  const channelId = MessagingChannelIdSchema.parse(`mch_${'d'.repeat(32)}`);
  const connectorB: EmergencyScope = { kind: 'connector', bindingId: venueB };

  interface World {
    readonly harness: FinancialHarness;
    readonly access: FinancialHarness['access'];
  }

  interface Seeded {
    readonly snapshot: Buffer;
    readonly claimed: { readonly action: ActionRow; readonly claim: ActionClaim };
    readonly inScope: readonly string[];
    readonly outsider: string;
  }

  interface Route {
    readonly name: string;
    readonly scope: EmergencyScope;
    readonly send: (world: World, key: string, writes?: number) => Promise<EmergencyStopResult>;
  }

  const stopping = ({ harness, access }: World, writes = Number.POSITIVE_INFINITY) => {
    let left = writes;
    return makeEmergencyStop({
      ...dependencies(harness),
      access,
      resource: {
        ...harness.resource,
        write: (operation) => {
          left -= 1;
          return left < 0
            ? Effect.fail(
                new StorageTransactionError({
                  kind: 'operation-failed',
                  cause: new Error('write refused'),
                }),
              )
            : harness.resource.write(operation);
        },
      },
    });
  };

  const routes: readonly [Route, Route, Route] = [
    {
      name: 'a human stops everything',
      scope: globalScope,
      send: (world, key, writes) =>
        Effect.runPromise(
          stopping(world, writes).emergencyStop(stopInput(human, globalScope, key)),
        ),
    },
    {
      name: 'an agent stops itself',
      scope: selfScope('agent-1'),
      send: (world, key, writes) =>
        Effect.runPromise(
          stopping(world, writes).emergencyStop(stopInput(agent, selfScope('agent-1'), key)),
        ),
    },
    {
      name: 'a phone stops everything',
      scope: globalScope,
      send: (world, key, writes) =>
        Effect.runPromise(
          stopping(world, writes).emergencyStopFromPairedPhone({
            humanId: enrolledHuman,
            messagingChannelId: channelId,
            phoneName: 'Phone',
            idempotencyKey: key,
            callerRequestId: `caller-${key}`,
          }),
        ),
    },
  ];

  const resumeIn = ({ harness, access }: World, scope: EmergencyScope, key: string) =>
    Effect.runPromise(
      makeFinancialAuthorityPrograms({ ...dependencies(harness), access }).resumeScope({
        principal: human,
        scope,
        idempotencyKey: key,
        callerRequestId: `caller-${key}`,
        operationContractDigest,
        grant: ownerGrant(enrolledHuman, 'authority.emergency.resume'),
      }),
    );

  const seed = (route: Route, interrupted: boolean): Promise<Seeded> =>
    withFinancialDatabase(async (harness) => {
      const world = { harness, access: harness.access };
      await grantHumanStop(harness, globalScope);
      await grantHumanStop(harness, connectorB, '4');
      await grantHumanResume(harness, globalScope);
      for (const name of ['agent-1', 'agent-2'])
        await seedAgentInWorkspace(harness, name, 'default');
      await installGlobalRoute(harness);
      await recordTrustedCheckpoint(harness);
      await harness.write((context) => {
        configureSelfStop(context, {
          access: harness.access,
          humanId: enrolledHuman,
          principalKind: 'agent',
          principalId: 'agent-1',
          enabled: true,
          expectedVersion: 0,
          recordedAt: iso(financialStart),
          appendAudit: financialAuditAppender(harness),
        });
        for (const definition of MESSAGING_PERSISTENCE_DEFINITIONS) {
          harness.access.execute(context, definition.createStatement);
        }
        createPairedPhoneChannel(context, {
          access: harness.access,
          channelId,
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
      await stop(harness, stopInput(human, connectorB, 'elsewhere'));
      await route.send(world, 'lifted');
      expect(await resumeIn(world, route.scope, 'lift')).toMatchObject({ kind: 'resumed' });
      const fence = await startWorker(harness);
      const proposed = await propose(harness, agent, 'proposal');
      const action = await scheduledAction(harness, await createStandingGrant(harness));
      const claim = await claimScheduled(harness, fence, action);
      const pending = await pendingAction(harness);
      const outsider = await pendingAction(harness, { principal: otherAgent });
      if (interrupted) await route.send(world, 'first', 1);
      const own = [action, proposed, pending].map(({ record }) => record.id);
      return {
        snapshot: harness.resource.snapshot(),
        claimed: { action, claim },
        inScope: route.scope.kind === 'global' ? [...own, outsider.record.id] : own,
        outsider: outsider.record.id,
      };
    });

  const recording = (harness: FinancialHarness, statements: Set<string>): World => ({
    harness,
    access: {
      queryRows: (context, sql, parameters) => {
        statements.add(sql);
        return harness.access.queryRows(context, sql, parameters);
      },
      execute: (context, sql, parameters) => {
        statements.add(sql);
        harness.access.execute(context, sql, parameters);
      },
    },
  });

  interface TableRead {
    readonly columns: Set<string>;
    readonly statements: Set<string>;
  }

  const tablesReadBy = (snapshot: Buffer, statements: ReadonlySet<string>) => {
    const read = new Map<string, TableRead>();
    let preparing = '';
    const schema = withSnapshot(snapshot, (database) =>
      database
        .prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type = 'table' DESC")
        .pluck()
        .all(),
    );
    const database = new DatabaseSync(':memory:');
    try {
      for (const statement of schema) database.exec(String(statement));
      database.setAuthorizer((action, table, column) => {
        if (
          action === constants.SQLITE_READ &&
          table?.startsWith('stendar_') === true &&
          column !== null &&
          !['', 'ROWID'].includes(column)
        ) {
          const known = read.get(table) ?? { columns: new Set(), statements: new Set() };
          known.columns.add(column);
          known.statements.add(preparing);
          read.set(table, known);
        }
        return constants.SQLITE_OK;
      });
      for (const statement of statements) {
        preparing = statement;
        database.prepare(statement);
      }
    } finally {
      database.close();
    }
    return read;
  };

  const storedRow = z.record(z.string(), z.union([z.null(), z.number(), z.string()]));
  type Stored = z.infer<typeof storedRow>[string] | Buffer;

  interface Damage {
    readonly table: string;
    readonly row: number;
    readonly column: string | null;
    readonly value: Stored;
  }

  const jsonObject = (value: Stored) => {
    try {
      return z.record(z.string(), z.json()).parse(JSON.parse(String(value)));
    } catch {
      return null;
    }
  };

  const wrongJson = (current: Stored, others: readonly Stored[]): readonly string[] => {
    const own = jsonObject(current);
    const other = others.map(jsonObject).find((value) => value !== null) ?? {};
    return Object.keys(own ?? {}).flatMap((key) => {
      const { [key]: _removed, ...rest } = own ?? {};
      return [rest, ...(other[key] === undefined ? [] : [{ ...rest, [key]: other[key] }])].map(
        (value) => canonicalJsonStringify(value),
      );
    });
  };

  const wrongValues = (
    current: Stored,
    others: readonly Stored[],
    allowed: readonly string[],
  ): readonly Stored[] => {
    if (typeof current === 'number') {
      return [current + 1, current - 1, current + 1_000, Number.MAX_SAFE_INTEGER, ...others];
    }
    const json = wrongJson(current, others);
    if (typeof current !== 'string' || json.length > 0) return [...others, ...json];
    return /^\d{4}-\d\d-\d\dT/u.test(current)
      ? ['2001-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z']
      : [...allowed, ...others, `${current.slice(0, -1)}${current.endsWith('0') ? '1' : '0'}`];
  };

  const damagesTo = (snapshot: Buffer, table: string, columns: ReadonlySet<string>) =>
    withSnapshot(snapshot, (database): readonly Damage[] => {
      const sql = String(
        database.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').pluck().get(table),
      );
      const rows = z
        .array(storedRow.and(z.object({ row: z.number() })))
        .parse(database.prepare(`SELECT rowid AS row, * FROM ${table} ORDER BY rowid`).all());
      const kindOf = (stored: (typeof rows)[number]) =>
        String(
          stored[
            { stendar_actions_records: 'state', stendar_audit_records: 'event_type' }[table] ??
              'row'
          ],
        );
      const isFirstOfItsKind = (stored: (typeof rows)[number], index: number) =>
        kindOf(stored).startsWith('authority.emergency.') ||
        rows.findIndex((other) => kindOf(other) === kindOf(stored)) === index;
      return rows.filter(isFirstOfItsKind).flatMap(({ row, ...stored }) => [
        { table, row, column: null, value: null },
        ...[...columns].flatMap((column) => {
          const current = stored[column] ?? null;
          const others = new Set(rows.map((other) => other[column] ?? null));
          others.delete(current);
          const allowed =
            new RegExp(`\\b${column} IN \\(([^)]*)\\)`, 'u')
              .exec(sql)?.[1]
              ?.matchAll(/'([^']*)'/gu) ?? [];
          const values = new Set<Stored>([
            Buffer.from([0xff]),
            null,
            ...wrongValues(
              current,
              [...others].slice(0, 2),
              [...allowed].map(([, value = '']) => value),
            ),
          ]);
          values.delete(current);
          return [...values].map((value) => ({ table, row, column, value }));
        }),
      ]);
    });

  const actionsNamedBy = (database: SnapshotDatabase, { table, row, value }: Damage) => {
    const own =
      {
        stendar_actions_plans: 'SELECT id FROM stendar_actions_records WHERE plan_id = stored.id',
        stendar_actions_records: 'stored.id',
      }[table] ?? 'stored.action_id';
    const perAction = database
      .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name IN ('action_id', 'plan_digest')")
      .get(table);
    return new Set(
      perAction === undefined && table !== 'stendar_actions_plans'
        ? []
        : [
            database
              .prepare(`SELECT (${own}) FROM ${table} AS stored WHERE rowid = ?`)
              .pluck()
              .get(row),
            value,
          ].map(String),
    );
  };

  const store = (harness: FinancialHarness<AlterableTestDatabase>, damage: Damage) =>
    harness.resource.alter((database) => {
      const { table, row, column, value } = damage;
      const spared = actionsNamedBy(database, damage);
      database.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON');
      const triggers = z
        .array(z.object({ name: z.string(), sql: z.string() }))
        .parse(
          database
            .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ?")
            .all(table),
        );
      for (const { name } of triggers) database.exec(`DROP TRIGGER ${name}`);
      try {
        if (column === null) {
          database.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(row);
        } else {
          database.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(value, row);
        }
      } catch {
        return { stored: false, spared };
      }
      for (const { sql } of triggers) database.exec(sql);
      database.exec('PRAGMA foreign_keys = ON; PRAGMA ignore_check_constraints = OFF');
      return { stored: true, spared };
    });

  const settled = async <A>(attempt: () => Promise<A>): Promise<A | null> => {
    try {
      return await attempt();
    } catch {
      return null;
    }
  };

  const startedWork = async (harness: FinancialHarness, { claimed }: Seeded) => {
    await settled(() => commitAttempt(harness, claimed.action, claimed.claim));
    const attempts = await harness.query('SELECT id FROM stendar_actions_attempts');
    const proposed = await settled(() => propose(harness, agent, 'later'));
    return [
      ...(attempts.length === 0 ? [] : ['held work started']),
      ...(proposed === null || proposed.record.state === 'denied'
        ? []
        : [`a proposal was ${proposed.record.state}`]),
    ];
  };

  const isNeededByEveryWrite = ({ table }: Damage) =>
    ['stendar_audit_chain_state', 'stendar_audit_records'].includes(table);

  const breaksAuditHead = ({ table, column }: Damage) =>
    table === 'stendar_audit_chain_state' ||
    (table === 'stendar_audit_records' && column === 'ordinal');

  const saysWhoMayAct = ({ table }: Damage) =>
    table.startsWith('stendar_identity_') ||
    [
      'stendar_authority_emergency_grants',
      'stendar_authority_self_stop_settings',
      'stendar_authority_messaging_channels',
    ].includes(table);

  const endedUnder = async (harness: FinancialHarness, restrictionId: string) =>
    (
      await harness.query(
        "SELECT json_extract(evidence_json, '$.actionId') AS id FROM stendar_audit_records WHERE event_type = 'action.execution.ended' AND json_extract(evidence_json, '$.restrictionId') = ?",
        [restrictionId],
      )
    )
      .map(({ id }) => String(id))
      .toSorted();

  const stopProblems = async (
    harness: FinancialHarness,
    answer: EmergencyStopResult | null,
    { damage, undamaged }: { readonly damage: Damage; readonly undamaged: readonly string[] },
  ): Promise<readonly string[]> => {
    if (answer?.kind !== 'stopped' || answer.replayed) return [];
    const waiting = (
      await harness.query("SELECT id FROM stendar_actions_records WHERE state <> 'cancelled'")
    ).filter(({ id }) => undamaged.includes(String(id)));
    const saysUnknown = answer.cancelledActionIds === null;
    const excused = saysUnknown && isNeededByEveryWrite(damage);
    const miscounted =
      !saysUnknown &&
      canonicalJsonStringify(answer.cancelledActionIds.toSorted()) !==
        canonicalJsonStringify(await endedUnder(harness, answer.restriction.id));
    return [
      ...(waiting.length === 0 || excused ? [] : [`stopped while ${String(waiting.length)} wait`]),
      ...(miscounted ? ['a wrong number'] : []),
    ];
  };

  const cancelByHand = (harness: FinancialHarness, id: string) =>
    settled(() =>
      Effect.runPromise(
        makeCancellation(dependencies(harness)).requestCancellation({
          principal: human,
          actionId: id,
          idempotencyKey: `cancel-${id}`,
          callerRequestId: `cancel-${id}`,
          operationContractDigest,
        }),
      ),
    );

  const wayOutProblems = async (
    world: World,
    route: Route,
    damage: Damage,
  ): Promise<readonly string[]> => {
    if (saysWhoMayAct(damage) || breaksAuditHead(damage)) return [];
    const again = await settled(() => routes[0].send(world, 'way-out'));
    const lifted = await settled(() => resumeIn(world, globalScope, 'way-out'));
    const own =
      route.scope.kind === 'global' || lifted?.kind !== 'resumed'
        ? lifted
        : await settled(() => resumeIn(world, route.scope, 'way-out-own'));
    const later =
      own?.kind === 'resumed' ? await settled(() => propose(world.harness, agent, 'after')) : null;
    return [
      ...(again?.kind === 'stopped' ? [] : [`stopping again: ${String(again?.kind)}`]),
      ...(own?.kind === 'resumed' ||
      (own?.kind === 'work_waiting' && own.waitingActionIds.length === 0)
        ? []
        : [`resuming: ${String(own?.kind)}`]),
      ...(later?.record.terminalCause === 'emergency_stop' ? ['still stopped after a resume'] : []),
    ];
  };

  const flows = [
    'a new stop',
    'another stop',
    'the same stop again',
    'work under the stop',
    'a resume',
  ] as const;

  type Flow = (typeof flows)[number];

  const problemsWith = (
    route: Route,
    {
      flow,
      seeded,
      damage,
    }: { readonly flow: Flow; readonly seeded: Seeded; readonly damage: Damage },
  ): Promise<readonly string[] | null> => {
    return withFinancialDatabase(async (harness) => {
      const { stored, spared } = store(harness, damage);
      if (!stored) return null;
      const world = { harness, access: harness.access };
      const undamaged = seeded.inScope.filter((id) => !spared.has(id));
      switch (flow) {
        case 'a new stop':
        case 'another stop':
        case 'the same stop again': {
          const before = await durableState(harness);
          const key = flow === 'the same stop again' ? 'first' : 'fresh';
          const answer = await settled(() => route.send(world, key));
          const isRecorded = answer?.kind === 'stopped' && !answer.replayed;
          return [
            ...(isRecorded || isDeepStrictEqual(before, await durableState(harness))
              ? []
              : ['a repeat changed what is stored']),
            ...(await stopProblems(harness, answer, { damage, undamaged })),
            ...(answer?.kind === 'stopped' ? await startedWork(harness, seeded) : []),
          ];
        }
        case 'work under the stop':
          return startedWork(harness, seeded);
        case 'a resume': {
          const answer = await settled(() => resumeIn(world, route.scope, 'unlock'));
          if (answer?.kind === 'resumed') return ['resumed while work waits'];
          const named = answer?.kind === 'work_waiting' ? answer.waitingActionIds : [];
          const byHand = await Promise.all(
            named.filter((id) => spared.has(id)).map((id) => cancelByHand(harness, id)),
          );
          return [
            ...(byHand.every(
              (cancelled) => cancelled?.kind === 'stopped' || damage.column === 'workspace_id',
            )
              ? []
              : ['told to cancel an action that cannot be cancelled']),
            ...(await startedWork(harness, seeded)),
            ...(await wayOutProblems(world, route, damage)),
          ];
        }
        default: {
          const unreachable: never = flow;
          throw new TypeError(`unknown flow ${String(unreachable)}`);
        }
      }
    }, seeded.snapshot);
  };

  const described = ({ table, row, column, value }: Damage) =>
    `${table}[${String(row)}]${
      column === null
        ? ' missing'
        : `.${column} ${Buffer.isBuffer(value) ? 'unreadable' : `= ${String(value)}`}`
    }`;

  const readWhile = async (route: Route, seeds: Readonly<Record<'before' | 'during', Seeded>>) => {
    const statements = new Set<string>();
    await withFinancialDatabase(async (harness) => {
      await route.send(recording(harness, statements), 'fresh');
    }, seeds.before.snapshot);
    await withFinancialDatabase(async (harness) => {
      const world = recording(harness, statements);
      await resumeIn(world, route.scope, 'refused');
      await route.send(world, 'first');
      await route.send(world, 'fresh');
      await resumeIn(world, route.scope, 'unlock');
    }, seeds.during.snapshot);
    return tablesReadBy(seeds.during.snapshot, statements);
  };

  it.each(routes)(
    'leaves the stop in force or says that it failed, and leaves a way out, whatever one stored value is damaged when $name',
    async (route) => {
      const seedsOf = async (by: Route) => ({
        before: await seed(by, false),
        during: await seed(by, true),
      });
      const seeds = await seedsOf(route);
      const covered =
        route === routes[0] ? null : await readWhile(routes[0], await seedsOf(routes[0]));
      const isCovered = (table: string, { statements }: TableRead) =>
        table !== 'stendar_authority_emergency_restrictions' &&
        [...statements].every(
          (statement) => covered?.get(table)?.statements.has(statement) === true,
        );
      const problems: string[] = [];
      const untried: string[] = [];
      for (const [table, read] of await readWhile(route, seeds)) {
        if (isCovered(table, read)) continue;
        const { columns } = read;
        const stored = new Set<string | null>();
        for (const flow of flows) {
          const seeded = flow === 'a new stop' ? seeds.before : seeds.during;
          for (const damage of damagesTo(seeded.snapshot, table, columns)) {
            const found = await problemsWith(route, { flow, seeded, damage });
            if (found === null) continue;
            stored.add(damage.column);
            problems.push(...found.map((problem) => `${described(damage)}, ${flow}: ${problem}`));
          }
        }
        untried.push(
          ...[...columns]
            .filter((column) => !stored.has(column))
            .map((column) => `${table}.${column}`),
        );
      }
      expect(problems).toStrictEqual([]);
      expect(untried).toStrictEqual([]);
    },
    600_000,
  );
});

describeInterruptedStops('the database that these tests use', openSqliteTestDatabase);
