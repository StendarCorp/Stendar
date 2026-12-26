import { randomUUID } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  decideControlChange,
  invokeOperation,
  invokeSecret,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type CompositionLayout,
  type DaemonEndpoints,
} from './composition-harness.js';
import { Effect } from 'effect';
import { ExecutionUncertain } from '@stendar/control/actions';
import { fullFill, workingOrder, recordingVenue } from './exchange-lifecycle-venue.js';
import {
  M3_AGENT_SCOPES,
  issueAgent,
  approveProposal,
  planAndPropose,
  type Human,
} from './exchange-lifecycle-flow.js';

afterEach(() => cleanupCompositionHarness());

const resumeStep = (scopeKey: string) =>
  `Run \`stendar emergency resume --scope ${scopeKey}\` when you want work to continue.`;
const restartHoldStep = 'Run `stendar restart-hold set --off` when you want work to resume.';

type Scope =
  | { readonly kind: 'global' }
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'connector'; readonly bindingId: string }
  | {
      readonly kind: 'self';
      readonly principalKind: 'agent' | 'automation';
      readonly principalId: string;
    };

const outputOf = (result: unknown) => {
  expect(result).toMatchObject({ kind: 'normalized-result' });
  return recordOf(recordOf(result)?.output) ?? {};
};

const partsOf = (result: unknown) => {
  const parts = outputOf(result).parts;
  if (!Array.isArray(parts)) throw new Error(`doctor.read returned no parts ${String(parts)}`);
  return parts.map((part) => recordOf(part) ?? {});
};

const ofKind = (parts: readonly Readonly<Record<string, unknown>>[], kind: string) =>
  parts.filter((part) => part.kind === kind);

const acceptProposal = async (
  daemon: DaemonEndpoints,
  human: Human,
  label: string,
  proposal: unknown,
) => {
  const created = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.control-change.create',
    { idempotencyKey: `idem-${label}`, callerRequestId: `caller-${label}`, proposal },
    `create-${label}`,
    { idempotencyKey: `idem-${label}`, requestId: `caller-${label}` },
  );
  const decided = await decideControlChange(daemon, human, created, 'accepted', label);
  expect(decided).toMatchObject({ output: { kind: 'decided', outcome: 'accepted' } });
  return decided;
};

const emergencyInput = (label: string, scope: Scope) => ({
  input: { idempotencyKey: `idem-${label}`, callerRequestId: `caller-${label}`, scope },
  envelope: { idempotencyKey: `idem-${label}`, requestId: `caller-${label}` },
});

const humanEmergency = async (
  daemon: DaemonEndpoints,
  human: Human,
  operation: 'stop' | 'resume',
  label: string,
  scope: Scope,
) => {
  await acceptProposal(daemon, human, `grant-${label}`, {
    kind: 'grant_emergency_authority',
    capability: operation,
    scope,
  });
  const { input, envelope } = emergencyInput(label, scope);
  const result = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    `authority.emergency.${operation}`,
    input,
    label,
    envelope,
  );
  expect(result).toMatchObject({
    output: { kind: operation === 'stop' ? 'stopped' : 'resumed' },
  });
};

const alterDatabase = (layout: CompositionLayout, sql: string): void => {
  const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
    fileMustExist: true,
    timeout: 5_000,
  });
  try {
    database.pragma('ignore_check_constraints = ON');
    database.pragma('foreign_keys = OFF');
    database.exec(sql);
  } finally {
    database.close();
  }
};

const principalIdOf = async (daemon: DaemonEndpoints, credentialSecret: string) =>
  textField(
    recordOf(outputOf(await invokeSecret(daemon, credentialSecret, 'identity.self.read', {})))
      ?.principal,
    'principalId',
  );

const selfStop = async (
  daemon: DaemonEndpoints,
  credentialSecret: string,
  principalKind: 'agent' | 'automation',
  label: string,
) => {
  const principalId = await principalIdOf(daemon, credentialSecret);
  const { input, envelope } = emergencyInput(label, {
    kind: 'self',
    principalKind,
    principalId,
  });
  const result = await invokeSecret(
    daemon,
    credentialSecret,
    'authority.emergency.stop',
    input,
    envelope,
  );
  expect(result).toMatchObject({ output: { kind: 'stopped' } });
  return `self:${principalKind}:${principalId}`;
};

const issueCredential = async (
  daemon: DaemonEndpoints,
  human: Human,
  principalKind: 'agent' | 'automation',
  label: string,
) => {
  const decided = await acceptProposal(daemon, human, label, {
    kind: 'issue_credential',
    principalKind,
    displayName: label,
    scopes: ['audit:read'],
  });
  const credentialId = textField(recordOf(decided)?.output, 'credentialId');
  const revealed = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.issuance-secret.reveal',
    { credentialId },
    `reveal-${label}`,
  );
  return textField(recordOf(revealed)?.output, 'secret');
};

const humanDoctor = async (daemon: DaemonEndpoints, human: Human, label: string) =>
  partsOf(await invokeOperation(daemon, human.privateKey, human.session, 'doctor.read', {}, label));

const agentDoctor = async (daemon: DaemonEndpoints, credentialSecret: string) =>
  partsOf(await invokeSecret(daemon, credentialSecret, 'doctor.read', {}));

const listedScopeKeys = async (daemon: DaemonEndpoints, credentialSecret: string) => {
  const restrictions = outputOf(
    await invokeSecret(daemon, credentialSecret, 'authority.emergency.list', {}),
  ).restrictions;
  if (!Array.isArray(restrictions)) throw new Error('authority.emergency.list returned none');
  return restrictions.map((restriction) => textField(restriction, 'scopeKey')).toSorted();
};

describe('doctor.read emergency stop and restart hold parts on the composed daemon', () => {
  it('counts only the outstanding actions across a stop and settlement and scopes each agent to its own actions', async () => {
    let settle = false;
    let workingId = '';
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...recordingVenue([], {
        submit: ({ actionId }) =>
          actionId === workingId
            ? Effect.succeed(workingOrder(actionId))
            : Effect.fail(new ExecutionUncertain({ reason: 'lost response' })),
        lookup: (id) =>
          settle ? { kind: 'found', evidence: fullFill(id) } : { kind: 'unavailable' },
      }),
    });
    const human = await authenticateHuman(daemon, 'global');
    const workingAgent = await issueAgent(daemon, human, 'working', M3_AGENT_SCOPES);
    const uncertainAgent = await issueAgent(daemon, human, 'lost', M3_AGENT_SCOPES);
    const unscopedAgent = await issueAgent(
      daemon,
      human,
      'no-read',
      M3_AGENT_SCOPES.filter((scope) => scope !== 'actions:read'),
    );
    const working = await planAndPropose(daemon, workingAgent.credentialSecret, 'working-order');
    workingId = working.actionId;
    const lost = await planAndPropose(daemon, uncertainAgent.credentialSecret, 'lost-order');
    const hidden = await planAndPropose(daemon, unscopedAgent.credentialSecret, 'unscoped-order');
    const actions = (parts: ReturnType<typeof partsOf>) => ofKind(parts, 'actions');
    expect(actions(await humanDoctor(daemon, human, 'approvals-only'))).toEqual([]);
    for (const proposal of [working, lost, hidden]) {
      await approveProposal(daemon, human, proposal.actionId);
    }
    const states = async () => {
      const output = outputOf(
        await invokeOperation(
          daemon,
          human.privateKey,
          human.session,
          'action.list',
          {},
          randomUUID(),
        ),
      );
      if (!Array.isArray(output.actions)) throw new Error('missing actions');
      return output.actions.map((item) => recordOf(item)?.state).toSorted();
    };
    await vi.waitFor(
      async () =>
        expect(await states()).toEqual([
          'executing',
          'reconciliation_required',
          'reconciliation_required',
        ]),
      { timeout: 30_000, interval: 200 },
    );
    const pending = (count: number) => [
      {
        kind: 'actions',
        state: 'awaiting_reconciliation',
        cause: 'actions_awaiting_reconciliation',
        count,
        needsAction: true,
        step: 'Run `stendar actions list`.',
      },
    ];
    expect(actions(await humanDoctor(daemon, human, 'before-stop'))).toEqual(pending(3));
    await humanEmergency(daemon, human, 'stop', 'pending-stop', { kind: 'global' });
    expect(actions(await humanDoctor(daemon, human, 'after-stop'))).toEqual(pending(3));
    for (const viewer of [workingAgent, uncertainAgent]) {
      expect(actions(await agentDoctor(daemon, viewer.credentialSecret))).toEqual(pending(1));
    }
    expect(actions(await agentDoctor(daemon, unscopedAgent.credentialSecret))).toEqual([]);
    settle = true;
    await vi.waitFor(
      async () => expect(await states()).toEqual(['succeeded', 'succeeded', 'succeeded']),
      { timeout: 30_000, interval: 200 },
    );
    expect(actions(await humanDoctor(daemon, human, 'after-fill'))).toEqual([]);
  }, 180_000);

  it('reports a stop a human placed as stop_by_human with no action needed and the resume step for its scope, until the human resumes it', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const bindingId = `b${'7'.repeat(127)}`;
    const scope = { kind: 'connector', bindingId } as const;

    await humanEmergency(daemon, human, 'stop', 'human-stop', scope);

    expect(ofKind(await humanDoctor(daemon, human, 'doctor-stopped'), 'emergency_stop')).toEqual([
      {
        kind: 'emergency_stop',
        subjectId: `connector:${bindingId}`,
        state: 'stopped',
        cause: 'stop_by_human',
        needsAction: false,
        step: resumeStep(`connector:${bindingId}`),
      },
    ]);

    await humanEmergency(daemon, human, 'resume', 'human-resume', scope);

    expect(ofKind(await humanDoctor(daemon, human, 'doctor-resumed'), 'emergency_stop')).toEqual(
      [],
    );
  }, 180_000);

  it('reports a stop it cannot read, or whose record it cannot read, as stop_unreadable with the step that records it again, and one whose scope it cannot read as stop_scope_unreadable', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const human = await authenticateHuman(daemon, 'global');
    const scope = { kind: 'connector', bindingId: 'binding-a' } as const;
    await humanEmergency(daemon, human, 'stop', 'unreadable-stop', scope);
    const damage = (change: string) =>
      alterDatabase(
        layout,
        `DROP TRIGGER IF EXISTS stendar_authority_emergency_standings_follows_records; UPDATE stendar_authority_emergency_standings SET ${change}`,
      );
    const stops = async (label: string) =>
      ofKind(await humanDoctor(daemon, human, label), 'emergency_stop');

    alterDatabase(
      layout,
      "DROP TRIGGER stendar_authority_emergency_restrictions_kept_update; PRAGMA ignore_check_constraints = ON; UPDATE stendar_authority_emergency_restrictions SET recorded_at = 'yesterday'",
    );
    expect(await stops('record-lost')).toEqual([
      {
        kind: 'emergency_stop',
        subjectId: 'connector:binding-a',
        state: 'stopped',
        cause: 'stop_unreadable',
        needsAction: true,
        step: 'Run `stendar emergency stop --scope connector:binding-a` to record the stop again. Resume it when you want work to continue.',
      },
    ]);

    damage("stop_number = 'none'");
    expect(await stops('unreadable')).toEqual([
      {
        kind: 'emergency_stop',
        subjectId: 'connector:binding-a',
        state: 'unreadable',
        cause: 'stop_unreadable',
        needsAction: true,
        step: 'Run `stendar emergency stop --scope connector:binding-a` to record the stop again. Resume it when you want work to continue.',
      },
    ]);

    damage("scope_key = 'nowhere'");
    expect(await stops('unreadable-scope')).toEqual([
      {
        kind: 'emergency_stop',
        state: 'unreadable',
        cause: 'stop_scope_unreadable',
        needsAction: true,
      },
    ]);
  }, 180_000);

  it('ends waiting work that a stop covered but could not cancel when the daemon starts again, also after a resume', async () => {
    const layout = temporaryLayout();
    const start = () => startInProcessDaemon({ layout, ...recordingVenue([]) });
    const first = await start();
    const human = await authenticateHuman(first, 'global');
    const agent = await issueAgent(first, human, 'waiting', M3_AGENT_SCOPES);
    const { actionId } = await planAndPropose(first, agent.credentialSecret, 'waiting-order');
    alterDatabase(
      layout,
      "CREATE TRIGGER no_cancelling BEFORE UPDATE ON stendar_actions_records WHEN NEW.state = 'cancelled' BEGIN SELECT RAISE(ABORT, 'no'); END",
    );
    await humanEmergency(first, human, 'stop', 'interrupted-stop', { kind: 'global' });
    await humanEmergency(first, human, 'resume', 'early-resume', { kind: 'global' });
    const read = async (daemon: DaemonEndpoints) =>
      recordOf(
        outputOf(await invokeSecret(daemon, agent.credentialSecret, 'action.read', { actionId }))
          .action,
      );
    expect(await read(first)).toMatchObject({ state: 'awaiting_approval' });
    await first.stop();
    alterDatabase(layout, 'DROP TRIGGER no_cancelling');

    const second = await start();

    await vi.waitFor(
      async () =>
        expect(await read(second)).toMatchObject({
          state: 'cancelled',
          terminalCause: 'emergency_stop',
        }),
      { timeout: 30_000, interval: 200 },
    );
  }, 180_000);

  it('reports an agent self-stop as stop_by_agent and an automation self-stop as stop_by_automation, each needing action, to the human', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const agentSecret = await issueCredential(daemon, human, 'agent', 'doctor-stopping-agent');
    const automationSecret = await issueCredential(
      daemon,
      human,
      'automation',
      'doctor-stopping-automation',
    );

    const agentScope = await selfStop(daemon, agentSecret, 'agent', 'agent-stop');
    const automationScope = await selfStop(
      daemon,
      automationSecret,
      'automation',
      'automation-stop',
    );

    const stops = ofKind(await humanDoctor(daemon, human, 'doctor-self-stops'), 'emergency_stop');
    expect(stops).toHaveLength(2);
    expect(stops).toContainEqual({
      kind: 'emergency_stop',
      subjectId: agentScope,
      state: 'stopped',
      cause: 'stop_by_agent',
      needsAction: true,
      step: resumeStep(agentScope),
    });
    expect(stops).toContainEqual({
      kind: 'emergency_stop',
      subjectId: automationScope,
      state: 'stopped',
      cause: 'stop_by_automation',
      needsAction: true,
      step: resumeStep(automationScope),
    });
  }, 180_000);

  it('shows an agent only the stops authority.emergency.list gives it, without the resume step', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const agentSecret = await issueCredential(daemon, human, 'agent', 'doctor-viewing-agent');
    const otherAgentSecret = await issueCredential(daemon, human, 'agent', 'doctor-other-agent');
    const automationSecret = await issueCredential(
      daemon,
      human,
      'automation',
      'doctor-other-automation',
    );

    await humanEmergency(daemon, human, 'stop', 'connector-stop', {
      kind: 'connector',
      bindingId: 'shared-binding',
    });
    await humanEmergency(daemon, human, 'stop', 'workspace-stop', {
      kind: 'workspace',
      workspaceId: 'another-workspace',
    });
    const ownScope = await selfStop(daemon, agentSecret, 'agent', 'own-stop');
    await selfStop(daemon, otherAgentSecret, 'agent', 'other-agent-stop');
    await selfStop(daemon, automationSecret, 'automation', 'other-automation-stop');

    const stops = ofKind(await agentDoctor(daemon, agentSecret), 'emergency_stop');
    const listed = await listedScopeKeys(daemon, agentSecret);

    expect(listed).toEqual(['connector:shared-binding', ownScope].toSorted());
    expect(stops.map((part) => part.subjectId).toSorted()).toEqual(listed);
    expect(stops).toContainEqual({
      kind: 'emergency_stop',
      subjectId: 'connector:shared-binding',
      state: 'stopped',
      cause: 'stop_by_human',
      needsAction: false,
    });
    expect(stops).toContainEqual({
      kind: 'emergency_stop',
      subjectId: ownScope,
      state: 'stopped',
      cause: 'stop_by_agent',
      needsAction: true,
    });
  }, 180_000);

  it('names each amount under a limit that cannot be read, and the action if its ID can be read, to the human and never to an agent', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const human = await authenticateHuman(daemon, 'global');
    const agentSecret = await issueCredential(daemon, human, 'agent', 'doctor-limits-agent');
    const actionId = `act_${'5'.repeat(32)}`;

    expect(ofKind(await humanDoctor(daemon, human, 'doctor-readable'), 'limit_record')).toEqual([]);
    alterDatabase(
      layout,
      `INSERT INTO stendar_authority_usage VALUES
        ('${actionId}', 'policy_rule', 'budget', 1, '5', 1, 0, 'outcome', 'no date'),
        ('no action', 'policy_rule', 'budget', 1, '5', 1, 0, 'outcome', '2026-10-08T12:00:00.000Z')`,
    );

    const unreadable = {
      kind: 'limit_record',
      state: 'unreadable',
      cause: 'limit_record_unreadable',
      needsAction: true,
      step: 'Run `stendar actions list` to see the orders that wait.',
    };
    expect(ofKind(await humanDoctor(daemon, human, 'doctor-unreadable'), 'limit_record')).toEqual([
      { ...unreadable, subjectId: 'stendar_authority_usage row 1', subjectLabel: actionId },
      { ...unreadable, subjectId: 'stendar_authority_usage row 2' },
    ]);
    expect(ofKind(await agentDoctor(daemon, agentSecret), 'limit_record')).toEqual([]);
  }, 180_000);

  it('reports the restart hold as restart_hold_on with the step that clears it to the human, never to an agent, and drops it once cleared', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const agentSecret = await issueCredential(daemon, human, 'agent', 'doctor-hold-agent');

    expect(ofKind(await humanDoctor(daemon, human, 'doctor-hold-off'), 'restart_hold')).toEqual([]);
    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'action.restart-hold.set',
      { expectedVersion: 0 },
      'set-restart-hold',
    );

    expect(ofKind(await humanDoctor(daemon, human, 'doctor-hold-on'), 'restart_hold')).toEqual([
      {
        kind: 'restart_hold',
        state: 'on',
        cause: 'restart_hold_on',
        needsAction: false,
        step: restartHoldStep,
      },
    ]);
    expect(ofKind(await agentDoctor(daemon, agentSecret), 'restart_hold')).toEqual([]);

    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'action.restart-hold.clear',
      { expectedVersion: 1 },
      'clear-restart-hold',
    );

    expect(ofKind(await humanDoctor(daemon, human, 'doctor-hold-cleared'), 'restart_hold')).toEqual(
      [],
    );
  }, 180_000);
});
