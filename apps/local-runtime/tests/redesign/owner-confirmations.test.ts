import Database from 'better-sqlite3';
import path from 'node:path';
import * as fc from 'fast-check';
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
import {
  publishedOperation,
  publishedOperationIds,
} from '../fixtures/redesign/published-operations.js';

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

const associationOf = (layout: CompositionLayout, credentialId: string) =>
  readRows(
    layout,
    'SELECT id FROM stendar_identity_credential_associations WHERE credential_ref = ? AND revoked_at IS NULL',
    credentialId,
  )[0]?.id;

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

const offerLink = async (daemon: DaemonEndpoints, owner: Human, agent: LinkedAgent) => {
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
  return { offerId: textField(recordOf(offered?.offer), 'offerId'), termsDigest };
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

describe('owner confirmations for a linked credential', () => {
  it("turns a linked credential's resume into a waiting ask that changes nothing, and resumes exactly as asked only when the owner confirms it", async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, owner, 'linked-credential', [
      'emergency:request-resume',
    ]);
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
      nextAfter: null,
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

  it('asks the owner when a linked credential turns on card approvals for any credential, linked or not, and turns them on as the owner only once confirmed', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const linked = await issueAgent(daemon, owner, 'linked-credential', [
      'approvals:set-agent-card-approvals',
      'actions:approve-on-card',
    ]);
    const other = await issueAgent(daemon, owner, 'other-agent', ['actions:approve-on-card']);
    await linkUnrestricted(daemon, owner, linked);
    const versionOf = (credentialId: string) =>
      Number(
        readRows(
          layout,
          'SELECT version FROM stendar_authority_agent_card_approvals WHERE credential_id = ?',
          credentialId,
        )[0]?.version ?? 0,
      );
    const turnOff = (credentialId: string) =>
      owned(daemon, owner, 'authority.agent-card-approvals.set', {
        credentialId,
        approvals: { kind: 'off' },
        expectedVersion: versionOf(credentialId),
      });
    await turnOff(other.credentialId);
    await turnOff(linked.credentialId);
    const turnOn = (credentialId: string) =>
      invokeSecret(daemon, linked.credentialSecret, 'authority.agent-card-approvals.set', {
        credentialId,
        approvals: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
        expectedVersion: versionOf(credentialId),
      });

    for (const target of [other, linked]) {
      const before = versionOf(target.credentialId);
      const confirmationId = waitingConfirmation(await turnOn(target.credentialId));
      expect(versionOf(target.credentialId)).toBe(before);
      const listed = outputOf(
        await owned(daemon, owner, 'identity.owner.confirmations.list', { confirmationId }),
      );
      const ask = (listed?.confirmations as readonly unknown[] | undefined)?.[0];
      expect(
        outputOf(
          await owned(daemon, owner, 'identity.owner.confirmation.confirm', {
            confirmationId,
            inputDigest: textField(ask, 'inputDigest'),
          }),
        ),
      ).toMatchObject({ kind: 'confirmed', invocation: { kind: 'succeeded', resultKind: 'set' } });
      expect(
        readRows(
          layout,
          'SELECT state, set_by_human_id, set_through_association_id FROM stendar_authority_agent_card_approvals WHERE credential_id = ?',
          target.credentialId,
        ),
      ).toEqual([
        { state: 'on', set_by_human_id: owner.humanId, set_through_association_id: null },
      ]);
    }
    await daemon.stop();
  }, 180_000);

  it("shows the owner, in the offer, each read and owner decision the credential's scopes reach and which decisions still ask the owner, and none for a credential without those scopes", async () => {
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
      revision: 3,
      ownerReads: [
        'action.restart-hold.read',
        'authority.agent-card-approvals.list',
        'authority.approval-settings.read',
        'authority.card-approval-cap.read',
      ],
      ownerDecisions: [
        { operationId: 'action.restart-hold.clear', ownerConfirms: 'always' },
        {
          operationId: 'authority.agent-card-approvals.set',
          ownerConfirms: 'when-it-widens',
        },
        {
          operationId: 'authority.approval-settings.set',
          ownerConfirms: 'when-it-widens',
        },
        {
          operationId: 'authority.card-approval-cap.set',
          ownerConfirms: 'when-it-widens',
        },
        { operationId: 'authority.emergency.resume', ownerConfirms: 'always' },
        {
          operationId: 'authority.emergency.self-stop.enable',
          ownerConfirms: 'when-it-widens',
        },
      ],
    });
    expect(await termsFor(reading.credentialId)).toMatchObject({
      ownerReads: [],
      ownerDecisions: [],
    });
    await daemon.stop();
  }, 180_000);

  it('leaves the stop in place when the owner declines, and records no ask for an agent with no unrestricted link', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const unlinked = await issueAgent(daemon, owner, 'unlinked-credential', [
      'emergency:request-resume',
    ]);
    const linked = await issueAgent(daemon, owner, 'linked-credential', [
      'emergency:request-resume',
    ]);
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
      nextAfter: null,
    });
    await daemon.stop();
  }, 180_000);
});

describe('an ask to resume while the stops change', () => {
  const ownerEmergency = (
    daemon: DaemonEndpoints,
    owner: Human,
    operationId: string,
    label: string,
  ) => {
    const { input, envelope } = emergencyRequest(label);
    return invokeOperation(
      daemon,
      owner.privateKey,
      owner.session,
      operationId,
      input,
      label,
      envelope,
    );
  };

  it('changes nothing when a newer stop was recorded while the ask waited, and tells the owner a new request is needed', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, owner, 'linked-credential', [
      'emergency:request-resume',
    ]);
    await linkUnrestricted(daemon, owner, agent);
    await stopEverything(daemon, owner);
    const confirmationId = waitingConfirmation(await askToResume(daemon, agent, 'asked-early'));

    expect(
      await ownerEmergency(daemon, owner, 'authority.emergency.resume', 'owner-resume'),
    ).toMatchObject({ output: { kind: 'resumed' } });
    expect(
      await ownerEmergency(daemon, owner, 'authority.emergency.stop', 'owner-stop-again'),
    ).toMatchObject({ output: { kind: 'stopped' } });
    expect(await activeStops(daemon, owner)).toBe(1);

    const listed = outputOf(
      await owned(daemon, owner, 'identity.owner.confirmations.list', { confirmationId }),
    );
    const inputDigest = textField(
      (listed?.confirmations as readonly unknown[] | undefined)?.[0],
      'inputDigest',
    );
    const answered = outputOf(
      await owned(daemon, owner, 'identity.owner.confirmation.confirm', {
        confirmationId,
        inputDigest,
      }),
    );

    expect(await activeStops(daemon, owner)).toBe(1);
    expect(answered).toMatchObject({ kind: 'rejected', reason: 'state-changed' });
    await daemon.stop();
  }, 180_000);

  it('asks the owner to resume a scope that holds hundreds of stops, judged on their count, a digest of the whole list and the newest few, and lifts them all once confirmed', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    const owner = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, owner, 'linked-credential', [
      'emergency:request-resume',
    ]);
    await linkUnrestricted(daemon, owner, agent);
    await stopEverything(daemon, owner);
    const copies = 499;
    const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
      fileMustExist: true,
    });
    try {
      const columns = (
        database
          .prepare("SELECT name FROM pragma_table_info('stendar_authority_emergency_restrictions')")
          .all() as { readonly name: string }[]
      ).map(({ name }) => name);
      const first = database
        .prepare(
          "SELECT * FROM stendar_authority_emergency_restrictions WHERE event = 'stop' ORDER BY sequence DESC LIMIT 1",
        )
        .get() as Record<string, unknown>;
      const insert = database.prepare(
        `INSERT INTO stendar_authority_emergency_restrictions (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      );
      for (let index = 1; index <= copies; index += 1) {
        insert.run(
          ...columns.map((column) => {
            if (column === 'id') return `emr_${index.toString(16).padStart(32, '0')}`;
            if (column === 'sequence') return Number(first.sequence) + index;
            if (column === 'idempotency_key' || column === 'caller_request_id') {
              return `copied-stop-${String(index)}`;
            }
            return first[column];
          }),
        );
      }
    } finally {
      database.close();
    }
    const stopIds = readRows(
      layout,
      "SELECT id FROM stendar_authority_emergency_restrictions WHERE event = 'stop' ORDER BY sequence",
    ).map((row) => String(row.id));
    expect(stopIds).toHaveLength(copies + 1);

    const confirmationId = waitingConfirmation(await askToResume(daemon, agent, 'many-stops'));
    const judged = readRows(
      layout,
      'SELECT judged_fact_json FROM stendar_identity_owner_confirmations WHERE id = ?',
      confirmationId,
    )[0]?.judged_fact_json;
    expect(JSON.parse(String(judged))).toEqual({
      kind: 'read',
      value: {
        count: copies + 1,
        digest: matching.stringMatching(/^[0-9a-f]{64}$/u),
        newest: stopIds.slice(-5),
      },
    });

    const listed = outputOf(
      await owned(daemon, owner, 'identity.owner.confirmations.list', { confirmationId }),
    );
    const inputDigest = textField(
      (listed?.confirmations as readonly unknown[] | undefined)?.[0],
      'inputDigest',
    );
    expect(
      outputOf(
        await owned(daemon, owner, 'identity.owner.confirmation.confirm', {
          confirmationId,
          inputDigest,
        }),
      ),
    ).toMatchObject({ kind: 'confirmed', invocation: { kind: 'succeeded' } });
    expect(await activeStops(daemon, owner)).toBe(0);
    await daemon.stop();
  }, 180_000);
});

const allOwnerDecisionScopes = [
  'actions:clear-restart-hold',
  'approvals:set-agent-card-approvals',
  'approvals:set-card-cap',
  'approvals:set-settings',
  'emergency:enable-self-stop',
  'emergency:request-resume',
];

const versionIn = (layout: CompositionLayout, sql: string, ...parameters: unknown[]) =>
  Number(readRows(layout, sql, ...parameters)[0]?.version ?? 0);

const principalOf = (layout: CompositionLayout, credentialId: string) =>
  String(
    readRows(
      layout,
      'SELECT principal_id FROM stendar_identity_credentials WHERE id = ?',
      credentialId,
    )[0]?.principal_id,
  );

const settingVersion = (layout: CompositionLayout, settingKey: string) =>
  versionIn(
    layout,
    'SELECT version FROM stendar_authority_approval_settings WHERE setting_key = ?',
    settingKey,
  );
const capVersion = (layout: CompositionLayout) =>
  versionIn(layout, 'SELECT version FROM stendar_authority_card_approval_cap WHERE singleton = 1');
const cardVersion = (layout: CompositionLayout, credentialId: string) =>
  versionIn(
    layout,
    'SELECT version FROM stendar_authority_agent_card_approvals WHERE credential_id = ?',
    credentialId,
  );
const selfStopVersion = (layout: CompositionLayout, principalId: string) =>
  versionIn(
    layout,
    "SELECT version FROM stendar_authority_self_stop_settings WHERE principal_kind = 'agent' AND principal_id = ?",
    principalId,
  );
const holdVersion = (layout: CompositionLayout) =>
  versionIn(layout, 'SELECT version FROM stendar_actions_restart_hold WHERE singleton = 1');

const decidedRecords = (layout: CompositionLayout) =>
  readRows(
    layout,
    "SELECT actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'identity.owner.association.decided' ORDER BY ordinal",
  ).map((row) => ({
    actorId: row.actor_id,
    evidence: JSON.parse(String(row.evidence_json)) as Record<string, unknown>,
  }));

const lastChangeRecord = (layout: CompositionLayout, eventType: string) => {
  const row = readRows(
    layout,
    'SELECT actor_id, evidence_json FROM stendar_audit_records WHERE event_type = ? ORDER BY ordinal DESC LIMIT 1',
    eventType,
  )[0];
  return {
    actorId: row?.actor_id,
    evidence: JSON.parse(
      typeof row?.evidence_json === 'string' ? row.evidence_json : '{}',
    ) as Record<string, unknown>,
  };
};

interface DecisionSetting {
  readonly layout: CompositionLayout;
  readonly daemon: Awaited<ReturnType<typeof startInProcessDaemon>>;
  readonly owner: Human;
  readonly linked: LinkedAgent;
  readonly other: LinkedAgent;
}

const asAgent = (setting: DecisionSetting, operationId: string, input: unknown, label: string) =>
  operationId === 'authority.emergency.resume'
    ? askToResume(setting.daemon, setting.linked, label)
    : invokeSecret(setting.daemon, setting.linked.credentialSecret, operationId, input);

const decisionCases: Readonly<
  Record<
    string,
    {
      readonly prepare?: (setting: DecisionSetting) => Promise<void>;
      readonly input: (setting: DecisionSetting) => unknown;
      readonly asks: boolean;
      readonly changeEvent?: string;
      readonly setterTable?: string;
    }
  >
> = {
  'action.restart-hold.clear': {
    prepare: async ({ daemon, owner, layout }) => {
      await owned(daemon, owner, 'action.restart-hold.set', {
        expectedVersion: holdVersion(layout),
      });
    },
    input: ({ layout }) => ({ expectedVersion: holdVersion(layout) }),
    asks: true,
    changeEvent: 'action.restart-hold.set',
    setterTable: 'stendar_actions_restart_hold',
  },
  'authority.approval-settings.set': {
    input: ({ layout }) => ({
      settingKey: 'global',
      value: { kind: 'milliseconds', milliseconds: 60_000 },
      expectedVersion: settingVersion(layout, 'global'),
    }),
    asks: false,
    changeEvent: 'authority.approval-settings.set',
    setterTable: 'stendar_authority_approval_settings',
  },
  'authority.card-approval-cap.set': {
    input: ({ layout }) => ({
      cap: { kind: 'bounded', amount: '100' },
      expectedVersion: capVersion(layout),
    }),
    asks: false,
    changeEvent: 'authority.card-approval-cap.set',
    setterTable: 'stendar_authority_card_approval_cap',
  },
  'authority.agent-card-approvals.set': {
    prepare: async ({ daemon, owner, layout, other }) => {
      await owned(daemon, owner, 'authority.agent-card-approvals.set', {
        credentialId: other.credentialId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '10' },
          duration: { kind: 'no_end' },
        },
        expectedVersion: cardVersion(layout, other.credentialId),
      });
    },
    input: ({ layout, other }) => ({
      credentialId: other.credentialId,
      approvals: {
        kind: 'on',
        cap: { kind: 'bounded', amount: '5' },
        duration: { kind: 'no_end' },
      },
      expectedVersion: cardVersion(layout, other.credentialId),
    }),
    asks: false,
    changeEvent: 'authority.agent-card-approvals.set',
    setterTable: 'stendar_authority_agent_card_approvals',
  },
  'authority.emergency.self-stop.enable': {
    prepare: async ({ daemon, owner, layout, other }) => {
      const principalId = principalOf(layout, other.credentialId);
      await owned(daemon, owner, 'authority.emergency.self-stop.enable', {
        principalKind: 'agent',
        principalId,
        expectedVersion: selfStopVersion(layout, principalId),
      });
    },
    input: ({ layout, other }) => {
      const principalId = principalOf(layout, other.credentialId);
      return {
        principalKind: 'agent',
        principalId,
        expectedVersion: selfStopVersion(layout, principalId),
      };
    },
    asks: false,
    changeEvent: 'authority.emergency.self-stop.configure',
    setterTable: 'stendar_authority_self_stop_settings',
  },
  'authority.emergency.resume': { input: () => undefined, asks: true },
};

const ownerDecisionOperationIds = () =>
  publishedOperationIds.filter((operationId) => {
    const access = recordOf(recordOf(publishedOperation(operationId).artifact)?.access);
    return access?.ownerDecisionThrough !== undefined;
  });

const startDecisionSetting = async (): Promise<DecisionSetting> => {
  const layout = temporaryLayout();
  const daemon = await startInProcessDaemon({ layout });
  const owner = await authenticateHuman(daemon, 'global');
  const linked = await issueAgent(daemon, owner, 'linked-credential', [
    ...allOwnerDecisionScopes,
    'actions:approve-on-card',
  ]);
  const other = await issueAgent(daemon, owner, 'other-agent', ['actions:approve-on-card']);
  await linkUnrestricted(daemon, owner, linked);
  for (const agent of [linked, other]) {
    await owned(daemon, owner, 'authority.agent-card-approvals.set', {
      credentialId: agent.credentialId,
      approvals: { kind: 'off' },
      expectedVersion: cardVersion(layout, agent.credentialId),
    });
  }
  return { layout, daemon, owner, linked, other };
};

describe('owner decisions a linked credential makes, judged by their effect', () => {
  it('runs every contract with an owner decision as a linked credential: each commits under the association, or asks the owner and commits as the owner once confirmed', async () => {
    expect([...ownerDecisionOperationIds()].sort()).toEqual(Object.keys(decisionCases).sort());
    const setting = await startDecisionSetting();
    const association = associationOf(setting.layout, setting.linked.credentialId);
    for (const [operationId, decision] of Object.entries(decisionCases)) {
      await decision.prepare?.(setting);
      const answered = await asAgent(
        setting,
        operationId,
        decision.input(setting),
        `every-${operationId}`,
      );
      if (decision.asks) {
        const confirmationId = waitingConfirmation(answered);
        if (decision.changeEvent === undefined) continue;
        const before = lastChangeRecord(setting.layout, String(decision.changeEvent));
        const listed = outputOf(
          await owned(setting.daemon, setting.owner, 'identity.owner.confirmations.list', {
            confirmationId,
          }),
        );
        const inputDigest = textField(
          (listed?.confirmations as readonly unknown[] | undefined)?.[0],
          'inputDigest',
        );
        expect(
          outputOf(
            await owned(setting.daemon, setting.owner, 'identity.owner.confirmation.confirm', {
              confirmationId,
              inputDigest,
            }),
          ),
          operationId,
        ).toMatchObject({ kind: 'confirmed', invocation: { kind: 'succeeded' } });
        const after = lastChangeRecord(setting.layout, String(decision.changeEvent));
        expect(after, operationId).not.toEqual(before);
        expect(after.actorId, operationId).toBe(setting.owner.humanId);
        continue;
      }
      expect(recordOf(answered)?.kind, `${operationId} ${JSON.stringify(answered)}`).toBe(
        'normalized-result',
      );
      expect(lastChangeRecord(setting.layout, String(decision.changeEvent)), operationId).toEqual({
        actorId: association,
        evidence: matching.objectContaining({
          decidedForOwnerId: setting.owner.humanId,
          throughAssociationId: association,
        }),
      });
      const decided = decidedRecords(setting.layout).at(-1);
      expect(decided, operationId).toEqual({
        actorId: association,
        evidence: matching.objectContaining({ operationId, outcome: matching.any(String) }),
      });
      expect(
        lastChangeRecord(setting.layout, String(decision.changeEvent)).evidence.decisionRecordId,
      ).toBeDefined();
      expect(
        readRows(
          setting.layout,
          `SELECT set_through_association_id FROM ${String(decision.setterTable)} WHERE set_through_association_id IS NOT NULL`,
        ),
        operationId,
      ).not.toEqual([]);
    }
    await setting.daemon.stop();
  }, 300_000);

  it('asks the owner, and changes nothing, when a change would widen what a linked credential may do, even with an effect type set apart, and decides directly when it narrows it', async () => {
    const setting = await startDecisionSetting();
    const { layout, daemon, owner, linked } = setting;
    const linkedPrincipal = principalOf(layout, linked.credentialId);
    await owned(daemon, owner, 'authority.agent-card-approvals.set', {
      credentialId: linked.credentialId,
      approvals: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
      expectedVersion: cardVersion(layout, linked.credentialId),
    });
    await owned(daemon, owner, 'authority.card-approval-cap.set', {
      cap: { kind: 'bounded', amount: '100' },
      expectedVersion: capVersion(layout),
    });
    await owned(daemon, owner, 'authority.emergency.self-stop.disable', {
      principalKind: 'agent',
      principalId: linkedPrincipal,
      expectedVersion: selfStopVersion(layout, linkedPrincipal),
    });
    await owned(daemon, owner, 'authority.approval-settings.set', {
      settingKey: 'effect_type:any_other_effect_type',
      value: { kind: 'milliseconds', milliseconds: 60_000 },
      expectedVersion: settingVersion(layout, 'effect_type:any_other_effect_type'),
    });
    const raises = [
      [
        'authority.card-approval-cap.set',
        () => ({ cap: { kind: 'bounded', amount: '200' }, expectedVersion: capVersion(layout) }),
      ],
      [
        'authority.card-approval-cap.set',
        () => ({ cap: { kind: 'unbounded' }, expectedVersion: capVersion(layout) }),
      ],
      [
        'authority.approval-settings.set',
        () => ({
          settingKey: 'global',
          value: { kind: 'no_expiry' },
          expectedVersion: settingVersion(layout, 'global'),
        }),
      ],
      [
        'authority.approval-settings.set',
        () => ({
          settingKey: 'effect_type:trade',
          value: { kind: 'milliseconds', milliseconds: 3_600_000 },
          expectedVersion: settingVersion(layout, 'effect_type:trade'),
        }),
      ],
      [
        'authority.emergency.self-stop.enable',
        () => ({
          principalKind: 'agent',
          principalId: linkedPrincipal,
          expectedVersion: selfStopVersion(layout, linkedPrincipal),
        }),
      ],
    ] as const;
    for (const [operationId, input] of raises) {
      const versions = [
        capVersion(layout),
        settingVersion(layout, 'global'),
        selfStopVersion(layout, linkedPrincipal),
      ];
      waitingConfirmation(
        await invokeSecret(daemon, linked.credentialSecret, operationId, input()),
      );
      expect(
        [
          capVersion(layout),
          settingVersion(layout, 'global'),
          selfStopVersion(layout, linkedPrincipal),
        ],
        operationId,
      ).toEqual(versions);
    }
    const lowers = [
      [
        'authority.card-approval-cap.set',
        () => ({ cap: { kind: 'bounded', amount: '50' }, expectedVersion: capVersion(layout) }),
      ],
      [
        'authority.approval-settings.set',
        () => ({
          settingKey: 'global',
          value: { kind: 'milliseconds', milliseconds: 60_000 },
          expectedVersion: settingVersion(layout, 'global'),
        }),
      ],
      [
        'authority.agent-card-approvals.set',
        () => ({
          credentialId: linked.credentialId,
          approvals: { kind: 'off' },
          expectedVersion: cardVersion(layout, linked.credentialId),
        }),
      ],
    ] as const;
    for (const [operationId, input] of lowers) {
      expect(
        recordOf(await invokeSecret(daemon, linked.credentialSecret, operationId, input()))?.kind,
        operationId,
      ).toBe('normalized-result');
    }
    await daemon.stop();
  }, 300_000);

  it('keeps one waiting ask per request, shows the agent it came from, and ends it with the link', async () => {
    const setting = await startDecisionSetting();
    const { layout, daemon, owner, linked } = setting;
    await stopEverything(daemon, owner);
    const first = waitingConfirmation(await askToResume(daemon, linked, 'same-resume'));
    expect(waitingConfirmation(await askToResume(daemon, linked, 'same-resume'))).toBe(first);
    expect(confirmationRows(layout)).toHaveLength(1);
    const listed = outputOf(await owned(daemon, owner, 'identity.owner.confirmations.list', {}));
    expect(listed).toEqual({
      kind: 'listed',
      confirmations: [
        matching.objectContaining({
          confirmationId: first,
          credentialId: linked.credentialId,
          agentId: principalOf(layout, linked.credentialId),
        }),
      ],
      nextAfter: null,
    });
    const inputDigest = textField(
      (listed?.confirmations as readonly unknown[] | undefined)?.[0],
      'inputDigest',
    );
    const association = String(associationOf(layout, linked.credentialId));
    const version = versionIn(
      layout,
      'SELECT version FROM stendar_identity_credential_associations WHERE id = ?',
      association,
    );
    expect(
      outputOf(
        await owned(daemon, owner, 'identity.owner.association.revoke', {
          associationId: association,
          expectedVersion: version,
        }),
      )?.kind,
    ).toBe('revoked');
    expect(outputOf(await owned(daemon, owner, 'identity.owner.confirmations.list', {}))).toEqual({
      kind: 'listed',
      confirmations: [],
      nextAfter: null,
    });
    expect(
      outputOf(
        await owned(daemon, owner, 'identity.owner.confirmation.confirm', {
          confirmationId: first,
          inputDigest,
        }),
      ),
    ).toEqual({ kind: 'rejected', reason: 'link-ended' });
    expect(await activeStops(daemon, owner)).toBe(1);
    expect(
      outputOf(
        await owned(daemon, owner, 'identity.owner.confirmations.list', { confirmationId: first }),
      ),
    ).toEqual({
      kind: 'listed',
      confirmations: [matching.objectContaining({ confirmationId: first, state: 'withdrawn' })],
      nextAfter: null,
    });
    await daemon.stop();
  }, 300_000);

  it("ends a waiting ask when the agent's credential is revoked, and nothing it asked for runs", async () => {
    const setting = await startDecisionSetting();
    const { daemon, owner, linked } = setting;
    await stopEverything(daemon, owner);
    const asked = waitingConfirmation(await askToResume(daemon, linked, 'revoked-credential'));
    const listed = outputOf(
      await owned(daemon, owner, 'identity.owner.confirmations.list', { confirmationId: asked }),
    );
    const inputDigest = textField(
      (listed?.confirmations as readonly unknown[] | undefined)?.[0],
      'inputDigest',
    );
    expect(
      recordOf(
        await owned(daemon, owner, 'identity.credential.revoke', {
          credentialId: linked.credentialId,
        }),
      )?.kind,
    ).toBe('normalized-result');
    expect(outputOf(await owned(daemon, owner, 'identity.owner.confirmations.list', {}))).toEqual({
      kind: 'listed',
      confirmations: [],
      nextAfter: null,
    });
    expect(
      outputOf(
        await owned(daemon, owner, 'identity.owner.confirmation.confirm', {
          confirmationId: asked,
          inputDigest,
        }),
      ),
    ).toEqual({ kind: 'rejected', reason: 'link-ended' });
    expect(await activeStops(daemon, owner)).toBe(1);
    await daemon.stop();
  }, 300_000);

  it("lets an agent read the settings behind these decisions only through the owner's unrestricted link", async () => {
    const setting = await startDecisionSetting();
    const { daemon, owner, linked } = setting;
    const unlinked = await issueAgent(daemon, owner, 'unlinked-credential', allOwnerDecisionScopes);
    const reads = [
      ['action.restart-hold.read', {}],
      ['authority.approval-settings.read', {}],
      ['authority.card-approval-cap.read', {}],
      ['authority.agent-card-approvals.list', {}],
    ] as const;
    for (const [operationId, input] of reads) {
      expect(
        recordOf(await invokeSecret(daemon, unlinked.credentialSecret, operationId, input)),
        operationId,
      ).toMatchObject({
        kind: 'invocation-rejected',
        code: 'OPERATION_UNAVAILABLE',
      });
      expect(
        recordOf(await invokeSecret(daemon, linked.credentialSecret, operationId, input))?.kind,
        operationId,
      ).toBe('normalized-result');
    }
    await daemon.stop();
  }, 300_000);
});

type Validity =
  | { readonly kind: 'milliseconds'; readonly milliseconds: number }
  | { readonly kind: 'no_expiry' };
type SettingValue = Validity | { readonly kind: 'default' };
type CardCap =
  | { readonly kind: 'bounded'; readonly amount: string }
  | { readonly kind: 'unbounded' };
type AgentCap = { readonly kind: 'none' } | { readonly kind: 'bounded'; readonly amount: string };
type CardApprovals =
  | { readonly kind: 'off' }
  | { readonly kind: 'on'; readonly cap: AgentCap; readonly endsAt: string | null };
type Member = 'a' | 'b' | 'limited' | 'unlinked';
type Actor = 'a' | 'b';

type Decision =
  | { readonly kind: 'cap'; readonly cap: CardCap }
  | { readonly kind: 'setting'; readonly settingKey: string; readonly value: SettingValue }
  | { readonly kind: 'card'; readonly target: Member; readonly approvals: CardApprovals }
  | { readonly kind: 'self-stop'; readonly target: Member; readonly enabled: boolean }
  | { readonly kind: 'restart-hold' };

interface Model {
  readonly cap: CardCap;
  readonly settings: Readonly<Record<string, Validity>>;
  readonly cards: Readonly<Record<Member, CardApprovals>>;
  readonly selfStops: Readonly<Record<Member, boolean>>;
  readonly holdVersion: number;
}

const members: readonly Member[] = ['a', 'b', 'limited', 'unlinked'];
const judgedEffectTypes = ['trade', 'any_other_effect_type', 'custody'] as const;
const defaultValidityMilliseconds = 900_000;
const cardEnds = [
  null,
  new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
  new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString(),
] as const;

const decisionArbitrary: fc.Arbitrary<Decision> = fc.oneof(
  fc.record({
    kind: fc.constant('cap' as const),
    cap: fc.oneof(
      fc.constantFrom('50', '100', '200').map((amount) => ({ kind: 'bounded' as const, amount })),
      fc.constant({ kind: 'unbounded' as const }),
    ),
  }),
  fc.record({
    kind: fc.constant('setting' as const),
    settingKey: fc.constantFrom('global', 'effect_type:trade', 'effect_type:any_other_effect_type'),
    value: fc.oneof(
      fc
        .constantFrom(30_000, 60_000, 3_600_000)
        .map((milliseconds) => ({ kind: 'milliseconds' as const, milliseconds })),
      fc.constant({ kind: 'no_expiry' as const }),
      fc.constant({ kind: 'default' as const }),
    ),
  }),
  fc.record({
    kind: fc.constant('card' as const),
    target: fc.constantFrom(...members),
    approvals: fc.oneof(
      fc.constant({ kind: 'off' as const }),
      fc.record({
        kind: fc.constant('on' as const),
        cap: fc.oneof(
          fc.constant({ kind: 'none' as const }),
          fc.constantFrom('5', '10').map((amount) => ({ kind: 'bounded' as const, amount })),
        ),
        endsAt: fc.constantFrom(...cardEnds),
      }),
    ),
  }),
  fc.record({
    kind: fc.constant('self-stop' as const),
    target: fc.constantFrom(...members),
    enabled: fc.constant(true),
  }),
  fc.constant({ kind: 'restart-hold' as const }),
);

const capRank = (cap: CardCap) =>
  cap.kind === 'unbounded' ? Number.POSITIVE_INFINITY : Number(cap.amount);
const validityRank = (validity: Validity) =>
  validity.kind === 'no_expiry' ? Number.POSITIVE_INFINITY : validity.milliseconds;
const effectiveValidity = (model: Model, effectType: string): number => {
  const own = model.settings[`effect_type:${effectType}`] ?? model.settings.global;
  return own === undefined ? defaultValidityMilliseconds : validityRank(own);
};
const agentCapRank = (cap: AgentCap) =>
  cap.kind === 'none' ? Number.POSITIVE_INFINITY : Number(cap.amount);
const endRank = (endsAt: string | null) =>
  endsAt === null ? Number.POSITIVE_INFINITY : Date.parse(endsAt);
const cardAtMost = (after: CardApprovals, before: CardApprovals) =>
  after.kind === 'off' ||
  (before.kind === 'on' &&
    agentCapRank(after.cap) <= agentCapRank(before.cap) &&
    endRank(after.endsAt) <= endRank(before.endsAt));

const noneAbove = (after: Model, before: Model) =>
  capRank(after.cap) <= capRank(before.cap) &&
  judgedEffectTypes.every(
    (effectType) => effectiveValidity(after, effectType) <= effectiveValidity(before, effectType),
  ) &&
  members.every(
    (member) =>
      cardAtMost(after.cards[member], before.cards[member]) &&
      (!after.selfStops[member] || before.selfStops[member]),
  );

const movesBetweenOwnAndInherited = (decision: Decision, before: Model, after: Model) =>
  decision.kind === 'setting' &&
  decision.settingKey !== 'global' &&
  decision.settingKey in before.settings !== decision.settingKey in after.settings;

const asksOwner = (decision: Decision, before: Model, intended: Model) =>
  decision.kind === 'restart-hold' ||
  !noneAbove(intended, before) ||
  movesBetweenOwnAndInherited(decision, before, intended);

const applied = (model: Model, decision: Decision): Model => {
  switch (decision.kind) {
    case 'cap':
      return { ...model, cap: decision.cap };
    case 'setting': {
      const { [decision.settingKey]: _replaced, ...others } = model.settings;
      return {
        ...model,
        settings:
          decision.value.kind === 'default'
            ? others
            : { ...others, [decision.settingKey]: decision.value },
      };
    }
    case 'card':
      return { ...model, cards: { ...model.cards, [decision.target]: decision.approvals } };
    case 'self-stop':
      return { ...model, selfStops: { ...model.selfStops, [decision.target]: decision.enabled } };
    case 'restart-hold':
      return { ...model, holdVersion: model.holdVersion + 1 };
  }
};

interface SequenceSetting {
  readonly layout: CompositionLayout;
  readonly daemon: Awaited<ReturnType<typeof startInProcessDaemon>>;
  readonly owner: Human;
  readonly credentials: Readonly<Record<Member, LinkedAgent>>;
  readonly principals: Readonly<Record<Member, string>>;
}

const observed = (setting: SequenceSetting): Model => {
  const { layout } = setting;
  const capRow = readRows(
    layout,
    'SELECT cap_kind, amount FROM stendar_authority_card_approval_cap WHERE singleton = 1',
  )[0];
  const settings = Object.fromEntries(
    readRows(
      layout,
      'SELECT setting_key, validity_kind, milliseconds FROM stendar_authority_approval_settings',
    )
      .filter((row) => row.validity_kind !== 'default')
      .map((row) => [
        String(row.setting_key),
        row.validity_kind === 'no_expiry'
          ? ({ kind: 'no_expiry' } as const)
          : ({ kind: 'milliseconds', milliseconds: Number(row.milliseconds) } as const),
      ]),
  );
  const card = (member: Member): CardApprovals => {
    const row = readRows(
      layout,
      'SELECT state, cap_kind, amount, ends_at FROM stendar_authority_agent_card_approvals WHERE credential_id = ?',
      setting.credentials[member].credentialId,
    )[0];
    if (row?.state !== 'on') return { kind: 'off' };
    return {
      kind: 'on',
      cap:
        row.cap_kind === 'none'
          ? { kind: 'none' }
          : { kind: 'bounded', amount: String(row.amount) },
      endsAt: typeof row.ends_at === 'string' ? new Date(row.ends_at).toISOString() : null,
    };
  };
  const selfStop = (member: Member) =>
    Number(
      readRows(
        layout,
        "SELECT enabled FROM stendar_authority_self_stop_settings WHERE principal_kind = 'agent' AND principal_id = ?",
        setting.principals[member],
      )[0]?.enabled ?? 1,
    ) === 1;
  return {
    cap:
      capRow?.cap_kind === 'bounded'
        ? { kind: 'bounded', amount: String(capRow.amount) }
        : { kind: 'unbounded' },
    settings,
    cards: Object.fromEntries(members.map((member) => [member, card(member)])) as Record<
      Member,
      CardApprovals
    >,
    selfStops: Object.fromEntries(members.map((member) => [member, selfStop(member)])) as Record<
      Member,
      boolean
    >,
    holdVersion: holdVersion(layout),
  };
};

const decisionRequest = (
  setting: SequenceSetting,
  decision: Decision,
): readonly [string, unknown] => {
  const { layout } = setting;
  switch (decision.kind) {
    case 'cap':
      return [
        'authority.card-approval-cap.set',
        { cap: decision.cap, expectedVersion: capVersion(layout) },
      ];
    case 'setting':
      return [
        'authority.approval-settings.set',
        {
          settingKey: decision.settingKey,
          value: decision.value,
          expectedVersion: settingVersion(layout, decision.settingKey),
        },
      ];
    case 'card': {
      const { credentialId } = setting.credentials[decision.target];
      return [
        'authority.agent-card-approvals.set',
        {
          credentialId,
          approvals:
            decision.approvals.kind === 'off'
              ? { kind: 'off' }
              : {
                  kind: 'on',
                  cap: decision.approvals.cap,
                  duration:
                    decision.approvals.endsAt === null
                      ? { kind: 'no_end' }
                      : { kind: 'until', endsAt: decision.approvals.endsAt },
                },
          expectedVersion: cardVersion(layout, credentialId),
        },
      ];
    }
    case 'self-stop': {
      const principalId = setting.principals[decision.target];
      return [
        decision.enabled
          ? 'authority.emergency.self-stop.enable'
          : 'authority.emergency.self-stop.disable',
        {
          principalKind: 'agent',
          principalId,
          expectedVersion: selfStopVersion(layout, principalId),
        },
      ];
    }
    case 'restart-hold':
      return ['action.restart-hold.clear', { expectedVersion: holdVersion(layout) }];
  }
};

const startSequenceSetting = async (): Promise<SequenceSetting> => {
  const layout = temporaryLayout();
  const daemon = await startInProcessDaemon({ layout });
  const owner = await authenticateHuman(daemon, 'global');
  const deciding = [...allOwnerDecisionScopes, 'actions:approve-on-card'];
  const credentials: Record<Member, LinkedAgent> = {
    a: await issueAgent(daemon, owner, 'linked-a', deciding),
    b: await issueAgent(daemon, owner, 'linked-b', deciding),
    limited: await issueAgent(daemon, owner, 'linked-limited', [
      'audit:read',
      'actions:approve-on-card',
    ]),
    unlinked: await issueAgent(daemon, owner, 'unlinked', ['actions:approve-on-card']),
  };
  await linkUnrestricted(daemon, owner, credentials.a);
  await linkUnrestricted(daemon, owner, credentials.b);
  expect(
    outputOf(
      await owned(daemon, owner, 'identity.owner.association.create', {
        credentialId: credentials.limited.credentialId,
        scopes: ['audit:read'],
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      }),
    )?.kind,
  ).toBe('created');
  const principals = Object.fromEntries(
    members.map((member) => [member, principalOf(layout, credentials[member].credentialId)]),
  ) as Record<Member, string>;
  const setting = { layout, daemon, owner, credentials, principals };
  const start: readonly Decision[] = [
    { kind: 'cap', cap: { kind: 'bounded', amount: '100' } },
    {
      kind: 'setting',
      settingKey: 'global',
      value: { kind: 'milliseconds', milliseconds: 60_000 },
    },
    ...members.flatMap((target): Decision[] => [
      { kind: 'card', target, approvals: { kind: 'off' } },
      { kind: 'self-stop', target, enabled: false },
    ]),
  ];
  for (const decision of start) {
    const [operationId, input] = decisionRequest(setting, decision);
    expect(recordOf(await owned(daemon, owner, operationId, input))?.kind, operationId).toBe(
      'normalized-result',
    );
  }
  await owned(daemon, owner, 'action.restart-hold.set', { expectedVersion: holdVersion(layout) });
  return setting;
};

describe('decisions by several linked credentials, with no answer from the owner', () => {
  it('never leave any credential, linked or not, able to do more than the owner set: a widening asks and changes nothing, anything else is decided directly, and a link made later changes none of that', async () => {
    const linkStep = fc.constantFrom({ kind: 'offer' as const }, { kind: 'accept' as const });
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            { weight: 4, arbitrary: fc.tuple(fc.constantFrom<Actor>('a', 'b'), decisionArbitrary) },
            { weight: 1, arbitrary: linkStep },
          ),
          { minLength: 1, maxLength: 10 },
        ),
        async (steps) => {
          const setting = await startSequenceSetting();
          try {
            const initial = observed(setting);
            let before = initial;
            let offer: { readonly offerId: string; readonly termsDigest: string } | null = null;
            let unlinkedLinked = false;
            for (const [index, step] of steps.entries()) {
              if (!Array.isArray(step)) {
                if (step.kind === 'offer' && offer === null && !unlinkedLinked) {
                  offer = await offerLink(
                    setting.daemon,
                    setting.owner,
                    setting.credentials.unlinked,
                  );
                } else if (step.kind === 'accept' && offer !== null) {
                  const accepted = await invokeSecret(
                    setting.daemon,
                    setting.credentials.unlinked.credentialSecret,
                    'identity.owner.association.offer.accept',
                    offer,
                  );
                  unlinkedLinked = outputOf(accepted)?.kind === 'accepted';
                  offer = null;
                }
                expect(observed(setting), `${String(index)} ${step.kind}`).toEqual(before);
                continue;
              }
              const [actor, decision] = step;
              const intended = applied(before, decision);
              const asks = asksOwner(decision, before, intended);
              const [operationId, input] = decisionRequest(setting, decision);
              const answered = await invokeSecret(
                setting.daemon,
                setting.credentials[actor].credentialSecret,
                operationId,
                input,
              );
              const label = `${String(index)} ${actor} ${JSON.stringify(decision)}`;
              const after = observed(setting);
              if (asks) {
                waitingConfirmation(answered);
                expect(after, label).toEqual(before);
              } else {
                expect(recordOf(answered)?.kind, `${label} ${JSON.stringify(answered)}`).toBe(
                  'normalized-result',
                );
                expect(after, label).toEqual(intended);
              }
              before = after;
            }
            expect(noneAbove(before, initial)).toBe(true);
          } finally {
            await setting.daemon.stop();
          }
        },
      ),
      { numRuns: 20 },
    );
  }, 900_000);
});

const ownerEmergencyRequest = (
  daemon: DaemonEndpoints,
  owner: Human,
  operationId: 'authority.emergency.stop' | 'authority.emergency.resume',
  label: string,
) => {
  const { input, envelope } = emergencyRequest(label);
  return invokeOperation(
    daemon,
    owner.privateKey,
    owner.session,
    operationId,
    input,
    label,
    envelope,
  );
};

const emergencyGranted = new WeakSet<DaemonEndpoints>();

const confirmAsk = async (setting: DecisionSetting, confirmationId: string) => {
  const listed = outputOf(
    await owned(setting.daemon, setting.owner, 'identity.owner.confirmations.list', {
      confirmationId,
    }),
  );
  const inputDigest = textField(
    (listed?.confirmations as readonly unknown[] | undefined)?.[0],
    'inputDigest',
  );
  return outputOf(
    await owned(setting.daemon, setting.owner, 'identity.owner.confirmation.confirm', {
      confirmationId,
      inputDigest,
    }),
  );
};

const askState = (layout: CompositionLayout, confirmationId: string) =>
  readRows(
    layout,
    'SELECT state, ended_because FROM stendar_identity_owner_confirmations WHERE id = ?',
    confirmationId,
  )[0];

const askedDecisionCases: Readonly<
  Record<
    string,
    {
      readonly prepare: (setting: DecisionSetting, label: string) => Promise<void>;
      readonly ask: (setting: DecisionSetting, label: string) => Promise<unknown>;
      readonly move: (setting: DecisionSetting, label: string) => Promise<void>;
      readonly state: (setting: DecisionSetting) => Promise<unknown>;
    }
  >
> = {
  'action.restart-hold.clear': {
    prepare: async ({ daemon, owner, layout }) => {
      await owned(daemon, owner, 'action.restart-hold.set', {
        expectedVersion: holdVersion(layout),
      });
    },
    ask: (setting) =>
      asAgent(
        setting,
        'action.restart-hold.clear',
        { expectedVersion: holdVersion(setting.layout) },
        '',
      ),
    move: async ({ daemon, owner, layout }) => {
      await owned(daemon, owner, 'action.restart-hold.clear', {
        expectedVersion: holdVersion(layout),
      });
      await owned(daemon, owner, 'action.restart-hold.set', {
        expectedVersion: holdVersion(layout),
      });
    },
    state: async ({ layout }) =>
      readRows(layout, 'SELECT * FROM stendar_actions_restart_hold WHERE singleton = 1'),
  },
  'authority.emergency.resume': {
    prepare: async ({ daemon, owner }, label) => {
      if (!emergencyGranted.has(daemon)) {
        emergencyGranted.add(daemon);
        await stopEverything(daemon, owner);
        return;
      }
      if ((await activeStops(daemon, owner)) > 0) return;
      expect(
        await ownerEmergencyRequest(daemon, owner, 'authority.emergency.stop', `${label}-stop`),
      ).toMatchObject({ output: { kind: 'stopped' } });
    },
    ask: (setting, label) => askToResume(setting.daemon, setting.linked, `${label}-ask`),
    move: async ({ daemon, owner }, label) => {
      await ownerEmergencyRequest(daemon, owner, 'authority.emergency.resume', `${label}-resume`);
      await ownerEmergencyRequest(daemon, owner, 'authority.emergency.stop', `${label}-stop-again`);
    },
    state: async ({ daemon, owner }) => activeStops(daemon, owner),
  },
  'authority.approval-settings.set': {
    prepare: async ({ daemon, owner, layout }) => {
      await owned(daemon, owner, 'authority.approval-settings.set', {
        settingKey: 'global',
        value: { kind: 'milliseconds', milliseconds: 60_000 },
        expectedVersion: settingVersion(layout, 'global'),
      });
    },
    ask: (setting) =>
      asAgent(
        setting,
        'authority.approval-settings.set',
        {
          settingKey: 'global',
          value: { kind: 'milliseconds', milliseconds: 120_000 },
          expectedVersion: settingVersion(setting.layout, 'global'),
        },
        '',
      ),
    move: async ({ daemon, owner, layout }) => {
      await owned(daemon, owner, 'authority.approval-settings.set', {
        settingKey: 'global',
        value: { kind: 'milliseconds', milliseconds: 30_000 },
        expectedVersion: settingVersion(layout, 'global'),
      });
    },
    state: async ({ layout }) =>
      readRows(
        layout,
        "SELECT * FROM stendar_authority_approval_settings WHERE setting_key = 'global'",
      ),
  },
  'authority.card-approval-cap.set': {
    prepare: async ({ daemon, owner, layout }) => {
      await owned(daemon, owner, 'authority.card-approval-cap.set', {
        cap: { kind: 'bounded', amount: '100' },
        expectedVersion: capVersion(layout),
      });
    },
    ask: (setting) =>
      asAgent(
        setting,
        'authority.card-approval-cap.set',
        { cap: { kind: 'bounded', amount: '200' }, expectedVersion: capVersion(setting.layout) },
        '',
      ),
    move: async ({ daemon, owner, layout }) => {
      await owned(daemon, owner, 'authority.card-approval-cap.set', {
        cap: { kind: 'bounded', amount: '150' },
        expectedVersion: capVersion(layout),
      });
    },
    state: async ({ layout }) =>
      readRows(layout, 'SELECT * FROM stendar_authority_card_approval_cap WHERE singleton = 1'),
  },
  'authority.agent-card-approvals.set': {
    prepare: async ({ daemon, owner, layout, other }) => {
      await owned(daemon, owner, 'authority.agent-card-approvals.set', {
        credentialId: other.credentialId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '10' },
          duration: { kind: 'no_end' },
        },
        expectedVersion: cardVersion(layout, other.credentialId),
      });
    },
    ask: (setting) =>
      asAgent(
        setting,
        'authority.agent-card-approvals.set',
        {
          credentialId: setting.other.credentialId,
          approvals: {
            kind: 'on',
            cap: { kind: 'bounded', amount: '20' },
            duration: { kind: 'no_end' },
          },
          expectedVersion: cardVersion(setting.layout, setting.other.credentialId),
        },
        '',
      ),
    move: async ({ daemon, owner, layout, other }) => {
      await owned(daemon, owner, 'authority.agent-card-approvals.set', {
        credentialId: other.credentialId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '5' },
          duration: { kind: 'no_end' },
        },
        expectedVersion: cardVersion(layout, other.credentialId),
      });
    },
    state: async ({ layout, other }) =>
      readRows(
        layout,
        'SELECT * FROM stendar_authority_agent_card_approvals WHERE credential_id = ?',
        other.credentialId,
      ),
  },
  'authority.emergency.self-stop.enable': {
    prepare: async ({ daemon, owner, layout, other }) => {
      const principalId = principalOf(layout, other.credentialId);
      const enabled = readRows(
        layout,
        "SELECT enabled FROM stendar_authority_self_stop_settings WHERE principal_kind = 'agent' AND principal_id = ?",
        principalId,
      )[0]?.enabled;
      if (enabled === 0) return;
      await owned(daemon, owner, 'authority.emergency.self-stop.disable', {
        principalKind: 'agent',
        principalId,
        expectedVersion: selfStopVersion(layout, principalId),
      });
    },
    ask: (setting) => {
      const principalId = principalOf(setting.layout, setting.other.credentialId);
      return asAgent(
        setting,
        'authority.emergency.self-stop.enable',
        {
          principalKind: 'agent',
          principalId,
          expectedVersion: selfStopVersion(setting.layout, principalId),
        },
        '',
      );
    },
    move: async ({ daemon, owner, layout, other }) => {
      const principalId = principalOf(layout, other.credentialId);
      await owned(daemon, owner, 'authority.emergency.self-stop.enable', {
        principalKind: 'agent',
        principalId,
        expectedVersion: selfStopVersion(layout, principalId),
      });
    },
    state: async ({ layout, other }) =>
      readRows(
        layout,
        "SELECT * FROM stendar_authority_self_stop_settings WHERE principal_kind = 'agent' AND principal_id = ?",
        principalOf(layout, other.credentialId),
      ),
  },
};

describe("the owner's answer to every ask, checked against the fact the ask was judged on", () => {
  it('runs an asked decision only while that fact is unchanged, and otherwise closes the ask as changed and changes nothing; two answers at once run it once', async () => {
    expect([...ownerDecisionOperationIds()].sort()).toEqual(Object.keys(askedDecisionCases).sort());
    let round = 0;
    for (const [operationId, decision] of Object.entries(askedDecisionCases)) {
      const setting = await startDecisionSetting();
      for (const moved of [true, false]) {
        round += 1;
        const label = `judged-${String(round)}`;
        await decision.prepare(setting, label);
        const asked = await decision.ask(setting, label);
        const confirmationId = waitingConfirmation(asked);
        if (moved) await decision.move(setting, label);
        const before = await decision.state(setting);
        const answers = await Promise.all([
          confirmAsk(setting, confirmationId),
          confirmAsk(setting, confirmationId),
        ]);
        const after = await decision.state(setting);
        if (moved) {
          expect(answers, operationId).toContainEqual(
            matching.objectContaining({ kind: 'rejected', reason: 'state-changed' }),
          );
          expect(askState(setting.layout, confirmationId), operationId).toEqual({
            state: 'withdrawn',
            ended_because: 'state-changed',
          });
          expect(after, operationId).toEqual(before);
        } else {
          expect(
            answers.filter((answer) => answer?.kind === 'confirmed'),
            operationId,
          ).toEqual([
            matching.objectContaining({
              invocation: matching.objectContaining({ kind: 'succeeded' }),
            }),
          ]);
          expect(askState(setting.layout, confirmationId)?.state, operationId).toBe('confirmed');
          expect(after, operationId).not.toEqual(before);
        }
        const refusals = answers
          .filter((answer) => answer?.kind === 'rejected')
          .map((answer) => String(answer?.reason));
        if (moved) {
          expect(refusals, operationId).toHaveLength(2);
          expect(
            refusals.filter((reason) => reason !== 'state-changed' && reason !== 'not-pending'),
            operationId,
          ).toEqual([]);
        } else {
          expect(refusals, operationId).toEqual(['not-pending']);
        }
      }
      await setting.daemon.stop();
    }
  }, 600_000);
});

const damage = (layout: CompositionLayout, sql: string, ...parameters: unknown[]) => {
  const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
    fileMustExist: true,
  });
  try {
    database.pragma('ignore_check_constraints = ON');
    expect(database.prepare(sql).run(...parameters).changes).toBe(1);
  } finally {
    database.close();
  }
};

const unreadableRecordRejection = {
  kind: 'invocation-rejected',
  code: 'OPERATION_UNAVAILABLE',
  fieldIssues: [
    matching.objectContaining({
      code: 'STORED_RECORD_UNREADABLE',
      message:
        "a stored record this change has to read can't be read, so nothing changed and no ask was made",
    }),
  ],
};

const damagedRecordCases: readonly {
  readonly record: string;
  readonly prepare: (setting: DecisionSetting) => Promise<void>;
  readonly damage: (setting: DecisionSetting) => void;
  readonly row: (setting: DecisionSetting) => readonly Record<string, unknown>[];
  readonly change: (setting: DecisionSetting) => readonly [string, unknown];
}[] = [
  {
    record: 'the card approval cap',
    prepare: async ({ daemon, owner, layout }) => {
      await owned(daemon, owner, 'authority.card-approval-cap.set', {
        cap: { kind: 'bounded', amount: '100' },
        expectedVersion: capVersion(layout),
      });
    },
    damage: ({ layout }) =>
      damage(
        layout,
        "UPDATE stendar_authority_card_approval_cap SET amount = 'garbage' WHERE singleton = 1",
      ),
    row: ({ layout }) =>
      readRows(layout, 'SELECT * FROM stendar_authority_card_approval_cap WHERE singleton = 1'),
    change: ({ layout }) => [
      'authority.card-approval-cap.set',
      { cap: { kind: 'bounded', amount: '200' }, expectedVersion: capVersion(layout) },
    ],
  },
  {
    record: 'the installation-wide approval validity',
    prepare: async ({ daemon, owner, layout }) => {
      await owned(daemon, owner, 'authority.approval-settings.set', {
        settingKey: 'global',
        value: { kind: 'milliseconds', milliseconds: 60_000 },
        expectedVersion: settingVersion(layout, 'global'),
      });
    },
    damage: ({ layout }) =>
      damage(
        layout,
        "UPDATE stendar_authority_approval_settings SET milliseconds = -5 WHERE setting_key = 'global'",
      ),
    row: ({ layout }) =>
      readRows(
        layout,
        "SELECT * FROM stendar_authority_approval_settings WHERE setting_key = 'global'",
      ),
    change: ({ layout }) => [
      'authority.approval-settings.set',
      {
        settingKey: 'global',
        value: { kind: 'no_expiry' },
        expectedVersion: settingVersion(layout, 'global'),
      },
    ],
  },
  {
    record: "another credential's card approvals",
    prepare: async ({ daemon, owner, layout, other }) => {
      await owned(daemon, owner, 'authority.agent-card-approvals.set', {
        credentialId: other.credentialId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '5' },
          duration: { kind: 'no_end' },
        },
        expectedVersion: cardVersion(layout, other.credentialId),
      });
    },
    damage: ({ layout, other }) =>
      damage(
        layout,
        "UPDATE stendar_authority_agent_card_approvals SET state = 'garbage' WHERE credential_id = ?",
        other.credentialId,
      ),
    row: ({ layout, other }) =>
      readRows(
        layout,
        'SELECT * FROM stendar_authority_agent_card_approvals WHERE credential_id = ?',
        other.credentialId,
      ),
    change: ({ layout, other }) => [
      'authority.agent-card-approvals.set',
      {
        credentialId: other.credentialId,
        approvals: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
        expectedVersion: cardVersion(layout, other.credentialId),
      },
    ],
  },
  {
    record: "another principal's self-stop",
    prepare: async ({ daemon, owner, layout, other }) => {
      const principalId = principalOf(layout, other.credentialId);
      await owned(daemon, owner, 'authority.emergency.self-stop.disable', {
        principalKind: 'agent',
        principalId,
        expectedVersion: selfStopVersion(layout, principalId),
      });
    },
    damage: ({ layout, other }) =>
      damage(
        layout,
        "UPDATE stendar_authority_self_stop_settings SET enabled = 7 WHERE principal_kind = 'agent' AND principal_id = ?",
        principalOf(layout, other.credentialId),
      ),
    row: ({ layout, other }) =>
      readRows(
        layout,
        "SELECT * FROM stendar_authority_self_stop_settings WHERE principal_kind = 'agent' AND principal_id = ?",
        principalOf(layout, other.credentialId),
      ),
    change: ({ layout, other }) => {
      const principalId = principalOf(layout, other.credentialId);
      return [
        'authority.emergency.self-stop.enable',
        {
          principalKind: 'agent',
          principalId,
          expectedVersion: selfStopVersion(layout, principalId),
        },
      ];
    },
  },
];

describe("a damaged stored record, read by the change or only by the owner's judgement", () => {
  it.each(damagedRecordCases)(
    'fails with a named cause and makes no ask when the change itself reads $record, for the linked credential and the owner alike',
    async (testCase) => {
      const setting = await startDecisionSetting();
      await testCase.prepare(setting);
      testCase.damage(setting);
      const damaged = testCase.row(setting);
      const [operationId, input] = testCase.change(setting);
      const asksBefore = confirmationRows(setting.layout);

      expect(
        await invokeSecret(setting.daemon, setting.linked.credentialSecret, operationId, input),
      ).toMatchObject(unreadableRecordRejection);
      expect(confirmationRows(setting.layout)).toEqual(asksBefore);
      expect(testCase.row(setting)).toEqual(damaged);

      expect(await owned(setting.daemon, setting.owner, operationId, input)).toMatchObject(
        unreadableRecordRejection,
      );
      expect(confirmationRows(setting.layout)).toEqual(asksBefore);
      expect(testCase.row(setting)).toEqual(damaged);
      await setting.daemon.stop();
    },
    120_000,
  );

  it("asks the owner when only the judgement reads the damaged record: an effect type's own setting while the installation-wide one is damaged", async () => {
    const setting = await startDecisionSetting();
    await damagedRecordCases[1]?.prepare(setting);
    damagedRecordCases[1]?.damage(setting);
    const damaged = damagedRecordCases[1]?.row(setting);
    const asksBefore = confirmationRows(setting.layout);

    expect(
      await invokeSecret(
        setting.daemon,
        setting.linked.credentialSecret,
        'authority.approval-settings.set',
        {
          settingKey: 'effect_type:trade',
          value: { kind: 'no_expiry' },
          expectedVersion: settingVersion(setting.layout, 'effect_type:trade'),
        },
      ),
    ).toMatchObject({ kind: 'invocation-rejected', code: 'OWNER_CONFIRMATION_REQUIRED' });
    expect(confirmationRows(setting.layout)).toEqual([
      ...asksBefore,
      {
        id: matching.any(String),
        operation_id: 'authority.approval-settings.set',
        state: 'pending',
      },
    ]);
    expect(damagedRecordCases[1]?.row(setting)).toEqual(damaged);
    expect(
      readRows(
        setting.layout,
        "SELECT * FROM stendar_authority_approval_settings WHERE setting_key = 'effect_type:trade'",
      ),
    ).toEqual([]);
    await setting.daemon.stop();
  }, 120_000);
});
