import Database from 'better-sqlite3';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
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
import { issueAgent, type Human } from './exchange-lifecycle-flow.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(() => cleanupCompositionHarness());

const globalScope = { kind: 'global' } as const;

const readRows = (layout: CompositionLayout, sql: string, ...parameters: unknown[]) => {
  const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return database.prepare(sql).all(...parameters) as Record<string, unknown>[];
  } finally {
    database.close();
  }
};

const confirmationRows = (layout: CompositionLayout) =>
  readRows(
    layout,
    'SELECT id, operation_id, state FROM stendar_identity_owner_confirmations ORDER BY created_at, id',
  );

const confirmationAudits = (layout: CompositionLayout) =>
  readRows(
    layout,
    "SELECT event_type, actor_id FROM stendar_audit_records WHERE event_type LIKE 'identity.owner.confirmation.%' ORDER BY ordinal",
  );

const outputOf = (result: unknown) => recordOf(recordOf(result)?.output);

const owned = (daemon: DaemonEndpoints, human: Human, operationId: string, input: unknown) =>
  invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    operationId,
    input,
    `${operationId}-${String(Date.now())}-${String(Math.random()).slice(2)}`,
  );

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
};

const emergencyRequest = (label: string) => ({
  input: {
    idempotencyKey: `idem-${label}`,
    callerRequestId: `caller-${label}`,
    scope: globalScope,
  },
  envelope: { idempotencyKey: `idem-${label}`, requestId: `caller-${label}` },
});

const stopEverything = async (daemon: DaemonEndpoints, owner: Human) => {
  for (const capability of ['stop', 'resume'] as const) {
    await acceptProposal(daemon, owner, `grant-${capability}`, {
      kind: 'grant_emergency_authority',
      capability,
      scope: globalScope,
    });
  }
  const { input, envelope } = emergencyRequest('owner-stop');
  const stopped = await invokeOperation(
    daemon,
    owner.privateKey,
    owner.session,
    'authority.emergency.stop',
    input,
    'owner-stop',
    envelope,
  );
  expect(stopped).toMatchObject({ output: { kind: 'stopped' } });
};

const activeStops = async (daemon: DaemonEndpoints, owner: Human) => {
  const restrictions = outputOf(
    await owned(daemon, owner, 'authority.emergency.list', {}),
  )?.restrictions;
  return Array.isArray(restrictions) ? restrictions.length : -1;
};

const linkUnrestricted = async (daemon: DaemonEndpoints, owner: Human, agent: LinkedAgent) => {
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const previewed = outputOf(
    await owned(daemon, owner, 'identity.owner.association.offer.preview', {
      credentialId: agent.credentialId,
      expiresAt,
    }),
  );
  const termsDigest = textField(previewed, 'termsDigest');
  const offered = outputOf(
    await owned(daemon, owner, 'identity.owner.association.offer.create', {
      credentialId: agent.credentialId,
      expiresAt,
      termsDigest,
      confirmation: 'same-computer',
    }),
  );
  const offerId = textField(recordOf(offered?.offer), 'offerId');
  const accepted = await invokeSecret(
    daemon,
    agent.credentialSecret,
    'identity.owner.association.offer.accept',
    { offerId, termsDigest },
  );
  expect(outputOf(accepted)?.kind, JSON.stringify(accepted)).toBe('accepted');
};

interface LinkedAgent {
  readonly credentialId: string;
  readonly credentialSecret: string;
}

const askToResume = async (daemon: DaemonEndpoints, agent: LinkedAgent, label: string) => {
  const { input, envelope } = emergencyRequest(label);
  return invokeSecret(
    daemon,
    agent.credentialSecret,
    'authority.emergency.resume',
    input,
    envelope,
  );
};

const waitingConfirmation = (asked: unknown): string => {
  const record = recordOf(
    recordOf((recordOf(asked)?.nextActions as readonly unknown[] | undefined)?.[0])?.record,
  );
  expect(recordOf(asked)).toMatchObject({
    kind: 'invocation-rejected',
    code: 'OWNER_CONFIRMATION_REQUIRED',
  });
  expect(record?.recordType).toBe('owner-confirmation');
  return textField(record, 'recordId');
};

describe('owner confirmations for a linked agent', () => {
  it("turns a linked agent's resume into a waiting ask that changes nothing, and resumes exactly as asked only when the owner confirms it", async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, owner, 'linked-agent', ['emergency:request-resume']);
    await linkUnrestricted(daemon, owner, agent);
    await stopEverything(daemon, owner);

    const confirmationId = waitingConfirmation(await askToResume(daemon, agent, 'agent-resume'));
    expect(await activeStops(daemon, owner)).toBe(1);

    const listed = outputOf(await owned(daemon, owner, 'identity.owner.confirmations.list', {}));
    expect(listed).toEqual({
      kind: 'listed',
      confirmations: [
        matching.objectContaining({
          confirmationId,
          operationId: 'authority.emergency.resume',
          credentialId: agent.credentialId,
          state: 'pending',
        }),
      ],
      more: false,
    });
    const inputDigest = textField(
      (listed?.confirmations as readonly unknown[] | undefined)?.[0],
      'inputDigest',
    );

    expect(
      outputOf(
        await owned(daemon, owner, 'identity.owner.confirmation.confirm', {
          confirmationId,
          inputDigest: '0'.repeat(64),
        }),
      ),
    ).toEqual({ kind: 'rejected', reason: 'input-changed' });
    expect(await activeStops(daemon, owner)).toBe(1);

    expect(
      outputOf(
        await owned(daemon, owner, 'identity.owner.confirmation.confirm', {
          confirmationId,
          inputDigest,
        }),
      ),
    ).toEqual({
      kind: 'confirmed',
      confirmation: matching.objectContaining({ confirmationId, state: 'confirmed' }),
      invocation: { kind: 'succeeded', resultKind: 'resumed' },
    });
    expect(await activeStops(daemon, owner)).toBe(0);
    expect(
      outputOf(
        await owned(daemon, owner, 'identity.owner.confirmation.confirm', {
          confirmationId,
          inputDigest,
        }),
      ),
    ).toEqual({ kind: 'rejected', reason: 'not-pending' });
    expect(confirmationAudits(layout)).toEqual([
      {
        event_type: 'identity.owner.confirmation.requested',
        actor_id: matching.stringMatching(/^cra_/u),
      },
      { event_type: 'identity.owner.confirmation.confirmed', actor_id: owner.humanId },
    ]);
    await daemon.stop();
  }, 180_000);

  it('asks the owner when a linked agent turns on card approvals for its own credential, and decides for the owner when it names another agent', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const linked = await issueAgent(daemon, owner, 'linked-agent', [
      'approvals:set-agent-card-approvals',
    ]);
    const other = await issueAgent(daemon, owner, 'other-agent', ['audit:read']);
    await linkUnrestricted(daemon, owner, linked);
    const turnOn = (credentialId: string) =>
      invokeSecret(daemon, linked.credentialSecret, 'authority.agent-card-approvals.set', {
        credentialId,
        approvals: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
        expectedVersion: 0,
      });

    const forOther = recordOf(await turnOn(other.credentialId));
    expect(forOther?.kind, JSON.stringify(forOther)).not.toBe('invocation-rejected');
    expect(confirmationRows(layout)).toEqual([]);

    const confirmationId = waitingConfirmation(await turnOn(linked.credentialId));
    expect(confirmationRows(layout)).toEqual([
      { id: confirmationId, operation_id: 'authority.agent-card-approvals.set', state: 'pending' },
    ]);
    await daemon.stop();
  }, 180_000);

  it("shows the owner, in the offer, each owner decision the credential's scopes reach and which ones still ask the owner, and none for a credential without those scopes", async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const deciding = await issueAgent(daemon, owner, 'deciding-agent', [
      'actions:clear-restart-hold',
      'approvals:set-agent-card-approvals',
      'approvals:set-card-cap',
      'approvals:set-settings',
      'emergency:enable-self-stop',
      'emergency:request-resume',
    ]);
    const reading = await issueAgent(daemon, owner, 'reading-agent', ['audit:read']);
    const termsFor = async (credentialId: string) =>
      recordOf(
        outputOf(
          await owned(daemon, owner, 'identity.owner.association.offer.preview', {
            credentialId,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          }),
        )?.terms,
      );

    expect(await termsFor(deciding.credentialId)).toMatchObject({
      revision: 2,
      ownerDecisions: [
        { operationId: 'action.restart-hold.clear', ownerConfirms: 'never' },
        {
          operationId: 'authority.agent-card-approvals.set',
          ownerConfirms: 'when-input-credential-is-the-caller',
        },
        { operationId: 'authority.approval-settings.set', ownerConfirms: 'never' },
        { operationId: 'authority.card-approval-cap.set', ownerConfirms: 'never' },
        { operationId: 'authority.emergency.resume', ownerConfirms: 'always' },
        { operationId: 'authority.emergency.self-stop.enable', ownerConfirms: 'never' },
      ],
    });
    expect(await termsFor(reading.credentialId)).toMatchObject({ ownerDecisions: [] });
    await daemon.stop();
  }, 180_000);

  it('leaves the stop in place when the owner declines, and records no ask for an agent with no unrestricted link', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const unlinked = await issueAgent(daemon, owner, 'unlinked-agent', [
      'emergency:request-resume',
    ]);
    const linked = await issueAgent(daemon, owner, 'linked-agent', ['emergency:request-resume']);
    await linkUnrestricted(daemon, owner, linked);
    await stopEverything(daemon, owner);

    expect(recordOf(await askToResume(daemon, unlinked, 'unlinked-resume'))).toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_UNAVAILABLE',
    });
    expect(confirmationRows(layout)).toEqual([]);

    const confirmationId = waitingConfirmation(await askToResume(daemon, linked, 'linked-resume'));
    expect(
      outputOf(
        await owned(daemon, owner, 'identity.owner.confirmation.decline', { confirmationId }),
      ),
    ).toEqual({
      kind: 'declined',
      confirmation: matching.objectContaining({ confirmationId, state: 'declined' }),
    });
    expect(await activeStops(daemon, owner)).toBe(1);
    expect(confirmationRows(layout)).toEqual([
      { id: confirmationId, operation_id: 'authority.emergency.resume', state: 'declined' },
    ]);
    expect(outputOf(await owned(daemon, owner, 'identity.owner.confirmations.list', {}))).toEqual({
      kind: 'listed',
      confirmations: [],
      more: false,
    });
    await daemon.stop();
  }, 180_000);
});
