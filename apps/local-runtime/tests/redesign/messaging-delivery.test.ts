import { ownerGrant } from '../../../../control/tests/support/owner-decision.js';
import { createHash } from 'node:crypto';
import { Clock, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AlterableTestDatabase } from '../../../../control/tests/support/sqlite-test-database.js';
import { daemonLogs, type DaemonLogEntry } from './daemon-logs.js';
import { z } from 'zod';
import { readActionRow, transitionAction, type ActionRow } from '@stendar/control/actions/assembly';
import type { ActionTerminalCause, PlanDraft, StoredPlan } from '@stendar/control/actions';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import { recordStopEvent } from '@stendar/control/authority/emergency/assembly';
import {
  MESSAGING_PERSISTENCE_DEFINITIONS,
  advanceMessagingPollPosition,
  changeMessagingDecisionSettings,
  claimMessagingStartCode,
  confirmMessagingChannel,
  createMessagingChannel,
  readTelegramChannel,
  compactMessagingDelivery,
  messagingChannelBot,
  readMessagingDelivery,
  replaceMessagingCredential,
} from '@stendar/control/authority/messaging/assembly';
import {
  MessagingChannelIdSchema,
  MessagingCredentialHandleSchema,
  MessagingReplaceRequestIdSchema,
  TelegramChatIdSchema,
  TelegramMessageIdSchema,
  TelegramUserIdSchema,
  MessagingDecisionSettingsSchema,
  type MessagingChannelId,
  type MessagingDecisionSettings,
} from '@stendar/control/authority/messaging';
import {
  makeMessagingChannelPrograms,
  type MessagingChannelPrograms,
} from '@stendar/control/coordination/messaging-channel';
import { exchangeDecisionMaterial } from '@stendar/feature-exchange/assembly';
import { proposalNoticeShowsEveryTermsLine } from '@stendar/messaging';
import type {
  DecisionMaterialBuilder,
  ProposalDecisionOutcome,
} from '@stendar/control/authority/proposals';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  consumeProposalAssignment,
  invalidateProposalAssignments,
  recordProposalDecision,
} from '@stendar/control/authority/proposals/assembly';
import { EffectFactsSchema } from '@stendar/control/contracts';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { HELD_ACTION_TEXT } from '@stendar/control/contracts/emergency-answers';
import {
  makeMessagingDeliveryPrograms,
  type MessagingDeliveryPrograms,
} from '@stendar/control/coordination/messaging-delivery';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import { humanId } from '@stendar/control/identity';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import { AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION } from '@stendar/control/identity/sessions/assembly';
import { refreshTrustedTimeOnContext } from '@stendar/control/lifecycle/assembly';
import {
  ReadSnapshot,
  Unchanged,
  monotonicEpoch,
  ProviderTransportNotSent,
  ProviderTransportUncertain,
  ResourceUnavailable,
  StorageTransactionError,
  type ProviderHttpResponse,
  type ProviderHttpTransport,
} from '@stendar/control/resources';
import {
  deliverMessagingOnce,
  makeMessagingChatPacing,
  makeTelegramButtonClear,
  pollMessagingChannelsOnce,
  runMessagingDelivery,
} from '../../src/composition/messaging-delivery.js';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  recordTrustedCheckpoint,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import { resume, selfScope } from '../../../../control/tests/support/emergency-stop-fixtures.js';
import { matching } from '../../../../tests/matchers.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const runtime = 'runtime-messaging-delivery';
const planValidUntil = iso(financialStart + 900_000);
const deliveriesTable = 'stendar_authority_messaging_deliveries';
const auditTable = 'stendar_audit_records';
const assignmentsTable = 'stendar_authority_proposal_assignments';
const chatId = TelegramChatIdSchema.parse(4_200_001);

const order = {
  envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-1' },
  digest: sha256('{"accountId":"venue-account-1","quantity":"10","side":"buy"}'),
};

const material: DecisionMaterialBuilder = (source) => ({
  revision: 'decision-material.v1',
  effectType: source.effectType,
  title: 'Buy 10 VTK-USD',
  lines: [
    { label: 'Account', value: 'venue-account-1', disclosureClass: 'identifier' },
    { label: 'Quantity', value: '10', disclosureClass: 'terms' },
  ],
  consequences: 'Debits venue-account-1',
  feeExplanation: 'No fee',
  expiresAt: source.validUntil,
});

const draft: PlanDraft = {
  effectType: 'exchange',
  envelope: order.envelope,
  digest: order.digest,
  effectFacts: EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId: 'default',
    accountId: 'venue-account-1',
    instrumentIds: ['VTK-USD'],
    side: 'buy',
    executionPosture: 'verification_fixture',
    bindingId: 'verification-venue',
    bindingRevision: 1,
    capabilityDigest: 'b'.repeat(64),
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional: '100.5',
    count: 1,
  }),
  preview: { summary: 'Buy VTK' },
  executionPosture: 'verification_fixture',
  validUntil: planValidUntil,
};

interface DeliveryHarness {
  readonly financial: FinancialHarness<AlterableTestDatabase>;
  readonly programs: MessagingDeliveryPrograms;
  readonly channels: MessagingChannelPrograms;
  readonly setSettings: (settings: MessagingDecisionSettings) => Promise<void>;
  readonly channelId: MessagingChannelId;
  readonly storePlan: (plan?: {
    readonly validUntil: string;
    readonly quantity?: string;
  }) => Promise<StoredPlan>;
  readonly propose: (
    key: string,
    plan?: { readonly validUntil: string; readonly quantity?: string },
  ) => Promise<ActionRow>;
  readonly deliveryRows: () => Promise<readonly Readonly<Record<string, unknown>>[]>;
  readonly auditCount: () => Promise<number>;
}

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const insertChannel = (
  financial: FinancialHarness,
  input: { readonly human: string; readonly suffix: string; readonly confirm: boolean },
): Promise<MessagingChannelId> =>
  financial.write((context) => {
    const channelId = MessagingChannelIdSchema.parse(`mch_${input.suffix.repeat(32)}`);
    const recordedAt = iso(financialStart);
    const startCodeHash = sha256(`start-${input.suffix}`);
    createMessagingChannel(context, {
      access: financial.access,
      channelId,
      humanId: humanId(input.human),
      bot: { botUserId: TelegramUserIdSchema.parse(7_000_001), botUsername: 'stendar_test_bot' },
      credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${input.suffix.repeat(32)}`),
      startCodeHash,
      startCodeExpiresAt: iso(financialStart + 600_000),
      recordedAt,
    });
    claimMessagingStartCode(context, {
      access: financial.access,
      channelId,
      startCodeHash,
      account: {
        platformUserId: TelegramUserIdSchema.parse(chatId),
        chatId,
        displayName: 'Ada Lovelace',
      },
      nowMilliseconds: financialStart,
      recordedAt,
    });
    if (input.confirm) {
      confirmMessagingChannel(context, {
        access: financial.access,
        channelId,
        humanId: humanId(input.human),
        platformUserId: TelegramUserIdSchema.parse(chatId),
        recordedAt,
      });
    }
    advanceMessagingPollPosition(context, {
      access: financial.access,
      channelId,
      lastUpdateId: null,
      polledAt: recordedAt,
    });
    return channelId;
  });

const withDelivery = <A>(
  test: (harness: DeliveryHarness) => Promise<A>,
  options: {
    readonly confirm?: boolean;
    readonly transport?: ProviderHttpTransport;
    readonly material?: DecisionMaterialBuilder;
  } = {},
): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    await financial.write((context) => {
      for (const definition of [
        AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
        ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
        ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
        ...MESSAGING_PERSISTENCE_DEFINITIONS,
      ]) {
        financial.access.execute(context, definition.createStatement);
      }
      commitEnrollmentGlobalRoute(context, {
        access: financial.access,
        choice: 'global',
        humanId: enrolledHuman,
        attemptId: 'messaging-delivery-route',
      });
    });
    const credentialId = await financial.write((context) => {
      const issued = createCredentialOwner({
        access: financial.access,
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
      return issued.credential.id;
    });
    const agent = NonHumanCredentialPrincipalContextSchema.parse({
      kind: 'non-human-credential',
      principalId: 'agent-1',
      principalKind: 'agent',
      credentialId,
      expiresAt: iso(financialStart + day),
      revocationVersion: 1,
      workspaceId: 'default',
      scopes: ['actions:propose'],
    });
    const channelId = await insertChannel(financial, {
      human: enrolledHuman,
      suffix: 'a',
      confirm: options.confirm ?? true,
    });
    await insertChannel(financial, { human: 'human-2', suffix: 'b', confirm: true });
    await recordTrustedCheckpoint(financial);
    const dependencies = {
      resource: financial.resource,
      access: financial.access,
      clock: financial.clock,
    };
    const storePlan = async (
      plan: { readonly validUntil: string; readonly quantity?: string } = {
        validUntil: planValidUntil,
      },
    ): Promise<StoredPlan> => {
      const envelope = { ...order.envelope, quantity: plan.quantity ?? order.envelope.quantity };
      const stored = await run(
        makePlanStorage(dependencies)(agent, () => ({
          kind: 'plan',
          draft: {
            ...draft,
            envelope,
            digest:
              plan.quantity === undefined
                ? order.digest
                : sha256(
                    `{"accountId":"${envelope.accountId}","quantity":"${envelope.quantity}","side":"${envelope.side}"}`,
                  ),
            validUntil: plan.validUntil,
          },
        })),
      );
      if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
      return stored.plan;
    };
    const propose = async (
      key: string,
      plan: { readonly validUntil: string; readonly quantity?: string } = {
        validUntil: planValidUntil,
      },
    ): Promise<ActionRow> => {
      const stored = await storePlan(plan);
      const accepted = await run(
        makeProposalAcceptance({
          ...dependencies,
          materialBuilders: { exchange: options.material ?? material },
          runtimeInstanceId: runtime,
        }).acceptProposal({
          principal: agent,
          body: {
            planId: stored.id,
            planDigest: stored.digest,
            idempotencyKey: key,
            callerRequestId: `caller-${key}`,
            explanation: null,
            operationContractDigest: 'e'.repeat(64),
          },
        }),
      );
      if (accepted.kind !== 'accepted' || accepted.action.record.state !== 'awaiting_approval') {
        throw new Error('expected a proposal routed for approval');
      }
      return accepted.action;
    };
    return test({
      financial,
      programs: makeMessagingDeliveryPrograms({
        ...dependencies,
        runtimeInstanceId: runtime,
        showsEveryTermsLine: proposalNoticeShowsEveryTermsLine,
      }),
      channels: makeMessagingChannelPrograms({
        ...dependencies,
        custody: {
          importBearer: ({ handle, destination }) => Effect.succeed({ handle, destination }),
          deleteHandle: () => Effect.succeed({ deleted: true }),
          listHandles: () => Effect.die(new Error('delivery never lists bot tokens')),
        },
        checkBot: () =>
          Effect.succeed({
            kind: 'verified' as const,
            bot: {
              botUserId: TelegramUserIdSchema.parse(7_000_001),
              botUsername: 'stendar_test_bot',
            },
          }),
        clearButtons: makeTelegramButtonClear({
          transport: options.transport ?? {
            send: () => Effect.die(new Error('this delivery test clears no buttons')),
          },
        }),
        sessions: {
          resource: financial.resource,
          spendDecisionChallenge: () => {
            throw new Error('delivery never settles a challenge');
          },
        },
        runtimeInstanceId: runtime,
      }),
      setSettings: (settings) =>
        financial.write((context) => {
          const channel = readTelegramChannel(context, { access: financial.access, channelId });
          if (channel === null) throw new Error('expected the channel');
          changeMessagingDecisionSettings(context, {
            access: financial.access,
            channel,
            settings,
            recordedAt: iso(financialStart),
          });
        }),
      channelId,
      storePlan,
      propose,
      deliveryRows: () =>
        financial.query(
          `SELECT channel_id, action_id, assignment_version, state, message_id, last_failure FROM ${deliveriesTable} ORDER BY action_id`,
        ),
      auditCount: async () =>
        Number((await financial.query(`SELECT COUNT(*) AS count FROM ${auditTable}`))[0]?.count),
    });
  });

const decide = (
  harness: DeliveryHarness,
  action: ActionRow,
  outcome: ProposalDecisionOutcome,
): Promise<void> =>
  harness.financial.write((context) => {
    const { access } = harness.financial;
    const recordedAt = iso(financialStart + 60_000);
    const actionId = action.record.id;
    consumeProposalAssignment(context, { access, actionId, assignmentVersion: 1, recordedAt });
    const common = {
      actionId,
      actionVersion: action.record.version,
      planDigest: action.record.planDigest,
      materialDigest: 'c'.repeat(64),
      assignmentVersion: 1,
      decisionEpoch: 1,
      humanId: enrolledHuman,
      proof: {
        kind: 'session' as const,
        sessionId: `hse_${'d'.repeat(32)}`,
        methodClass: 'secret-knowledge' as const,
      },
      recordedAt,
    };
    recordProposalDecision(context, {
      access,
      decision:
        outcome === 'approved_once'
          ? {
              ...common,
              outcome,
              pinnedPolicyRevision: null,
              approvalValidUntil: null,
              approvalNoExpiry: true,
            }
          : { ...common, outcome },
    });
    transitionAction(context, {
      access,
      actionId,
      expectedVersion: action.record.version,
      next:
        outcome === 'approved_once'
          ? { state: 'scheduled', terminalCause: null, pendingReason: null }
          : { state: 'denied', terminalCause: outcome, pendingReason: null },
      recordedAt,
    });
  });

const endWithoutDecision = (
  harness: DeliveryHarness,
  action: ActionRow,
  next: {
    readonly state: 'cancelled' | 'denied' | 'plan_stale';
    readonly terminalCause: ActionTerminalCause;
  },
): Promise<void> =>
  harness.financial.write((context) => {
    const { access } = harness.financial;
    const recordedAt = iso(financialStart + 60_000);
    transitionAction(context, {
      access,
      actionId: action.record.id,
      expectedVersion: action.record.version,
      next: { ...next, pendingReason: null },
      recordedAt,
    });
    invalidateProposalAssignments(context, { access, actionId: action.record.id, recordedAt });
  });

const firstMessage = TelegramMessageIdSchema.parse(52);

const holdWaitingWork = (harness: DeliveryHarness) =>
  harness.financial.write((context) =>
    recordStopEvent(context, {
      access: harness.financial.access,
      scope: selfScope('agent-1'),
      actor: { principalKind: 'agent', principalId: 'agent-1' },
      authority: { kind: 'derived_self_stop' },
      idempotency: {
        workspaceId: 'default',
        operationContractDigest: 'f'.repeat(64),
        idempotencyKey: 'stop-1',
        callerRequestId: 'caller-stop-1',
      },
      recordedAt: new Date(harness.financial.readings.wallClockMilliseconds).toISOString(),
    }),
  );

const sendAndRecord = async (harness: DeliveryHarness, action: ActionRow): Promise<void> => {
  await run(
    harness.programs.recordSent({
      channelId: harness.channelId,
      subject: { actionId: action.record.id, assignmentVersion: 1 },
      messageId: firstMessage,
      referenceIds: [],
      replaces: null,
      paused: false,
    }),
  );
};

afterEach(() => {
  removeFinancialDatabases();
});

describe('messaging delivery work', () => {
  it("lists one send, with the decision material and the enrolled chat, for each active proposal assignment of the active channel's human, and none for another human's channel", async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const work = await run(harness.programs.deliveryWork());
      expect(work).toEqual([
        {
          kind: 'send',
          target: {
            channelId: harness.channelId,
            chatId,
            credentialHandle: `mcr_${'a'.repeat(32)}`,
          },
          subject: { actionId: action.record.id, assignmentVersion: 1 },
          material: matching.objectContaining({
            title: 'Buy 10 VTK-USD',
            expiresAt: planValidUntil,
            lines: [
              { label: 'Account', value: 'venue-account-1', disclosureClass: 'identifier' },
              { label: 'Quantity', value: '10', disclosureClass: 'terms' },
            ],
          }),
          offer: { kind: 'none' },
          replaces: null,
        },
      ]);
    });
  });

  it('lists no work for a channel that is not yet active', async () => {
    await withDelivery(
      async (harness) => {
        await harness.propose('proposal-1');
        expect(await run(harness.programs.deliveryWork())).toEqual([]);
      },
      { confirm: false },
    );
  });

  it('lists no further send for an assignment once its message ID is recorded', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      await sendAndRecord(harness, action);
      expect(await run(harness.programs.deliveryWork())).toEqual([]);
      expect(await harness.deliveryRows()).toEqual([
        {
          channel_id: harness.channelId,
          action_id: action.record.id,
          assignment_version: 1,
          state: 'sent',
          message_id: 52,
          last_failure: null,
        },
      ]);
    });
  });

  it('appends no audit record when it records a sent message', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const auditBefore = await harness.auditCount();
      await sendAndRecord(harness, action);
      expect(await harness.auditCount()).toBe(auditBefore);
    });
  });

  it.each([
    ['approved_once', 'approved'],
    ['rejected', 'rejected'],
    ['changes_requested', 'changes_requested'],
  ] as const)(
    'lists an edit of the sent message with the %s decision as the %s result and the material title',
    async (outcome, result) => {
      await withDelivery(async (harness) => {
        const action = await harness.propose('proposal-1');
        await sendAndRecord(harness, action);
        await decide(harness, action, outcome);
        expect(await run(harness.programs.deliveryWork())).toEqual([
          {
            kind: 'edit',
            target: matching.objectContaining({ channelId: harness.channelId, chatId }),
            subject: { actionId: action.record.id, assignmentVersion: 1 },
            messageId: 52,
            title: 'Buy 10 VTK-USD',
            result,
          },
        ]);
      });
    },
  );

  it.each([
    ['cancelled', 'approval_expired', 'expired'],
    ['plan_stale', 'plan_expired', 'expired'],
    ['cancelled', 'requester_withdrawn', 'cancelled'],
    ['cancelled', 'cancellation_requested', 'cancelled'],
    ['cancelled', 'emergency_stop', 'stopped'],
    ['denied', 'emergency_stop', 'stopped'],
    ['denied', 'policy_denied', 'no_longer_waiting'],
    ['plan_stale', 'plan_out_of_envelope', 'no_longer_waiting'],
  ] as const)(
    'shows the %s action ended by %s without a decision as the %s result',
    async (state, terminalCause, result) => {
      await withDelivery(async (harness) => {
        const action = await harness.propose('proposal-1');
        await sendAndRecord(harness, action);
        await endWithoutDecision(harness, action, { state, terminalCause });
        expect(await run(harness.programs.deliveryWork())).toMatchObject([
          { kind: 'edit', messageId: 52, result },
        ]);
      });
    },
  );

  it('ends the message of work that a stop holds, sends no message for more of it, and issues no button, also once the stop is lifted', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const sent = await harness.propose('proposal-1');
      await sendAndRecord(harness, sent);
      const unsent = await harness.propose('proposal-2');
      await holdWaitingWork(harness);
      const issue = () =>
        run(
          harness.programs.issueReferences({
            channelId: harness.channelId,
            subject: { actionId: unsent.record.id, assignmentVersion: 1 },
            outcomes: ['approve', 'reject'],
          }),
        );
      const stopped = [{ kind: 'edit', messageId: 52, result: 'stopped' }];

      expect(await run(harness.programs.deliveryWork())).toMatchObject(stopped);
      expect(await issue()).toEqual({ kind: 'stale' });

      await seedAgentInWorkspace(harness.financial, 'agent-1', 'default');
      await resume(harness.financial, selfScope('agent-1'), 'lift');
      expect(await run(harness.programs.deliveryWork())).toMatchObject(stopped);
      expect(await issue()).toEqual({ kind: 'stale' });

      const later = await harness.propose('proposal-3');
      expect(await run(harness.programs.deliveryWork())).toMatchObject([
        ...stopped,
        { kind: 'send', subject: { actionId: later.record.id } },
      ]);
    });
  });

  it('offers no button while it cannot be read whether a stop holds the action, and says why in the daemon log', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      await holdWaitingWork(harness);
      await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
      await harness.financial.execute(
        'DROP TRIGGER stendar_authority_emergency_standings_follows_records',
      );
      await harness.financial.execute(
        "UPDATE stendar_authority_emergency_standings SET stop_number = 'none'",
      );

      const logs = daemonLogs();
      harness.financial.logTo(logs.layer);
      const work = await run(harness.programs.deliveryWork().pipe(Effect.provide(logs.layer)));

      expect(work).toMatchObject([{ kind: 'send', offer: { kind: 'none' } }]);
      expect(logs.entries).toMatchObject([
        {
          level: 'warn',
          message:
            'whether an emergency stop holds an action cannot be read, so nothing offers to approve it and it does not start',
          context: { actionId: action.record.id },
        },
      ]);
    });
  });

  it('shows an assignment that ended while its action still awaits approval as no longer waiting', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      await sendAndRecord(harness, action);
      await harness.financial.write((context) => {
        invalidateProposalAssignments(context, {
          access: harness.financial.access,
          actionId: action.record.id,
          recordedAt: iso(financialStart + 60_000),
        });
      });
      expect(await run(harness.programs.deliveryWork())).toMatchObject([
        { kind: 'edit', result: 'no_longer_waiting' },
      ]);
    });
  });

  it('keeps a delivery that changed after it was read, since compaction deletes only the version it read', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      await sendAndRecord(harness, action);
      const subject = { actionId: action.record.id, assignmentVersion: 1 };
      const read = await harness.financial.write((context) =>
        readMessagingDelivery(context, {
          access: harness.financial.access,
          channelId: harness.channelId,
          subject,
        }),
      );
      if (read === null) throw new Error('expected the delivery');
      await harness.financial.execute(
        `UPDATE ${deliveriesTable} SET version = version + 1 WHERE action_id = ?`,
        [action.record.id],
      );
      await harness.financial.write((context) => {
        compactMessagingDelivery(context, {
          access: harness.financial.access,
          channelId: harness.channelId,
          subject,
          version: read.version,
        });
      });
      expect(await harness.deliveryRows()).toMatchObject([{ action_id: action.record.id }]);
      await harness.financial.write((context) => {
        compactMessagingDelivery(context, {
          access: harness.financial.access,
          channelId: harness.channelId,
          subject,
          version: read.version + 1,
        });
      });
      expect(await harness.deliveryRows()).toEqual([]);
    });
  });

  it('compacts the delivery once its edit is recorded, so the ended proposal lists no further work', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      await sendAndRecord(harness, action);
      await decide(harness, action, 'rejected');
      const auditBefore = await harness.auditCount();
      await run(
        harness.programs.recordEdited({
          channelId: harness.channelId,
          subject: { actionId: action.record.id, assignmentVersion: 1 },
          messageId: firstMessage,
        }),
      );
      expect(await harness.deliveryRows()).toEqual([]);
      expect(await run(harness.programs.deliveryWork())).toEqual([]);
      expect(await harness.auditCount()).toBe(auditBefore);
    });
  });

  it('keeps the delivery when the recorded edit names another message than the one it sent', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      await sendAndRecord(harness, action);
      await decide(harness, action, 'rejected');
      await run(
        harness.programs.recordEdited({
          channelId: harness.channelId,
          subject: { actionId: action.record.id, assignmentVersion: 1 },
          messageId: TelegramMessageIdSchema.parse(53),
        }),
      );
      expect(await harness.deliveryRows()).toMatchObject([{ action_id: action.record.id }]);
    });
  });
});

describe('messaging delivery failures', () => {
  it('keeps a transiently failed send pending with its attempt count and last failure, and lists the send again', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const subject = { actionId: action.record.id, assignmentVersion: 1 };
      await run(
        harness.programs.recordFailure({
          channelId: harness.channelId,
          subject,
          failure: 'unavailable',
        }),
      );
      await run(
        harness.programs.recordFailure({
          channelId: harness.channelId,
          subject,
          failure: 'rate_limited',
        }),
      );
      expect(await harness.deliveryRows()).toMatchObject([
        { state: 'pending', message_id: null, last_failure: 'rate_limited' },
      ]);
      expect(await run(harness.programs.deliveryWork())).toMatchObject([{ kind: 'send', subject }]);
    });
  });

  it('keeps the last failure when a send succeeds after a failed attempt', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const subject = { actionId: action.record.id, assignmentVersion: 1 };
      await run(
        harness.programs.recordFailure({
          channelId: harness.channelId,
          subject,
          failure: 'uncertain',
        }),
      );
      await sendAndRecord(harness, action);
      expect(await harness.deliveryRows()).toMatchObject([
        { state: 'sent', message_id: 52, last_failure: 'uncertain' },
      ]);
    });
  });

  it('marks a refused send failed and lists no further send for the assignment', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const subject = { actionId: action.record.id, assignmentVersion: 1 };
      await run(
        harness.programs.recordFailure({
          channelId: harness.channelId,
          subject,
          failure: 'refused',
        }),
      );
      expect(await harness.deliveryRows()).toMatchObject([
        { state: 'failed', message_id: null, last_failure: 'refused' },
      ]);
      expect(await run(harness.programs.deliveryWork())).toEqual([]);
    });
  });

  it('keeps the message ID of a transiently failed edit and lists the edit again', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const subject = { actionId: action.record.id, assignmentVersion: 1 };
      await sendAndRecord(harness, action);
      await decide(harness, action, 'rejected');
      await run(
        harness.programs.recordFailure({
          channelId: harness.channelId,
          subject,
          failure: 'unavailable',
        }),
      );
      expect(await harness.deliveryRows()).toMatchObject([
        { state: 'sent', message_id: 52, last_failure: 'unavailable' },
      ]);
      expect(await run(harness.programs.deliveryWork())).toMatchObject([
        { kind: 'edit', messageId: 52, result: 'rejected' },
      ]);
    });
  });

  it('marks a refused edit failed and then compacts it, listing no further edit', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const subject = { actionId: action.record.id, assignmentVersion: 1 };
      await sendAndRecord(harness, action);
      await decide(harness, action, 'rejected');
      await run(
        harness.programs.recordFailure({
          channelId: harness.channelId,
          subject,
          failure: 'refused',
        }),
      );
      expect(await harness.deliveryRows()).toMatchObject([
        { state: 'failed', message_id: 52, last_failure: 'refused' },
      ]);
      expect(await run(harness.programs.deliveryWork())).toEqual([]);
      expect(await harness.deliveryRows()).toEqual([]);
    });
  });

  it.each(['pending', 'failed'] as const)(
    'compacts a %s delivery whose assignment ended before any message was sent, without an edit',
    async (state) => {
      await withDelivery(async (harness) => {
        const action = await harness.propose('proposal-1');
        const subject = { actionId: action.record.id, assignmentVersion: 1 };
        await run(
          harness.programs.recordFailure({
            channelId: harness.channelId,
            subject,
            failure: state === 'pending' ? 'unavailable' : 'refused',
          }),
        );
        await decide(harness, action, 'rejected');
        expect(await run(harness.programs.deliveryWork())).toEqual([]);
        expect(await harness.deliveryRows()).toEqual([]);
      });
    },
  );

  it('leaves the action, its version, its active assignment, and audit unchanged after delivery failures, so a failure never triggers fallback, expiry, or a change of authority', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const subject = { actionId: action.record.id, assignmentVersion: 1 };
      const auditBefore = await harness.auditCount();
      for (const failure of ['unavailable', 'uncertain', 'rate_limited', 'refused'] as const) {
        await run(
          harness.programs.recordFailure({ channelId: harness.channelId, subject, failure }),
        );
      }
      const after = await harness.financial.write((context) =>
        readActionRow(context, harness.financial.access, action.record.id),
      );
      expect(after?.record).toMatchObject({
        state: 'awaiting_approval',
        version: action.record.version,
        terminalCause: null,
      });
      expect(
        await harness.financial.query(
          'SELECT assignment_version, status FROM stendar_authority_proposal_assignments WHERE action_id = ?',
          [action.record.id],
        ),
      ).toEqual([{ assignment_version: 1, status: 'active' }]);
      expect(await harness.auditCount()).toBe(auditBefore);
    });
  });

  it('refuses to record a delivery for an unknown messaging channel and records nothing', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const exit = await Effect.runPromiseExit(
        harness.programs.recordSent({
          channelId: MessagingChannelIdSchema.parse(`mch_${'f'.repeat(32)}`),
          subject: { actionId: action.record.id, assignmentVersion: 1 },
          messageId: firstMessage,
          referenceIds: [],
          replaces: null,
          paused: false,
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(await harness.deliveryRows()).toEqual([]);
    });
  });
});

type TelegramReply = Effect.Effect<
  ProviderHttpResponse,
  ProviderTransportNotSent | ProviderTransportUncertain
>;

interface RecordedTelegramRequest {
  readonly method: string;
  readonly body: unknown;
  readonly at: number;
  readonly destination: string;
  readonly credentialHandle: string | null;
}

const telegramResponse = (status: number, body: unknown): ProviderHttpResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const telegramOk = (result: unknown): TelegramReply =>
  Effect.succeed(telegramResponse(200, { ok: true, result }));

const telegramError = (
  errorCode: number,
  description: string,
  retryAfter?: number,
): TelegramReply =>
  Effect.succeed(
    telegramResponse(errorCode, {
      ok: false,
      error_code: errorCode,
      description,
      ...(retryAfter === undefined ? {} : { parameters: { retry_after: retryAfter } }),
    }),
  );

const sentMessageResult = (messageId: number) => ({
  message_id: messageId,
  from: { id: 7_000_001, is_bot: true, first_name: 'Stendar test', username: 'stendar_test_bot' },
  chat: { id: 4_200_001, type: 'private', first_name: 'Ada' },
  date: 1_791_460_800,
  text: 'notice',
});

const recordingTelegram = (
  reply: (method: string, occurrence: number) => TelegramReply | undefined = () => undefined,
) => {
  const requests: RecordedTelegramRequest[] = [];
  const transport: ProviderHttpTransport = {
    send: (request) =>
      Effect.gen(function* () {
        const method = request.path.slice(1);
        requests.push({
          method,
          body: typeof request.body === 'string' ? JSON.parse(request.body) : null,
          at: yield* Clock.currentTimeMillis,
          destination: request.destination.kind,
          credentialHandle:
            request.credential.kind === 'opaque_bearer' ? request.credential.handle : null,
        });
        const occurrence = requests.filter((entry) => entry.method === method).length;
        const scripted = reply(method, occurrence);
        if (scripted !== undefined) return yield* scripted;
        switch (method) {
          case 'sendMessage':
            return yield* telegramOk(sentMessageResult(51 + occurrence));
          case 'editMessageText':
            return yield* telegramOk(true);
          case 'getUpdates':
            return yield* Effect.never;
          default:
            return yield* telegramError(404, 'Not Found');
        }
      }),
  };
  return {
    transport,
    requests,
    of: (method: string) => requests.filter((request) => request.method === method),
  };
};

const waitingNotice = [
  'Stendar: a proposal waits for your decision',
  'Buy 10 VTK-USD',
  'Quantity: 10',
  'Plan expires: 2026-10-08T12:15:00.000Z',
  'Decide with: stendar proposals list',
].join('\n');

const withTestClock = <A, E>(program: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(Effect.provide(program, TestClock.layer()));

const settle = Effect.gen(function* () {
  for (let round = 0; round < 20; round += 1) {
    yield* Effect.promise(
      () =>
        new Promise((resolve) => {
          setImmediate(resolve);
        }),
    );
  }
});

const deliverOnce = (
  harness: DeliveryHarness,
  transport: ProviderHttpTransport,
  pacing = makeMessagingChatPacing(),
) => deliverMessagingOnce({ deliveries: harness.programs, transport, pacing });

describe('messaging delivery loop', () => {
  it('sends a waiting proposal one protected plain-text notice to the enrolled chat through the channel credential, records its message ID, and sends nothing on the next pass', async () => {
    await withDelivery(async (harness) => {
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await run(deliverOnce(harness, telegram.transport));
      expect(telegram.requests).toMatchObject([
        {
          method: 'sendMessage',
          destination: 'telegram',
          credentialHandle: `mcr_${'a'.repeat(32)}`,
          body: {
            chat_id: 4_200_001,
            text: waitingNotice,
            link_preview_options: { is_disabled: true },
            protect_content: true,
          },
        },
      ]);
      expect(telegram.requests[0]?.body).not.toHaveProperty('reply_markup');
      expect(telegram.requests[0]?.body).not.toHaveProperty('parse_mode');
      expect(await harness.deliveryRows()).toMatchObject([{ state: 'sent', message_id: 52 }]);
    });
  });

  it('edits the notice to show the rejection with an explicit empty inline keyboard once the proposal is rejected, and compacts its delivery', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await decide(harness, action, 'rejected');
      await run(deliverOnce(harness, telegram.transport));
      expect(telegram.of('editMessageText')).toMatchObject([
        {
          body: {
            chat_id: 4_200_001,
            message_id: 52,
            text: 'Stendar: this proposal no longer waits for your decision\nBuy 10 VTK-USD\nResult: Rejected',
            reply_markup: { inline_keyboard: [] },
          },
        },
      ]);
      expect(await harness.deliveryRows()).toEqual([]);
      await run(deliverOnce(harness, telegram.transport));
      expect(telegram.requests).toHaveLength(2);
    });
  });

  it.each([
    [
      'Telegram answers with a 500',
      () => telegramError(500, 'Internal Server Error'),
      'unavailable',
    ],
    [
      'the transport could not send the request',
      () =>
        Effect.fail(new ProviderTransportNotSent({ reason: 'connect', host: 'api.telegram.org' })),
      'unavailable',
    ],
    [
      'the send timed out after the request left',
      () =>
        Effect.fail(
          new ProviderTransportUncertain({ reason: 'timeout', host: 'api.telegram.org' }),
        ),
      'uncertain',
    ],
    [
      'Telegram answers with a body that is not a Bot API response',
      () => Effect.succeed(telegramResponse(200, '<html>502 Bad Gateway</html>')),
      'uncertain',
    ],
  ] as const)(
    'keeps the notice pending when %s, and sends it again on the next pass',
    async (_label, failure, lastFailure) => {
      await withDelivery(async (harness) => {
        await harness.propose('proposal-1');
        const telegram = recordingTelegram((method, occurrence) =>
          method === 'sendMessage' && occurrence === 1 ? failure() : undefined,
        );
        await run(deliverOnce(harness, telegram.transport));
        expect(await harness.deliveryRows()).toMatchObject([
          { state: 'pending', message_id: null, last_failure: lastFailure },
        ]);
        await run(deliverOnce(harness, telegram.transport));
        expect(telegram.of('sendMessage')).toHaveLength(2);
        expect(await harness.deliveryRows()).toMatchObject([{ state: 'sent', message_id: 53 }]);
      });
    },
  );

  it('stops sending a notice that Telegram refuses with a 403, and records the delivery as failed', async () => {
    await withDelivery(async (harness) => {
      await harness.propose('proposal-1');
      const telegram = recordingTelegram((method) =>
        method === 'sendMessage'
          ? telegramError(403, 'Forbidden: bot was blocked by the user')
          : undefined,
      );
      await run(deliverOnce(harness, telegram.transport));
      await run(deliverOnce(harness, telegram.transport));
      expect(telegram.of('sendMessage')).toHaveLength(1);
      expect(await harness.deliveryRows()).toMatchObject([
        { state: 'failed', last_failure: 'refused' },
      ]);
    });
  });

  it('keeps the message ID after a failed edit and edits again on the next pass', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      const telegram = recordingTelegram((method, occurrence) =>
        method === 'editMessageText' && occurrence === 1
          ? telegramError(502, 'Bad Gateway')
          : undefined,
      );
      await run(deliverOnce(harness, telegram.transport));
      await decide(harness, action, 'rejected');
      await run(deliverOnce(harness, telegram.transport));
      expect(await harness.deliveryRows()).toMatchObject([
        { state: 'sent', message_id: 52, last_failure: 'unavailable' },
      ]);
      await run(deliverOnce(harness, telegram.transport));
      expect(telegram.of('editMessageText')).toHaveLength(2);
      expect(await harness.deliveryRows()).toEqual([]);
    });
  });

  it('sends the notice again on the next pass when recording its message ID fails, so delivery is at least once and the pass survives the storage fault', async () => {
    await withDelivery(async (harness) => {
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await harness.financial.execute(
        `CREATE TRIGGER fail_delivery_insert BEFORE INSERT ON ${deliveriesTable} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      await run(deliverOnce(harness, telegram.transport));
      expect(await harness.deliveryRows()).toEqual([]);
      await harness.financial.execute('DROP TRIGGER fail_delivery_insert');
      await run(deliverOnce(harness, telegram.transport));
      expect(telegram.of('sendMessage')).toHaveLength(2);
      expect(await harness.deliveryRows()).toMatchObject([{ state: 'sent', message_id: 53 }]);
    });
  });

  it('sends at most one message per second to a chat, one message per pass', async () => {
    await withDelivery(async (harness) => {
      for (const key of ['proposal-1', 'proposal-2', 'proposal-3']) await harness.propose(key);
      const telegram = recordingTelegram();
      await withTestClock(
        Effect.gen(function* () {
          const pacing = makeMessagingChatPacing();
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* TestClock.adjust(999);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* TestClock.adjust(1);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* TestClock.adjust(1_000);
          yield* deliverOnce(harness, telegram.transport, pacing);
        }),
      );
      expect(telegram.of('sendMessage').map((request) => request.at)).toEqual([0, 1_000, 2_000]);
    });
  });

  it('honors retry_after on a 429: records the notice as rate limited and sends nothing more to that chat until retry_after has passed', async () => {
    await withDelivery(async (harness) => {
      for (const key of ['proposal-1', 'proposal-2']) await harness.propose(key);
      const telegram = recordingTelegram((method, occurrence) =>
        method === 'sendMessage' && occurrence === 1
          ? telegramError(429, 'Too Many Requests: retry after 5', 5)
          : undefined,
      );
      await withTestClock(
        Effect.gen(function* () {
          const pacing = makeMessagingChatPacing();
          yield* deliverOnce(harness, telegram.transport, pacing);
          expect(yield* Effect.promise(() => harness.deliveryRows())).toMatchObject([
            { state: 'pending', last_failure: 'rate_limited' },
          ]);
          yield* TestClock.adjust(4_999);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* TestClock.adjust(1);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* TestClock.adjust(1_000);
          yield* deliverOnce(harness, telegram.transport, pacing);
        }),
      );
      expect(telegram.of('sendMessage').map((request) => request.at)).toEqual([0, 5_000, 6_000]);
      expect(await harness.deliveryRows()).toMatchObject([{ state: 'sent' }, { state: 'sent' }]);
    });
  });

  it('compares proposals with delivery records every second while a getUpdates long poll is still waiting, and shows a result before it sends a newer notice', async () => {
    await withDelivery(async (harness) => {
      const first = await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      const pollPrograms = {
        pollTargets: () =>
          Effect.succeed([
            {
              channelId: harness.channelId,
              credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'a'.repeat(32)}`),
              afterUpdateId: null,
              enrolledUserId: TelegramUserIdSchema.parse(chatId),
            },
          ]),
        commitPollBatch: () => Effect.die(new Error('the long poll in this test never returns')),
        recordConflict: () => Effect.die(new Error('the long poll in this test never conflicts')),
        retryRemovals: () => Effect.die(new Error('this test ends before the first sweep')),
      };
      await withTestClock(
        Effect.gen(function* () {
          const loop = yield* Effect.forkChild(
            runMessagingDelivery({
              programs: pollPrograms,
              deliveries: harness.programs,
              transport: telegram.transport,
            }),
          );
          yield* settle;
          expect(telegram.of('sendMessage')).toHaveLength(1);
          yield* Effect.promise(() => harness.propose('proposal-2'));
          yield* Effect.promise(() => decide(harness, first, 'rejected'));
          yield* TestClock.adjust(1_000);
          yield* settle;
          yield* TestClock.adjust(1_000);
          yield* settle;
          yield* Fiber.interrupt(loop);
        }),
      );
      expect(telegram.of('getUpdates')).toHaveLength(1);
      expect(telegram.of('editMessageText').map((request) => request.at)).toEqual([1_000]);
      expect(telegram.of('sendMessage').map((request) => request.at)).toEqual([0, 2_000]);
    });
  });
});

const approvals = MessagingDecisionSettingsSchema.parse({
  kind: 'approve_and_reject',
  cap: { kind: 'bounded', amount: '1000' },
});
const notifyOnly = MessagingDecisionSettingsSchema.parse({ kind: 'notify' });
const rejectOnly = MessagingDecisionSettingsSchema.parse({ kind: 'reject' });
const decisionCallback = /^v1:[A-Za-z0-9_-]{22}$/u;

const ReplyMarkupBodySchema = z.object({
  reply_markup: z.object({
    inline_keyboard: z.array(z.array(z.object({ text: z.string(), callback_data: z.string() }))),
  }),
});

const keyboardOf = (request: RecordedTelegramRequest | undefined) => {
  const parsed = ReplyMarkupBodySchema.safeParse(request?.body);
  return parsed.success ? parsed.data.reply_markup.inline_keyboard : null;
};

const pollOnce = (harness: DeliveryHarness, transport: ProviderHttpTransport) =>
  pollMessagingChannelsOnce({
    programs: harness.channels,
    deliveries: harness.programs,
    transport,
  });

const tapUpdate = (input: {
  readonly updateId: number;
  readonly fromId: number;
  readonly messageId: number;
  readonly data: string;
}) => ({
  update_id: input.updateId,
  callback_query: {
    id: `query-${String(input.updateId)}`,
    from: { id: input.fromId, is_bot: false, first_name: 'Tapper' },
    message: {
      message_id: input.messageId,
      chat: { id: 4_200_001, type: 'private', first_name: 'Ada' },
      date: 1_791_460_800,
      text: 'notice',
    },
    chat_instance: '-1',
    data: input.data,
  },
});

const polledOnceWith = (updates: readonly unknown[]) =>
  recordingTelegram((method, occurrence) =>
    method === 'getUpdates' ? telegramOk(occurrence === 1 ? updates : []) : undefined,
  );

describe('messaging decision buttons in the delivery loop', () => {
  it('sends a waiting proposal one notice with Approve and Reject buttons, each carrying its own v1 reference, once approvals are on', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      expect(telegram.of('sendMessage')).toHaveLength(1);
      const keyboard = keyboardOf(telegram.of('sendMessage')[0]);
      expect(keyboard?.map((row) => row.map((button) => button.text))).toEqual([
        ['Approve', 'Reject'],
      ]);
      const [approve, reject] = keyboard?.[0] ?? [];
      expect(approve?.callback_data).toMatch(decisionCallback);
      expect(reject?.callback_data).toMatch(decisionCallback);
      expect(approve?.callback_data).not.toBe(reject?.callback_data);
      expect(await harness.deliveryRows()).toMatchObject([{ state: 'sent', message_id: 52 }]);
    });
  });

  it('replaces a notice without buttons once approvals turn on, and edits the old notice to say a newer message replaces it with an empty inline keyboard', async () => {
    await withDelivery(async (harness) => {
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await harness.setSettings(approvals);
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      expect(telegram.requests.map((request) => request.method)).toEqual([
        'sendMessage',
        'sendMessage',
        'editMessageText',
      ]);
      expect(keyboardOf(telegram.of('sendMessage')[0])).toBeNull();
      expect(keyboardOf(telegram.of('sendMessage')[1])?.[0]).toHaveLength(2);
      expect(telegram.of('editMessageText')[0]?.body).toEqual({
        chat_id: 4_200_001,
        message_id: 52,
        text: 'Stendar: a newer message replaces this one\nBuy 10 VTK-USD',
        reply_markup: { inline_keyboard: [] },
      });
    });
  });

  it.each([
    {
      when: 'a stop holds it',
      end: async (harness: DeliveryHarness) => {
        await holdWaitingWork(harness);
      },
      result:
        'Because of an emergency stop, this action never starts, even after someone lifts the stop. Propose it again after that if you still want it.\nWhile stendar proposals list still shows it, you can reject it with stendar proposals decide.',
    },
    {
      when: 'it was rejected',
      end: (harness: DeliveryHarness, action: ActionRow) => decide(harness, action, 'rejected'),
      result: 'Rejected',
    },
  ])(
    'takes the buttons off the older message, then ends the newer one, when $when before the older one was edited',
    async ({ end, result }) => {
      await withDelivery(async (harness) => {
        const action = await harness.propose('proposal-1');
        const telegram = recordingTelegram();
        const deliver = () =>
          run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
        await harness.setSettings(approvals);
        await deliver();
        await harness.setSettings(rejectOnly);
        await deliver();
        await end(harness, action);
        for (let pass = 0; pass < 4; pass += 1) await deliver();

        expect(telegram.requests.map(({ method }) => method)).toEqual([
          'sendMessage',
          'sendMessage',
          'editMessageText',
          'editMessageText',
        ]);
        expect(
          telegram.of('sendMessage').map((request) =>
            keyboardOf(request)
              ?.flat()
              .map(({ text }) => text),
          ),
        ).toEqual([['Approve', 'Reject'], ['Reject']]);
        expect(telegram.of('editMessageText').map(({ body }) => body)).toEqual([
          {
            chat_id: 4_200_001,
            message_id: 52,
            text: 'Stendar: a newer message replaces this one\nBuy 10 VTK-USD',
            reply_markup: { inline_keyboard: [] },
          },
          {
            chat_id: 4_200_001,
            message_id: 53,
            text: `Stendar: this proposal no longer waits for your decision\nBuy 10 VTK-USD\nResult: ${result}`,
            reply_markup: { inline_keyboard: [] },
          },
        ]);
      });
    },
  );

  it('sends nothing more and issues no reference for a waiting proposal once trusted time reaches its plan validUntil, before any expiry sweep ends it', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await advanceWhilePolling(harness, Date.parse(planValidUntil) - financialStart);
      for (let pass = 0; pass < 4; pass += 1) {
        await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      }
      const issued = await run(
        harness.programs.issueReferences({
          channelId: harness.channelId,
          subject: { actionId: action.record.id, assignmentVersion: 1 },
          outcomes: ['approve', 'reject'],
        }),
      );
      const waiting = await harness.financial.write((context) =>
        readActionRow(context, harness.financial.access, action.record.id),
      );
      expect(telegram.requests.map((request) => request.method)).toEqual(['sendMessage']);
      expect(issued).toEqual({ kind: 'stale' });
      expect(waiting?.record.state).toBe('awaiting_approval');
    });
  });

  it('still sends a later proposal its notice in the same chat while an earlier proposal whose plan reached validUntil keeps its message on screen, before any expiry sweep ends it', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const ended = await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await advanceWhilePolling(harness, Date.parse(planValidUntil) - financialStart);
      const laterValidUntil = iso(financialStart + 1_800_000);
      await harness.propose('proposal-2', { validUntil: laterValidUntil });
      for (let pass = 0; pass < 4; pass += 1) {
        await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      }
      const waiting = await harness.financial.write((context) =>
        readActionRow(context, harness.financial.access, ended.record.id),
      );
      expect(telegram.requests.map((request) => request.method)).toEqual([
        'sendMessage',
        'sendMessage',
      ]);
      expect(telegram.of('sendMessage')[1]?.body).toMatchObject({
        chat_id: 4_200_001,
        text: matching.stringContaining(`Plan expires: ${laterValidUntil}`),
      });
      expect(keyboardOf(telegram.of('sendMessage')[1])?.[0]).toHaveLength(2);
      expect(waiting?.record.state).toBe('awaiting_approval');
    });
  });

  it('honors retry_after on a 429 for the edit that marks a replaced notice, and edits that chat again only once retry_after has passed', async () => {
    await withDelivery(async (harness) => {
      await harness.propose('proposal-1');
      const telegram = recordingTelegram((method, occurrence) =>
        method === 'editMessageText' && occurrence === 1
          ? telegramError(429, 'Too Many Requests: retry after 5', 5)
          : undefined,
      );
      await withTestClock(
        Effect.gen(function* () {
          const pacing = makeMessagingChatPacing();
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* Effect.promise(() => harness.setSettings(approvals));
          yield* TestClock.adjust(1_000);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* TestClock.adjust(1_000);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* TestClock.adjust(1_000);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* TestClock.adjust(3_999);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* TestClock.adjust(1);
          yield* deliverOnce(harness, telegram.transport, pacing);
          yield* TestClock.adjust(1_000);
          yield* deliverOnce(harness, telegram.transport, pacing);
        }),
      );
      expect(telegram.of('sendMessage').map((request) => request.at)).toEqual([0, 1_000]);
      expect(
        telegram.of('editMessageText').map((request) => ({
          at: request.at,
          messageId: z.object({ message_id: z.number() }).parse(request.body).message_id,
        })),
      ).toEqual([
        { at: 2_000, messageId: 52 },
        { at: 7_000, messageId: 52 },
      ]);
    });
  });

  it('replaces a notice with buttons by one without buttons once decisions turn off', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await harness.setSettings(notifyOnly);
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      expect(telegram.of('sendMessage')).toHaveLength(2);
      expect(keyboardOf(telegram.of('sendMessage')[1])).toBeNull();
    });
  });
});

const pausedNotice = [
  'Stendar: a proposal waits for your decision',
  'Buy 10 VTK-USD',
  'Quantity: 10',
  'Plan expires: 2026-10-08T12:15:00.000Z',
  "Telegram decisions are paused because someone else may hold this bot's token.",
  'Revoke the bot token in @BotFather, then run: stendar messaging telegram token replace',
  'Decide with: stendar proposals list',
].join('\n');

const clearConflict = (harness: DeliveryHarness): Promise<void> =>
  harness.financial.write((context) => {
    const channel = readTelegramChannel(context, {
      access: harness.financial.access,
      channelId: harness.channelId,
    });
    if (channel === null) throw new Error('expected the channel');
    const checked = Unchanged.confirm(
      context,
      ReadSnapshot.take(
        context,
        messagingChannelBot({ access: harness.financial.access, channelId: harness.channelId }),
      ),
    );
    if (checked.kind !== 'unchanged') throw new Error('expected the same bot');
    replaceMessagingCredential(context, {
      access: harness.financial.access,
      channel,
      checkedBot: checked.proof,
      credentialHandle: channel.credentialHandle,
      replaceRequestId: MessagingReplaceRequestIdSchema.parse(`mrq_${'f'.repeat(32)}`),
      clearConflict: true,
      recordedAt: iso(financialStart),
    });
  });

const parityValuation = {
  kind: 'stablecoin_parity',
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  rate: '1',
};
const controlCurrencyValuation = { kind: 'control_currency' };

const usdOnlyExchangeEnvelope = {
  schemaVersion: 2,
  workspaceId: 'default',
  accountId: 'venue-account-1',
  baseAsset: 'BTC',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '0.001',
  orderType: 'limit',
  limitPrice: '100',
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
  feeAsset: 'USD',
  feeSource: 'binding_schedule',
  feeBound: '0.5',
  feeRate: null,
  completion: { kind: 'exact', quantity: '0.001' },
  executionBinding: {
    bindingId: `con_${'a'.repeat(32)}`,
    revision: 3,
    capabilityDigest: 'b'.repeat(64),
    connectorId: 'coinbase-advanced-trade',
  },
  executionPosture: 'live_rail',
  requiredRecoveryStrength: 'none',
  validUntil: planValidUntil,
  permittedVariation: { kind: 'within_price_bound' },
  valuation: { quote: controlCurrencyValuation, fee: controlCurrencyValuation },
};

const exchangeMaterialFor =
  (envelope: Readonly<Record<string, unknown>>): DecisionMaterialBuilder =>
  (source) =>
    exchangeDecisionMaterial({
      ...source,
      envelope: { ...envelope, validUntil: source.validUntil },
    });

const NoticeTextBodySchema = z.object({ text: z.string() });
const parityWarning =
  'USDC valuation: Stendar values USDC at one US dollar for this order. Turn this off with stendar valuation parity off.';

describe('messaging decision notices for exchange plans that value USDC at one US dollar', () => {
  it.each([
    [
      'only the quote asset',
      {
        ...usdOnlyExchangeEnvelope,
        quoteAsset: 'USDC',
        valuation: { quote: parityValuation, fee: controlCurrencyValuation },
      },
    ],
    [
      'only the fee asset',
      {
        ...usdOnlyExchangeEnvelope,
        feeAsset: 'USDC',
        valuation: { quote: controlCurrencyValuation, fee: parityValuation },
      },
    ],
  ])(
    'shows the parity warning and the turn-off command on the notice that carries Approve when %s uses parity',
    async (_name, envelope) => {
      await withDelivery(
        async (harness) => {
          await harness.setSettings(approvals);
          await harness.propose('proposal-1');
          const telegram = recordingTelegram();
          await run(deliverOnce(harness, telegram.transport));
          const sent = telegram.of('sendMessage');
          expect(sent).toHaveLength(1);
          expect(keyboardOf(sent[0])?.map((row) => row.map((button) => button.text))).toEqual([
            ['Approve', 'Reject'],
          ]);
          expect(NoticeTextBodySchema.parse(sent[0]?.body).text.split('\n')).toContain(
            parityWarning,
          );
        },
        { material: exchangeMaterialFor(envelope) },
      );
    },
  );

  it('shows no parity warning and still offers Approve when the plan values both assets in US dollars', async () => {
    await withDelivery(
      async (harness) => {
        await harness.setSettings(approvals);
        await harness.propose('proposal-1');
        const telegram = recordingTelegram();
        await run(deliverOnce(harness, telegram.transport));
        const sent = telegram.of('sendMessage');
        expect(sent).toHaveLength(1);
        expect(keyboardOf(sent[0])?.map((row) => row.map((button) => button.text))).toEqual([
          ['Approve', 'Reject'],
        ]);
        const text = NoticeTextBodySchema.parse(sent[0]?.body).text;
        expect(text).toContain('Valuation: quote control_currency, fee control_currency');
        expect(text).not.toContain('one US dollar');
        expect(text).not.toContain('stendar valuation parity off');
      },
      { material: exchangeMaterialFor(usdOnlyExchangeEnvelope) },
    );
  });
});

describe('messaging token conflicts in the delivery loop', () => {
  it('replaces a notice with buttons by a paused notice without buttons that names the token replace step and the list command, edits the old notice to remove its buttons, and issues no reference while the conflict holds', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await run(
        harness.channels.recordConflict({ channelId: harness.channelId, reason: 'webhook_set' }),
      );
      for (let pass = 0; pass < 3; pass += 1) {
        await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      }
      expect(telegram.requests.map((request) => request.method)).toEqual([
        'sendMessage',
        'sendMessage',
        'editMessageText',
      ]);
      expect(telegram.of('sendMessage')[1]?.body).toEqual({
        chat_id: 4_200_001,
        text: pausedNotice,
        link_preview_options: { is_disabled: true },
        protect_content: true,
      });
      expect(telegram.of('editMessageText')[0]?.body).toEqual({
        chat_id: 4_200_001,
        message_id: 52,
        text: 'Stendar: a newer message replaces this one\nBuy 10 VTK-USD',
        reply_markup: { inline_keyboard: [] },
      });
      expect(
        await run(
          harness.programs.issueReferences({
            channelId: harness.channelId,
            subject: { actionId: action.record.id, assignmentVersion: 1 },
            outcomes: ['approve', 'reject'],
          }),
        ),
      ).toEqual({ kind: 'stale' });
    });
  });

  it('sends fresh Approve and Reject buttons in place of the paused notice once a token replace clears the conflict', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await run(
        harness.channels.recordConflict({ channelId: harness.channelId, reason: 'second_poller' }),
      );
      for (let pass = 0; pass < 2; pass += 1) {
        await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      }
      await clearConflict(harness);
      for (let pass = 0; pass < 2; pass += 1) {
        await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      }
      const sent = telegram.of('sendMessage');
      expect(sent).toHaveLength(3);
      expect(keyboardOf(sent[1])).toBeNull();
      expect(keyboardOf(sent[2])?.[0]?.map((button) => button.text)).toEqual(['Approve', 'Reject']);
      expect(
        telegram
          .of('editMessageText')
          .map((request) => z.object({ message_id: z.number() }).parse(request.body).message_id),
      ).toEqual([52, 53]);
    });
  });

  it('asks getWebhookInfo once when getUpdates answers 409, records the conflict, retires the live references, and stops calling getUpdates without ever calling deleteWebhook', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const sender = recordingTelegram();
      await run(deliverOnce(harness, sender.transport));
      const telegram = recordingTelegram((method) => {
        if (method === 'getUpdates') return telegramError(409, 'Conflict: can not use getUpdates');
        if (method === 'getWebhookInfo') {
          return telegramOk({
            url: 'https://hooks.example/bot',
            has_custom_certificate: false,
            pending_update_count: 0,
          });
        }
        return undefined;
      });
      await run(pollOnce(harness, telegram.transport));
      await run(pollOnce(harness, telegram.transport));
      expect(
        telegram.requests
          .filter((request) => request.credentialHandle === `mcr_${'a'.repeat(32)}`)
          .map((request) => request.method),
      ).toEqual(['getUpdates', 'getWebhookInfo']);
      const pending = await harness.financial.query(
        "SELECT COUNT(*) AS count FROM stendar_authority_messaging_references WHERE action_id = ? AND state = 'pending'",
        [action.record.id],
      );
      expect(Number(pending[0]?.count)).toBe(0);
    });
  });
});

const revokedTelegram = () =>
  recordingTelegram((method) =>
    method === 'sendMessage' || method === 'editMessageText'
      ? telegramError(401, 'Unauthorized')
      : undefined,
  );

describe('messaging deliveries after a token replace', () => {
  it('delivers the notices that a revoked token failed once a token replace succeeds, on the new handle with the current offer, and accepts no reference retired before the replace', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const first = await harness.propose('proposal-1');
      const sender = recordingTelegram();
      await run(deliverOnce(harness, sender.transport));
      const oldApprove = keyboardOf(sender.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      await harness.setSettings(rejectOnly);
      await harness.propose('proposal-2');
      const revoked = revokedTelegram();
      for (let pass = 0; pass < 2; pass += 1) {
        await run(deliverOnce(harness, revoked.transport, makeMessagingChatPacing()));
      }
      expect((await harness.deliveryRows()).map((row) => row.state)).toEqual(['failed', 'failed']);
      expect(
        await run(
          harness.channels.replaceCredential({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId(enrolledHuman),
            channelId: harness.channelId,
            botToken: `7000001:AAH${'n'.repeat(32)}`,
            replaceRequestId: MessagingReplaceRequestIdSchema.parse(`mrq_${'e'.repeat(32)}`),
          }),
        ),
      ).toMatchObject({ kind: 'replaced' });
      const renewed = recordingTelegram();
      for (let pass = 0; pass < 2; pass += 1) {
        await run(deliverOnce(harness, renewed.transport, makeMessagingChatPacing()));
      }
      const sent = renewed.of('sendMessage');
      expect(sent).toHaveLength(2);
      expect(sent.every((request) => request.credentialHandle !== `mcr_${'a'.repeat(32)}`)).toBe(
        true,
      );
      expect(sent.map((request) => keyboardOf(request)?.[0]?.map((button) => button.text))).toEqual(
        [['Reject'], ['Reject']],
      );
      const tapper = polledOnceWith([
        tapUpdate({ updateId: 9_001, fromId: 4_200_001, messageId: 52, data: oldApprove }),
      ]);
      await run(pollOnce(harness, tapper.transport));
      expect(tapper.of('answerCallbackQuery')[0]?.body).toMatchObject({
        text: 'This button no longer works. Use the newest message or stendar proposals list.',
      });
      const waiting = await harness.financial.write((context) =>
        readActionRow(context, harness.financial.access, first.record.id),
      );
      expect(waiting?.record.state).toBe('awaiting_approval');
    });
  });
});

describe('messaging delivery failures that land after the channel changed', () => {
  it('records no failure for a send that used the previous token once a replace changed the handle, so the next pass sends on the new token', async () => {
    await withDelivery(async (harness) => {
      const action = await harness.propose('proposal-1');
      await run(
        harness.channels.replaceCredential({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: humanId(enrolledHuman),
          channelId: harness.channelId,
          botToken: `7000001:AAH${'n'.repeat(32)}`,
          replaceRequestId: MessagingReplaceRequestIdSchema.parse(`mrq_${'e'.repeat(32)}`),
        }),
      );
      await run(
        harness.programs.recordFailure({
          channelId: harness.channelId,
          subject: { actionId: action.record.id, assignmentVersion: 1 },
          failure: 'refused',
          credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'a'.repeat(32)}`),
        }),
      );
      expect(await harness.deliveryRows()).toEqual([]);
    });
  });

  it('records no failure for an edit that fails after the channel was disconnected, so no row outlives the channel', async () => {
    await withDelivery(
      async (harness) => {
        const action = await harness.propose('proposal-1');
        await run(
          harness.channels.disconnect({
            humanId: humanId(enrolledHuman),
            channelId: harness.channelId,
          }),
        );
        await run(
          harness.programs.recordFailure({
            channelId: harness.channelId,
            subject: { actionId: action.record.id, assignmentVersion: 1 },
            failure: 'refused',
          }),
        );
        expect(await harness.deliveryRows()).toEqual([]);
      },
      { transport: recordingTelegram().transport },
    );
  });

  it('logs a warning with only the channel identifier when a disconnect edit fails with an error other than 429', async () => {
    const telegram = recordingTelegram((method) =>
      method === 'editMessageText'
        ? telegramError(400, 'Bad Request: message to edit not found')
        : undefined,
    );
    const warnings = await warningsOf(
      makeTelegramButtonClear({ transport: telegram.transport })({
        channelId: MessagingChannelIdSchema.parse(`mch_${'a'.repeat(32)}`),
        credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'a'.repeat(32)}`),
        chatId,
        messages: [{ messageId: TelegramMessageIdSchema.parse(61), title: 'Buy 10 VTK-USD' }],
      }),
    );
    expect(warnings).toEqual([
      {
        message:
          'messaging disconnect edit failed; the message keeps its old text and its buttons decide nothing',
        context: { channelId: `mch_${'a'.repeat(32)}` },
      },
    ]);
  });
});

describe('messaging token conflicts in notify mode', () => {
  it('replaces an open notice without buttons by a paused notice when a conflict is recorded, and by a plain notice again once a token replace clears it, so no message keeps saying decisions are paused', async () => {
    await withDelivery(async (harness) => {
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await run(
        harness.channels.recordConflict({ channelId: harness.channelId, reason: 'webhook_set' }),
      );
      for (let pass = 0; pass < 2; pass += 1) {
        await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      }
      await clearConflict(harness);
      for (let pass = 0; pass < 3; pass += 1) {
        await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      }
      expect(
        telegram
          .of('sendMessage')
          .map((request) => z.object({ text: z.string() }).parse(request.body).text),
      ).toEqual([waitingNotice, pausedNotice, waitingNotice]);
      expect(
        telegram
          .of('editMessageText')
          .map((request) => z.object({ message_id: z.number() }).parse(request.body).message_id),
      ).toEqual([52, 53]);
    });
  });
});

describe('messaging channel disconnect in the delivery loop', () => {
  it('edits each open message on disconnect to say Telegram was disconnected with an empty inline keyboard, retires its references, compacts its delivery, and no later tap reaches the decision program', async () => {
    const telegram = recordingTelegram();
    await withDelivery(
      async (harness) => {
        await harness.setSettings(approvals);
        const action = await harness.propose('proposal-1');
        await run(deliverOnce(harness, telegram.transport));
        const approve = keyboardOf(telegram.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
        expect(
          await run(
            harness.channels.disconnect({
              humanId: humanId(enrolledHuman),
              channelId: harness.channelId,
            }),
          ),
        ).toMatchObject({ kind: 'disconnected' });
        expect(telegram.of('editMessageText').map((request) => request.body)).toEqual([
          {
            chat_id: 4_200_001,
            message_id: 52,
            text: 'Stendar: Telegram was disconnected, so this message has no buttons\nBuy 10 VTK-USD\nDecide with: stendar proposals list',
            reply_markup: { inline_keyboard: [] },
          },
        ]);
        expect(await harness.deliveryRows()).toEqual([]);
        const pending = await harness.financial.query(
          "SELECT COUNT(*) AS count FROM stendar_authority_messaging_references WHERE action_id = ? AND state = 'pending'",
          [action.record.id],
        );
        expect(Number(pending[0]?.count)).toBe(0);
        const poller = polledOnceWith([
          tapUpdate({ updateId: 9_001, fromId: 4_200_001, messageId: 52, data: approve }),
        ]);
        await run(pollOnce(harness, poller.transport));
        expect(
          poller
            .of('getUpdates')
            .filter((request) => request.credentialHandle === `mcr_${'a'.repeat(32)}`),
        ).toEqual([]);
        const waiting = await harness.financial.write((context) =>
          readActionRow(context, harness.financial.access, action.record.id),
        );
        expect(waiting?.record.state).toBe('awaiting_approval');
      },
      { transport: telegram.transport },
    );
  });
});

const disconnectWith = async (
  reply: (occurrence: number) => TelegramReply | undefined,
  openMessages = 1,
): Promise<{
  readonly result: unknown;
  readonly editTimes: readonly number[];
  readonly editedMessages: readonly number[];
  readonly deletions: readonly Readonly<Record<string, unknown>>[];
}> => {
  const telegram = recordingTelegram((method, occurrence) =>
    method === 'editMessageText' ? reply(occurrence) : undefined,
  );
  return withDelivery(
    async (harness) => {
      await harness.setSettings(approvals);
      const sender = recordingTelegram();
      for (let index = 1; index <= openMessages; index += 1) {
        await harness.propose(`proposal-${String(index)}`);
        await run(deliverOnce(harness, sender.transport, makeMessagingChatPacing()));
      }
      const result = await withTestClock(
        Effect.gen(function* () {
          const disconnecting = yield* Effect.forkChild(
            harness.channels.disconnect({
              humanId: humanId(enrolledHuman),
              channelId: harness.channelId,
            }),
          );
          for (let second = 0; second < 45; second += 1) {
            yield* settle;
            yield* TestClock.adjust(1_000);
          }
          return yield* Fiber.join(disconnecting);
        }),
      );
      return {
        result,
        editTimes: telegram.of('editMessageText').map((request) => request.at),
        editedMessages: telegram
          .of('editMessageText')
          .map((request) => z.object({ message_id: z.number() }).parse(request.body).message_id),
        deletions: await harness.financial.query(
          "SELECT kind, state FROM stendar_authority_messaging_secret_effects WHERE kind = 'delete'",
        ),
      };
    },
    { transport: telegram.transport },
  );
};

describe('messaging sends that finish after a disconnect', () => {
  it('records no delivery for a send that Telegram answered after the channel was disconnected, so no row outlives the channel', async () => {
    await withDelivery(
      async (harness) => {
        const action = await harness.propose('proposal-1');
        await run(
          harness.channels.disconnect({
            humanId: humanId(enrolledHuman),
            channelId: harness.channelId,
          }),
        );
        await run(
          harness.programs.recordSent({
            channelId: harness.channelId,
            subject: { actionId: action.record.id, assignmentVersion: 1 },
            messageId: firstMessage,
            referenceIds: [],
            replaces: null,
            paused: false,
          }),
        );
        expect(await harness.deliveryRows()).toEqual([]);
      },
      { transport: recordingTelegram().transport },
    );
  });
});

describe('messaging disconnect button edits under Telegram rate limits', () => {
  it('waits the retry_after of a 429 on a disconnect edit and edits the message again, then deletes the token', async () => {
    const outcome = await disconnectWith((occurrence) =>
      occurrence === 1 ? telegramError(429, 'Too Many Requests: retry after 3', 3) : undefined,
    );
    expect(outcome.result).toMatchObject({ kind: 'disconnected' });
    expect(outcome.editTimes).toEqual([0, 3_000]);
    expect(outcome.deletions).toEqual([{ kind: 'delete', state: 'removed' }]);
  });

  it.each([
    {
      bound: 'two retries',
      retryAfter: 1,
      editTimes: [0, 1_000, 2_000],
    },
    {
      bound: '30 seconds of retry_after waiting',
      retryAfter: 20,
      editTimes: [0, 20_000],
    },
  ])(
    'skips a disconnect edit that is still rate limited after $bound, still disconnects, and still deletes the token',
    async ({ retryAfter, editTimes }) => {
      const outcome = await disconnectWith(() =>
        telegramError(429, `Too Many Requests: retry after ${String(retryAfter)}`, retryAfter),
      );
      expect(outcome.result).toMatchObject({ kind: 'disconnected' });
      expect(outcome.editTimes).toEqual(editTimes);
      expect(outcome.deletions).toEqual([{ kind: 'delete', state: 'removed' }]);
    },
  );

  it('shares the 30 seconds of retry_after waiting across every open message of one disconnect, so once the first message spends it each later message gets one attempt, one second apart in the chat, and the token is still deleted', async () => {
    const outcome = await disconnectWith(
      () => telegramError(429, 'Too Many Requests: retry after 20', 20),
      3,
    );
    expect(outcome.result).toMatchObject({ kind: 'disconnected' });
    const [first, retried, ...later] = outcome.editedMessages;
    expect(retried).toBe(first);
    expect([first, ...later].toSorted()).toEqual([52, 53, 54]);
    expect(outcome.editTimes).toEqual([0, 20_000, 21_000, 22_000]);
    expect(outcome.deletions).toEqual([{ kind: 'delete', state: 'removed' }]);
  });

  it('spaces disconnect edits one second apart within a chat without delaying the edits of another chat', async () => {
    const telegram = recordingTelegram();
    const clear = makeTelegramButtonClear({ transport: telegram.transport });
    const message = (messageId: number) => ({
      messageId: TelegramMessageIdSchema.parse(messageId),
      title: 'Buy 10 VTK-USD',
    });
    await withTestClock(
      Effect.gen(function* () {
        const clearing = yield* Effect.forkChild(
          Effect.all(
            [
              clear({
                channelId: MessagingChannelIdSchema.parse(`mch_${'a'.repeat(32)}`),
                credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'a'.repeat(32)}`),
                chatId,
                messages: [message(61), message(62), message(63)],
              }),
              clear({
                channelId: MessagingChannelIdSchema.parse(`mch_${'b'.repeat(32)}`),
                credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'b'.repeat(32)}`),
                chatId: TelegramChatIdSchema.parse(4_200_002),
                messages: [message(71)],
              }),
            ],
            { concurrency: 'unbounded' },
          ),
        );
        for (let second = 0; second < 5; second += 1) {
          yield* settle;
          yield* TestClock.adjust(1_000);
        }
        yield* Fiber.join(clearing);
      }),
    );
    const edits = telegram.of('editMessageText').map((request) => {
      const body = z.object({ chat_id: z.number(), message_id: z.number() }).parse(request.body);
      return { chat: body.chat_id, message: body.message_id, at: request.at };
    });
    expect(edits.filter((edit) => edit.chat === 4_200_001)).toEqual([
      { chat: 4_200_001, message: 61, at: 0 },
      { chat: 4_200_001, message: 62, at: 1_000 },
      { chat: 4_200_001, message: 63, at: 2_000 },
    ]);
    expect(edits.filter((edit) => edit.chat === 4_200_002)).toEqual([
      { chat: 4_200_002, message: 71, at: 0 },
    ]);
  });

  it('keeps the one-second spacing when a 429 asks for no wait, editing the message again one second later', async () => {
    const outcome = await disconnectWith((occurrence) =>
      occurrence === 1 ? telegramError(429, 'Too Many Requests: retry after 0', 0) : undefined,
    );
    expect(outcome.result).toMatchObject({ kind: 'disconnected' });
    expect(outcome.editTimes).toEqual([0, 1_000]);
  });

  it('edits once and moves on when a disconnect edit fails with an error other than 429, and still deletes the token', async () => {
    const outcome = await disconnectWith(() =>
      telegramError(400, 'Bad Request: message to edit not found'),
    );
    expect(outcome.result).toMatchObject({ kind: 'disconnected' });
    expect(outcome.editTimes).toEqual([0]);
    expect(outcome.deletions).toEqual([{ kind: 'delete', state: 'removed' }]);
  });
});

const recordingLogs = (logs: DaemonLogEntry[]) => daemonLogs(logs).layer;

const warningsOf = async <A, E>(effect: Effect.Effect<A, E>) => {
  const logs: DaemonLogEntry[] = [];
  await Effect.runPromise(effect.pipe(Effect.provide(recordingLogs(logs))));
  return logs
    .filter((entry) => entry.level === 'warn')
    .map(({ message, context }) => ({ message, context }));
};

describe('messaging tap result records', () => {
  it('logs a warning with only the channel and error identifiers when the edited tap result cannot be recorded, and leaves the delivery for the delivery loop to edit again', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.propose('proposal-1');
      const sender = recordingTelegram();
      await run(deliverOnce(harness, sender.transport));
      const approve = keyboardOf(sender.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      await harness.financial.execute(
        `CREATE TRIGGER fail_delivery_compaction BEFORE DELETE ON ${deliveriesTable} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      const telegram = polledOnceWith([
        tapUpdate({ updateId: 9_001, fromId: 4_200_001, messageId: 52, data: approve }),
      ]);
      const warnings = await warningsOf(pollOnce(harness, telegram.transport));
      expect(warnings).toEqual([
        {
          message:
            'messaging tap result edit was not recorded; the delivery loop edits the message again',
          context: { channelId: harness.channelId, error: 'StorageTransactionError' },
        },
      ]);
      expect(await harness.deliveryRows()).toMatchObject([{ state: 'sent', message_id: 52 }]);
    });
  });
});

describe('messaging taps in the poll loop', () => {
  it('answers an Approve tap from the enrolled user with the result first, then edits the message to show it with an empty inline keyboard, and leaves the delivery loop nothing to edit', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const sender = recordingTelegram();
      await run(deliverOnce(harness, sender.transport));
      const approve = keyboardOf(sender.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      const telegram = polledOnceWith([
        tapUpdate({ updateId: 9_001, fromId: 4_200_001, messageId: 52, data: approve }),
      ]);
      await run(pollOnce(harness, telegram.transport));
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      expect(
        telegram.requests
          .filter((request) => request.credentialHandle === `mcr_${'a'.repeat(32)}`)
          .map((request) => request.method),
      ).toEqual(['getUpdates', 'answerCallbackQuery', 'editMessageText']);
      expect(telegram.of('answerCallbackQuery')[0]?.body).toEqual({
        callback_query_id: 'query-9001',
        text: 'Approved.',
      });
      expect(telegram.of('editMessageText')[0]?.body).toEqual({
        chat_id: 4_200_001,
        message_id: 52,
        text: 'Stendar: this proposal no longer waits for your decision\nBuy 10 VTK-USD\nResult: Approved',
        reply_markup: { inline_keyboard: [] },
      });
      const decided = await harness.financial.write((context) =>
        readActionRow(context, harness.financial.access, action.record.id),
      );
      expect(decided?.record.state).toBe('scheduled');
    });
  });

  it('tells the enrolled user that an emergency stop holds the action, in the words of every other route', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.propose('proposal-1');
      const sender = recordingTelegram();
      await run(deliverOnce(harness, sender.transport));
      const approve = keyboardOf(sender.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      await holdWaitingWork(harness);

      expect(await answerToTap(harness, { messageId: 52, data: approve })).toBe(HELD_ACTION_TEXT);
    });
  });

  it('names the action in the daemon log when a late tap cannot end its expired plan', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const sender = recordingTelegram();
      await run(deliverOnce(harness, sender.transport));
      const approve = keyboardOf(sender.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
      await harness.financial.execute('PRAGMA foreign_keys = OFF');
      await harness.financial.execute(
        "UPDATE stendar_actions_plans SET valid_until = '2026-01-01T00:00:00.000Z'",
      );
      await harness.financial.execute(
        "INSERT INTO stendar_actions_claims (action_id, admission_epoch, execution_generation, instance_id, claimed_at, status) VALUES (?, 'damaged', 1, 'worker', '', 'active')",
        [action.record.id],
      );
      const telegram = polledOnceWith([
        tapUpdate({ updateId: 9_001, fromId: 4_200_001, messageId: 52, data: approve }),
      ]);
      const logs = daemonLogs();
      harness.financial.logTo(logs.layer);

      await run(pollOnce(harness, telegram.transport).pipe(Effect.provide(logs.layer)));

      expect(logs.entries).toMatchObject([
        {
          level: 'warn',
          message: 'a claim to start an action cannot be read, so the action does not start',
          context: { actionId: action.record.id },
        },
      ]);
    });
  });

  it('tells the enrolled user that a stored record cannot be read, and names the action in the daemon log', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const sender = recordingTelegram();
      await run(deliverOnce(harness, sender.transport));
      const approve = keyboardOf(sender.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
      await harness.financial.execute('PRAGMA foreign_keys = OFF');
      await harness.financial.execute(
        "UPDATE stendar_authority_proposal_assignments SET material_digest = 'damaged'",
      );
      const telegram = polledOnceWith([
        tapUpdate({
          updateId: 9_001,
          fromId: 4_200_001,
          messageId: 52,
          data: approve,
        }),
      ]);
      const logs = daemonLogs();
      harness.financial.logTo(logs.layer);

      await run(pollOnce(harness, telegram.transport).pipe(Effect.provide(logs.layer)));

      expect(telegram.of('answerCallbackQuery').map((request) => request.body)).toEqual([
        {
          callback_query_id: 'query-9001',
          text: 'Stendar cannot read what it stored about this proposal. Nothing was decided.',
        },
      ]);
      expect(logs.entries).toMatchObject([
        {
          level: 'warn',
          message: 'a proposal cannot be read, so an answer to it decides nothing',
          context: { actionId: action.record.id },
        },
      ]);
    });
  });

  it('answers a tap on a proposal with a damaged record, and decides the other proposal of the same batch', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const damaged = await harness.propose('proposal-1');
      const other = await harness.propose('proposal-2', {
        validUntil: planValidUntil,
        quantity: '11',
      });
      const sender = recordingTelegram();
      await run(deliverOnce(harness, sender.transport));
      await run(deliverOnce(harness, sender.transport));
      const callbacks = sender
        .of('sendMessage')
        .map((request) => keyboardOf(request)?.[0]?.[0]?.callback_data ?? '');
      await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
      await harness.financial.execute(
        "UPDATE stendar_actions_plans SET effect_facts_json = '{}' WHERE id = ?",
        [damaged.record.planId],
      );
      const rows = await harness.deliveryRows();
      const tapOn = ({ record }: ActionRow, updateId: number) => {
        const messageId = Number(
          rows.find((row) => row['action_id'] === record.id)?.['message_id'],
        );
        const data = callbacks[messageId - 52] ?? '';
        return tapUpdate({ updateId, fromId: 4_200_001, messageId, data });
      };
      const telegram = polledOnceWith([tapOn(damaged, 9_001), tapOn(other, 9_002)]);

      await run(pollOnce(harness, telegram.transport));

      expect(
        telegram
          .of('answerCallbackQuery')
          .map(({ body }) => body)
          .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
      ).toEqual([
        {
          callback_query_id: 'query-9001',
          text: 'Stendar cannot read what it stored about this proposal. Nothing was decided.',
        },
        { callback_query_id: 'query-9002', text: 'Approved.' },
      ]);
      expect(
        await harness.financial.query(
          'SELECT action_id, outcome FROM stendar_authority_proposal_decisions',
        ),
      ).toEqual([{ action_id: other.record.id, outcome: 'approved_once' }]);
    });
  });

  it('names each button that cannot be read once in the log, however often it is tapped and other buttons are read in between', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const sender = recordingTelegram();
      const actions: ActionRow[] = [];
      for (const quantity of ['10', '11', '12']) {
        actions.push(
          await harness.propose(`proposal-${quantity}`, { validUntil: planValidUntil, quantity }),
        );
      }
      for (let pass = 0; pass < 3; pass += 1) await run(deliverOnce(harness, sender.transport));
      const callbacks = sender
        .of('sendMessage')
        .map((request) => keyboardOf(request)?.[0]?.[1]?.callback_data ?? '');
      await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
      for (const action of actions.slice(1)) {
        await harness.financial.execute(
          "UPDATE stendar_authority_messaging_references SET assignment_version = 'damaged' WHERE action_id = ?",
          [action.record.id],
        );
      }
      const logs = daemonLogs();
      harness.financial.logTo(logs.layer);
      let updateId = 9_000;

      for (const index of [1, 0, 1, 2, 0, 2, 1]) {
        updateId += 1;
        const telegram = polledOnceWith([
          tapUpdate({
            updateId,
            fromId: 4_200_001,
            messageId: 52 + index,
            data: callbacks[index] ?? '',
          }),
        ]);
        await run(pollOnce(harness, telegram.transport).pipe(Effect.provide(logs.layer)));
        expect(telegram.of('answerCallbackQuery')).toHaveLength(1);
      }

      const damaged = await harness.financial.query(
        "SELECT reference_id FROM stendar_authority_messaging_references WHERE assignment_version = 'damaged' AND outcome = 'reject'",
      );
      expect(damaged).toHaveLength(2);
      expect(
        logs.entries.toSorted((left, right) =>
          String(left.context['referenceId']).localeCompare(String(right.context['referenceId'])),
        ),
      ).toMatchObject(
        damaged
          .map((row) => String(row['reference_id']))
          .toSorted()
          .map((referenceId) => ({
            level: 'warn',
            message:
              'the button of a Telegram message cannot be read, so a tap on it decides nothing',
            context: { channelId: harness.channelId, referenceId },
          })),
      );
      expect(logs.entries).toHaveLength(2);
    });
  });

  it('answers a tap whichever one stored value about its proposal is damaged, so no damage keeps the chat from being answered', async () => {
    const aboutProposals = [
      'stendar_actions_records',
      'stendar_actions_plans',
      'stendar_authority_proposal_assignments',
      'stendar_authority_proposal_decisions',
      'stendar_authority_emergency_standings',
      'stendar_identity_credentials',
      'stendar_identity_humans',
    ];
    const damage = "'gar\u0001bage'";
    const unanswered: string[] = [];
    const tapWith = (statement: string, isDecided: boolean) =>
      withDelivery(async (harness) => {
        await harness.setSettings(approvals);
        const action = await harness.propose('proposal-1');
        const sender = recordingTelegram();
        await run(deliverOnce(harness, sender.transport));
        const data = keyboardOf(sender.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
        if (isDecided) await decide(harness, action, 'approved_once');
        else await holdWaitingWork(harness);
        harness.financial.resource.alter((database) => {
          database.pragma('ignore_check_constraints = ON');
          database.pragma('foreign_keys = OFF');
          for (const name of database
            .prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'")
            .pluck()
            .all()) {
            database.exec(`DROP TRIGGER ${String(name)}`);
          }
          database.exec(statement);
        });
        const telegram = polledOnceWith([
          tapUpdate({ updateId: 9_001, fromId: 4_200_001, messageId: 52, data }),
        ]);
        await run(pollOnce(harness, telegram.transport));
        if (telegram.of('answerCallbackQuery').length === 0) unanswered.push(statement);
      });
    const statements = await withDelivery(async ({ financial }) => {
      const columns = await Promise.all(
        aboutProposals.map(async (table) =>
          (
            await financial.query(
              'SELECT name FROM pragma_table_info(?) WHERE pk = 0 AND type = ?',
              [table, 'TEXT'],
            )
          ).map(({ name }) => `UPDATE ${table} SET ${String(name)} = ${damage}`),
        ),
      );
      return [
        ...columns.flat(),
        `UPDATE stendar_authority_proposal_assignments SET fallback_human_id = ${damage}, fallback_delay_ms = 60000`,
      ];
    });

    expect(statements.length).toBeGreaterThan(50);
    for (const statement of statements) {
      for (const isDecided of [false, true]) await tapWith(statement, isDecided);
    }

    expect(unanswered).toEqual([]);
  }, 120_000);

  it('answers a tap from another Telegram user with the one fixed answer and edits nothing', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const sender = recordingTelegram();
      await run(deliverOnce(harness, sender.transport));
      const approve = keyboardOf(sender.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      const telegram = polledOnceWith([
        tapUpdate({ updateId: 9_001, fromId: 4_299_999, messageId: 52, data: approve }),
        tapUpdate({ updateId: 9_002, fromId: 4_299_999, messageId: 52, data: 'v2:anything' }),
      ]);
      await run(pollOnce(harness, telegram.transport));
      expect(telegram.of('answerCallbackQuery').map((request) => request.body)).toEqual([
        { callback_query_id: 'query-9001', text: 'This button cannot decide anything.' },
        { callback_query_id: 'query-9002', text: 'This button cannot decide anything.' },
      ]);
      expect(telegram.of('editMessageText')).toEqual([]);
      const unchanged = await harness.financial.write((context) =>
        readActionRow(context, harness.financial.access, action.record.id),
      );
      expect(unchanged?.record.state).toBe('awaiting_approval');
    });
  });

  it.each([
    [
      'meets uncertain trusted time',
      async (harness: DeliveryHarness) => {
        const { wallClockMilliseconds, monotonicMilliseconds } = harness.financial.readings;
        await harness.financial.execute(
          'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (singleton) DO UPDATE SET wall_clock_milliseconds = excluded.wall_clock_milliseconds, last_trusted_wall_clock_milliseconds = excluded.last_trusted_wall_clock_milliseconds',
          [
            wallClockMilliseconds,
            monotonicMilliseconds,
            financialEpoch,
            'trusted',
            wallClockMilliseconds,
          ],
        );
        harness.financial.readings.wallClockMilliseconds = wallClockMilliseconds - 600_000;
        harness.financial.readings.monotonicMilliseconds = monotonicMilliseconds + 1_000;
        return async () => {
          harness.financial.readings.wallClockMilliseconds = wallClockMilliseconds + 1_000;
        };
      },
    ],
    [
      'hits a storage fault',
      async (harness: DeliveryHarness) => {
        for (const event of ['INSERT', 'UPDATE']) {
          await harness.financial.execute(
            `CREATE TRIGGER fail_poll_position_${event} BEFORE ${event} ON stendar_authority_messaging_poll_positions BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
          );
        }
        return async () => {
          for (const event of ['INSERT', 'UPDATE']) {
            await harness.financial.execute(`DROP TRIGGER fail_poll_position_${event}`);
          }
        };
      },
    ],
    [
      'meets a mistake in the program while it reads a proposal',
      async (harness: DeliveryHarness) => {
        const { access } = harness.financial;
        const queryRows = access.queryRows;
        const spy = vi.spyOn(access, 'queryRows').mockImplementation((context, sql, parameters) => {
          if (sql.includes('FROM stendar_authority_proposal_assignments')) {
            throw new TypeError('cannot read properties of undefined');
          }
          return queryRows(context, sql, parameters);
        });
        return async () => {
          spy.mockRestore();
        };
      },
    ],
  ] as const)(
    'answers no tap in a batch that %s, so Telegram delivers the same taps again at the same offset and the batch that commits answers them and decides once',
    async (_label, disturb) => {
      await withDelivery(async (harness) => {
        await harness.setSettings(approvals);
        const action = await harness.propose('proposal-1');
        const sender = recordingTelegram();
        await run(deliverOnce(harness, sender.transport));
        const approve = keyboardOf(sender.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
        const telegram = recordingTelegram((method) =>
          method === 'getUpdates'
            ? telegramOk([
                tapUpdate({ updateId: 9_001, fromId: 4_200_001, messageId: 52, data: approve }),
                tapUpdate({ updateId: 9_002, fromId: 4_299_999, messageId: 52, data: approve }),
              ])
            : undefined,
        );
        const decisions = async () =>
          (
            await harness.financial.query(
              'SELECT outcome FROM stendar_authority_proposal_decisions WHERE action_id = ?',
              [action.record.id],
            )
          ).map((row) => row.outcome);
        const stateOf = async () =>
          (
            await harness.financial.write((context) =>
              readActionRow(context, harness.financial.access, action.record.id),
            )
          )?.record.state;
        const position = async () =>
          (await run(harness.channels.pollTargets())).find(
            (target) => target.channelId === harness.channelId,
          )?.afterUpdateId;
        const ownRequests = (method: string) =>
          telegram
            .of(method)
            .filter((request) => request.credentialHandle === `mcr_${'a'.repeat(32)}`)
            .map((request) => request.body);
        const restore = await disturb(harness);
        await run(pollOnce(harness, telegram.transport));
        const disturbed = {
          answers: ownRequests('answerCallbackQuery').length,
          decisions: await decisions(),
          state: await stateOf(),
          position: await position(),
        };
        await restore();
        await run(pollOnce(harness, telegram.transport));
        expect(disturbed).toEqual({
          answers: 0,
          decisions: [],
          state: 'awaiting_approval',
          position: null,
        });
        expect(ownRequests('getUpdates')).toEqual([
          matching.not.objectContaining({ offset: matching.anything() }),
          matching.not.objectContaining({ offset: matching.anything() }),
        ]);
        expect(ownRequests('answerCallbackQuery')).toEqual([
          { callback_query_id: 'query-9001', text: 'Approved.' },
          { callback_query_id: 'query-9002', text: 'This button cannot decide anything.' },
        ]);
        expect(await decisions()).toEqual(['approved_once']);
        expect(await stateOf()).toBe('scheduled');
        expect(await position()).toBe(9_002);
      });
    },
  );

  it('answers a tap from the enrolled user with the one fixed answer when its channel closed before the batch committed', async () => {
    await withDelivery(async (harness) => {
      const telegram = polledOnceWith([
        tapUpdate({ updateId: 9_001, fromId: 4_200_001, messageId: 52, data: 'v1:anything' }),
      ]);
      await run(
        pollMessagingChannelsOnce({
          programs: {
            pollTargets: () =>
              Effect.succeed([
                {
                  channelId: harness.channelId,
                  credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'a'.repeat(32)}`),
                  afterUpdateId: null,
                  enrolledUserId: TelegramUserIdSchema.parse(chatId),
                },
              ]),
            commitPollBatch: () => Effect.succeed({ kind: 'channel_closed' as const }),
            recordConflict: () =>
              Effect.die(new Error('a closed channel never records a conflict')),
          },
          deliveries: harness.programs,
          transport: telegram.transport,
        }),
      );
      expect(telegram.of('answerCallbackQuery').map((request) => request.body)).toEqual([
        { callback_query_id: 'query-9001', text: 'This button cannot decide anything.' },
      ]);
    });
  });
});

const referencesTable = 'stendar_authority_messaging_references';
const retiredAnswer =
  'This button no longer works. Use the newest message or stendar proposals list.';

const referenceStates = (harness: DeliveryHarness) =>
  harness.financial.query(
    `SELECT message_id, outcome, state FROM ${referencesTable} WHERE channel_id = ? ORDER BY message_id, outcome`,
    [harness.channelId],
  );

const answerToTap = async (
  harness: DeliveryHarness,
  input: { readonly messageId: number; readonly data: string },
): Promise<unknown> => {
  const telegram = polledOnceWith([
    tapUpdate({ updateId: 9_101, fromId: 4_200_001, messageId: input.messageId, data: input.data }),
  ]);
  await run(pollOnce(harness, telegram.transport));
  return z.object({ text: z.string() }).parse(telegram.of('answerCallbackQuery')[0]?.body).text;
};

const commitEmptyPoll = async (harness: DeliveryHarness): Promise<void> => {
  const committed = await run(
    harness.channels.commitPollBatch({
      channelId: harness.channelId,
      lastUpdateId: null,
      startCodes: [],
      taps: [],
    }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commit ${committed.kind}`);
};

const advanceClock = (harness: DeliveryHarness, milliseconds: number): void => {
  harness.financial.readings.wallClockMilliseconds += milliseconds;
  harness.financial.readings.monotonicMilliseconds += milliseconds;
};

const advanceWhilePolling = async (harness: DeliveryHarness, milliseconds: number) => {
  for (let elapsed = 0; elapsed < milliseconds; ) {
    const step = Math.min(60_000, milliseconds - elapsed);
    advanceClock(harness, step);
    elapsed += step;
    await recordObservedCheckpoint(harness);
    await commitEmptyPoll(harness);
  }
};

const actionStateOf = async (harness: DeliveryHarness, action: ActionRow) =>
  (
    await harness.financial.write((context) =>
      readActionRow(context, harness.financial.access, action.record.id),
    )
  )?.record.state;

describe('messaging decision reference retirement', () => {
  it('retires every pending reference while trusted time is uncertain after a wake from sleep, replaces the message once time is trusted again, and the old Approve no longer decides', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      const oldApprove = keyboardOf(telegram.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      const { wallClockMilliseconds: wall, monotonicMilliseconds: monotonic } =
        harness.financial.readings;
      await recordTrustedCheckpoint(harness.financial);
      harness.financial.readings.wallClockMilliseconds = wall - 600_000;
      harness.financial.readings.monotonicMilliseconds = monotonic + 1_000;
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      const duringUncertainty = await referenceStates(harness);
      const methodsDuringUncertainty = telegram.requests.map((request) => request.method);
      harness.financial.readings.wallClockMilliseconds = wall + 2_000;
      harness.financial.readings.monotonicMilliseconds = monotonic + 2_000;
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      const answer = await answerToTap(harness, { messageId: 52, data: oldApprove });

      expect(duringUncertainty).toEqual([
        { message_id: 52, outcome: 'approve', state: 'retired' },
        { message_id: 52, outcome: 'reject', state: 'retired' },
      ]);
      expect(methodsDuringUncertainty).toEqual(['sendMessage']);
      expect(telegram.requests.map((request) => request.method)).toEqual([
        'sendMessage',
        'sendMessage',
        'editMessageText',
      ]);
      expect(keyboardOf(telegram.of('sendMessage')[1])?.[0]).toHaveLength(2);
      expect(telegram.of('editMessageText')[0]?.body).toEqual({
        chat_id: 4_200_001,
        message_id: 52,
        text: 'Stendar: a newer message replaces this one\nBuy 10 VTK-USD',
        reply_markup: { inline_keyboard: [] },
      });
      expect(answer).toBe(retiredAnswer);
      expect(await actionStateOf(harness, action)).toBe('awaiting_approval');
    });
  });

  it('retires every pending reference once the last successful poll is more than 120 seconds old, replaces the message with one without buttons, and sends buttons again only after the next successful poll', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      advanceClock(harness, 120_001);
      await recordObservedCheckpoint(harness);
      for (let pass = 0; pass < 3; pass += 1) {
        await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      }
      const duringGap = await referenceStates(harness);
      const sendsDuringGap = telegram.of('sendMessage').length;
      await commitEmptyPoll(harness);
      for (let pass = 0; pass < 3; pass += 1) {
        await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      }

      expect(duringGap).toEqual([
        { message_id: 52, outcome: 'approve', state: 'retired' },
        { message_id: 52, outcome: 'reject', state: 'retired' },
      ]);
      expect(sendsDuringGap).toBe(2);
      expect(
        telegram.requests.map((request) => ({
          method: request.method,
          messageId: z.object({ message_id: z.number() }).safeParse(request.body).data?.message_id,
          buttons: keyboardOf(request)?.[0]?.length ?? 0,
        })),
      ).toEqual([
        { method: 'sendMessage', messageId: undefined, buttons: 2 },
        { method: 'sendMessage', messageId: undefined, buttons: 0 },
        { method: 'editMessageText', messageId: 52, buttons: 0 },
        { method: 'sendMessage', messageId: undefined, buttons: 2 },
        { method: 'editMessageText', messageId: 53, buttons: 0 },
      ]);
    });
  });

  it('keeps the references of a message live while the last successful poll is exactly 120 seconds old', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      advanceClock(harness, 120_000);
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));

      expect(await referenceStates(harness)).toEqual([
        { message_id: 52, outcome: 'approve', state: 'pending' },
        { message_id: 52, outcome: 'reject', state: 'pending' },
      ]);
      expect(telegram.requests.map((request) => request.method)).toEqual(['sendMessage']);
    });
  });

  it('retires on its first pass every reference that an earlier runtime instance issued, even while the fresh message cannot be sent yet, then replaces the message', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.propose('proposal-1');
      const telegram = recordingTelegram((method, occurrence) =>
        method === 'sendMessage' && occurrence === 2
          ? telegramError(500, 'Internal Server Error')
          : undefined,
      );
      await run(deliverOnce(harness, telegram.transport));
      const restarted = makeMessagingDeliveryPrograms({
        resource: harness.financial.resource,
        access: harness.financial.access,
        clock: harness.financial.clock,
        runtimeInstanceId: 'runtime-after-restart',
        showsEveryTermsLine: proposalNoticeShowsEveryTermsLine,
      });
      const passAfterRestart = () =>
        deliverMessagingOnce({
          deliveries: restarted,
          transport: telegram.transport,
          pacing: makeMessagingChatPacing(),
        });
      await run(passAfterRestart());
      const afterFailedSend = (await referenceStates(harness)).filter(
        (reference) => reference.message_id === 52,
      );
      await run(passAfterRestart());
      await run(passAfterRestart());

      expect(afterFailedSend).toEqual([
        { message_id: 52, outcome: 'approve', state: 'retired' },
        { message_id: 52, outcome: 'reject', state: 'retired' },
      ]);
      expect(telegram.requests.map((request) => request.method)).toEqual([
        'sendMessage',
        'sendMessage',
        'sendMessage',
        'editMessageText',
      ]);
      expect(keyboardOf(telegram.of('sendMessage')[2])?.[0]).toHaveLength(2);
      expect(telegram.of('editMessageText')[0]?.body).toMatchObject({
        message_id: 52,
        reply_markup: { inline_keyboard: [] },
      });
    });
  });

  it('retires the references of a message once its action version changes, before a fresh message is sent, so a tap on the old button answers that it no longer works', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const telegram = recordingTelegram((method, occurrence) =>
        method === 'sendMessage' && occurrence === 2
          ? telegramError(500, 'Internal Server Error')
          : undefined,
      );
      await run(deliverOnce(harness, telegram.transport));
      const oldApprove = keyboardOf(telegram.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      await harness.financial.execute(
        'UPDATE stendar_actions_records SET version = version + 1 WHERE id = ?',
        [action.record.id],
      );
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      const states = (await referenceStates(harness)).filter(
        (reference) => reference.message_id === 52,
      );
      const answer = await answerToTap(harness, { messageId: 52, data: oldApprove });

      expect(states).toEqual([
        { message_id: 52, outcome: 'approve', state: 'retired' },
        { message_id: 52, outcome: 'reject', state: 'retired' },
      ]);
      expect(answer).toBe(retiredAnswer);
      expect(await actionStateOf(harness, action)).toBe('awaiting_approval');
    });
  });

  it('retires the references of a message once its action points at another plan, before a fresh message is sent', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const telegram = recordingTelegram((method, occurrence) =>
        method === 'sendMessage' && occurrence >= 2
          ? telegramError(500, 'Internal Server Error')
          : undefined,
      );
      await run(deliverOnce(harness, telegram.transport));
      const other = await harness.storePlan({ validUntil: planValidUntil, quantity: '11' });
      await harness.financial.execute(
        'UPDATE stendar_actions_records SET plan_id = ?, plan_digest = ? WHERE id = ?',
        [other.id, other.digest, action.record.id],
      );
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));

      expect(
        (await referenceStates(harness)).filter((reference) => reference.message_id === 52),
      ).toEqual([
        { message_id: 52, outcome: 'approve', state: 'retired' },
        { message_id: 52, outcome: 'reject', state: 'retired' },
      ]);
    });
  });

  it('retires the references of a message once its proposal assignment ends while the action still awaits approval', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await harness.financial.write((context) => {
        invalidateProposalAssignments(context, {
          access: harness.financial.access,
          actionId: action.record.id,
          recordedAt: iso(financialStart + 1_000),
        });
      });
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));

      expect(await referenceStates(harness)).toEqual([
        { message_id: 52, outcome: 'approve', state: 'retired' },
        { message_id: 52, outcome: 'reject', state: 'retired' },
      ]);
      expect(await actionStateOf(harness, action)).toBe('awaiting_approval');
    });
  });

  it('compacts the consumed and retired reference records of a decided message once their expiry passes, while the planner has nothing else to change', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.propose('proposal-1');
      const sender = recordingTelegram();
      await run(deliverOnce(harness, sender.transport));
      const approve = keyboardOf(sender.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      const answer = await answerToTap(harness, { messageId: 52, data: approve });
      await run(deliverOnce(harness, sender.transport, makeMessagingChatPacing()));
      const beforeExpiry = await referenceStates(harness);
      await advanceWhilePolling(harness, Date.parse(planValidUntil) - financialStart);
      await run(deliverOnce(harness, sender.transport, makeMessagingChatPacing()));

      expect(answer).toBe('Approved.');
      expect(beforeExpiry).toEqual([
        { message_id: 52, outcome: 'approve', state: 'consumed' },
        { message_id: 52, outcome: 'reject', state: 'retired' },
      ]);
      expect(await referenceStates(harness)).toEqual([]);
    });
  });

  it('keeps reference records while trusted time is uncertain, even when the untrusted wall clock reads past their expiry', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));
      await recordTrustedCheckpoint(harness.financial);
      harness.financial.readings.wallClockMilliseconds = Date.parse(planValidUntil) + 1_000;
      harness.financial.readings.monotonicMilliseconds += 1_000;
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));

      expect(await referenceStates(harness)).toEqual([
        { message_id: 52, outcome: 'approve', state: 'retired' },
        { message_id: 52, outcome: 'reject', state: 'retired' },
      ]);
    });
  });

  it('retires the references of a send whose response is lost and sends a new message whose buttons decide', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      const telegram = recordingTelegram((method, occurrence) =>
        method === 'sendMessage' && occurrence === 1
          ? Effect.fail(
              new ProviderTransportUncertain({ reason: 'timeout', host: 'api.telegram.org' }),
            )
          : undefined,
      );
      await run(deliverOnce(harness, telegram.transport));
      const lostApprove = keyboardOf(telegram.of('sendMessage')[0])?.[0]?.[0]?.callback_data ?? '';
      await run(deliverOnce(harness, telegram.transport, makeMessagingChatPacing()));
      const lostStates = (await referenceStates(harness)).filter(
        (reference) => reference.message_id === null,
      );
      const freshApprove = keyboardOf(telegram.of('sendMessage')[1])?.[0]?.[0]?.callback_data ?? '';
      const lostAnswer = await answerToTap(harness, { messageId: 53, data: lostApprove });
      const freshAnswer = await answerToTap(harness, { messageId: 53, data: freshApprove });

      expect(lostStates).toEqual([
        { message_id: null, outcome: 'approve', state: 'retired' },
        { message_id: null, outcome: 'reject', state: 'retired' },
      ]);
      expect(telegram.of('sendMessage')).toHaveLength(2);
      expect(lostAnswer).toBe('This button cannot decide anything.');
      expect(freshAnswer).toBe('Approved.');
      expect(await actionStateOf(harness, action)).toBe('scheduled');
    });
  });

  it('issues no reference at the point of action once the last successful poll is more than 120 seconds old', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      advanceClock(harness, 120_001);
      const issued = await run(
        harness.programs.issueReferences({
          channelId: harness.channelId,
          subject: { actionId: action.record.id, assignmentVersion: 1 },
          outcomes: ['approve', 'reject'],
        }),
      );

      expect(issued).toEqual({ kind: 'stale' });
      expect(await referenceStates(harness)).toEqual([]);
    });
  });

  it('sends a message without buttons for a channel that has never polled successfully', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      await harness.financial.execute(
        'DELETE FROM stendar_authority_messaging_poll_positions WHERE channel_id = ?',
        [harness.channelId],
      );
      await harness.propose('proposal-1');
      const telegram = recordingTelegram();
      await run(deliverOnce(harness, telegram.transport));

      expect(telegram.requests.map((request) => request.method)).toEqual(['sendMessage']);
      expect(keyboardOf(telegram.of('sendMessage')[0])).toBeNull();
      expect(await referenceStates(harness)).toEqual([]);
    });
  });
});

const recordObservedCheckpoint = (harness: DeliveryHarness): Promise<void> =>
  run(
    harness.financial.resource.write((context) => {
      const { access, readings } = harness.financial;
      return Effect.asVoid(
        refreshTrustedTimeOnContext(context, {
          access,
          clock: {
            wallClockNow: () => Effect.sync(() => readings.wallClockMilliseconds),
            monotonicNow: () => Effect.sync(() => readings.monotonicMilliseconds),
            monotonicEpoch: () => Effect.succeed(monotonicEpoch(financialEpoch)),
          },
        }),
      );
    }),
  );

const issueFor = (harness: DeliveryHarness, action: ActionRow) =>
  run(
    harness.programs.issueReferences({
      channelId: harness.channelId,
      subject: { actionId: action.record.id, assignmentVersion: 1 },
      outcomes: ['approve', 'reject'],
    }),
  );

const referenceStatesOf = (harness: DeliveryHarness, action: ActionRow) =>
  harness.financial.query(
    `SELECT outcome, state FROM ${referencesTable} WHERE action_id = ? ORDER BY outcome`,
    [action.record.id],
  );

describe('messaging decision references and the trusted-time discontinuity count', () => {
  it('issues no reference and reports clock_uncertain while no trusted clock checkpoint is stored', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      await harness.financial.execute('DELETE FROM stendar_lifecycle_trusted_time_checkpoints');

      const issued = await issueFor(harness, action);

      expect(issued).toEqual({ kind: 'clock_uncertain' });
      expect(await referenceStates(harness)).toEqual([]);
    });
  });

  it('retires every pending reference on a retirement pass while no trusted clock checkpoint is stored', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      expect(await issueFor(harness, action)).toMatchObject({ kind: 'issued' });
      await harness.financial.execute('DELETE FROM stendar_lifecycle_trusted_time_checkpoints');

      await run(harness.programs.retireAfterDiscontinuity());

      expect(await referenceStatesOf(harness, action)).toEqual([
        { outcome: 'approve', state: 'retired' },
        { outcome: 'reject', state: 'retired' },
      ]);
    });
  });

  it('retires on a retirement pass the references issued before a recorded host resume and keeps pending the ones issued after it', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const before = await harness.propose('proposal-before');
      expect(await issueFor(harness, before)).toMatchObject({ kind: 'issued' });
      advanceClock(harness, 61_000);
      await recordObservedCheckpoint(harness);
      const after = await harness.propose('proposal-after');
      expect(await issueFor(harness, after)).toMatchObject({ kind: 'issued' });

      await run(harness.programs.retireAfterDiscontinuity());

      expect(await referenceStatesOf(harness, before)).toEqual([
        { outcome: 'approve', state: 'retired' },
        { outcome: 'reject', state: 'retired' },
      ]);
      expect(await referenceStatesOf(harness, after)).toEqual([
        { outcome: 'approve', state: 'pending' },
        { outcome: 'reject', state: 'pending' },
      ]);
    });
  });

  it('issues no reference after a host resume that no checkpoint has recorded yet, so the next retirement pass cannot retire a button it just sent', async () => {
    await withDelivery(async (harness) => {
      await harness.setSettings(approvals);
      const action = await harness.propose('proposal-1');
      advanceClock(harness, 61_000);

      expect(await issueFor(harness, action)).toEqual({ kind: 'clock_uncertain' });
      await recordObservedCheckpoint(harness);
      expect(await issueFor(harness, action)).toMatchObject({ kind: 'issued' });
      await run(harness.programs.retireAfterDiscontinuity());

      expect(await referenceStatesOf(harness, action)).toEqual([
        { outcome: 'approve', state: 'pending' },
        { outcome: 'reject', state: 'pending' },
      ]);
    });
  });
});

const fifteenMinutes = 900_000;

const idleSweepPrograms = (
  retryRemovals: Parameters<typeof runMessagingDelivery>[0]['programs']['retryRemovals'],
): Parameters<typeof runMessagingDelivery>[0]['programs'] => ({
  pollTargets: () => Effect.succeed([]),
  commitPollBatch: () => Effect.die(new Error('no channel is polled in this test')),
  recordConflict: () => Effect.die(new Error('no channel is polled in this test')),
  retryRemovals,
});

const idleDeliveries = (harness: DeliveryHarness): DeliveryHarness['programs'] => ({
  ...harness.programs,
  deliveryWork: () => Effect.succeed([]),
});

const quantityOf = ({ quantity }: Readonly<Record<string, unknown>>): string =>
  z.string().parse(quantity);

const materialWithQuantity: DecisionMaterialBuilder = (source) => ({
  ...material(source),
  lines: [{ label: 'Quantity', value: quantityOf(source.envelope), disclosureClass: 'terms' }],
});

describe('a damaged record of one proposal beside another that waits', () => {
  it.each([
    {
      what: 'the terms',
      wasSent: false,
      damage: `UPDATE ${assignmentsTable} SET material_json = '{}' WHERE action_id = ?`,
      message: 'what a proposal shows cannot be read, so no phone or message offers to decide it',
      sent: 0,
    },
    {
      what: 'the action',
      wasSent: false,
      damage: "UPDATE stendar_actions_records SET created_at = 'damaged' WHERE id = ?",
      message: 'an action cannot be read, so nothing offers to decide it and it does not start',
      sent: 1,
    },
    {
      what: 'the delivery',
      wasSent: true,
      damage: `UPDATE ${deliveriesTable} SET message_id = 'damaged' WHERE action_id = ?`,
      message:
        'the delivery of a Telegram message cannot be read, so the message is not sent again',
      sent: 1,
    },
    {
      what: 'one button',
      wasSent: true,
      damage: `UPDATE ${referencesTable} SET assignment_version = 'damaged' WHERE action_id = ? AND outcome = 'reject'`,
      message: 'the button of a Telegram message cannot be read, so a tap on it decides nothing',
      sent: 2,
    },
  ])(
    'sends the other message once with its buttons while $what cannot be read, and names the damaged record once in the daemon log',
    async ({ wasSent, damage, message, sent }) => {
      await withDelivery(
        async (harness) => {
          await harness.setSettings(approvals);
          const telegram = recordingTelegram();
          const logs = daemonLogs();
          harness.financial.logTo(logs.layer);
          const pass = () =>
            run(deliverOnce(harness, telegram.transport).pipe(Effect.provide(logs.layer)));
          const quantity = (value: string) => ({ validUntil: planValidUntil, quantity: value });
          const noticesOf = (value: string) =>
            telegram
              .of('sendMessage')
              .filter(({ body }) => JSON.stringify(body).includes(`Quantity: ${value}`));
          const damaged = await harness.propose('proposal-1', quantity('10'));
          if (wasSent) await pass();
          await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
          await harness.financial.execute('PRAGMA foreign_keys = OFF');
          await harness.financial.execute(damage, [damaged.record.id]);
          await harness.propose('proposal-2', quantity('11'));

          for (let turn = 0; turn < 10; turn += 1) await pass();

          expect(noticesOf('11').map((notice) => keyboardOf(notice)?.[0]?.length)).toEqual([2]);
          expect(noticesOf('10')).toHaveLength(sent);
          expect(logs.entries).toMatchObject([
            { level: 'warn', message, context: { actionId: damaged.record.id } },
          ]);
        },
        { material: materialWithQuantity },
      );
    },
  );
});

describe('messaging loops that go on after a failing pass', () => {
  const failures = [
    ['a defect', () => Effect.die(new TypeError('a mistake')), 'TypeError'],
    [
      'a storage failure',
      () =>
        Effect.fail(
          new StorageTransactionError({ kind: 'operation-failed', cause: new Error('disk') }),
        ),
      'StorageTransactionError',
    ],
  ] as const;
  const failingBut = <A, E>(
    workingPass: number,
    failure: () => Effect.Effect<never, E>,
    work: () => Effect.Effect<A, E>,
  ) => {
    const passes = { count: 0 };
    return {
      passes,
      pass: () =>
        Effect.suspend(() => {
          passes.count += 1;
          return passes.count === workingPass ? work() : failure();
        }),
    };
  };
  const runLoops = (
    input: Omit<Parameters<typeof runMessagingDelivery>[0], 'secretEffectSweepMilliseconds'>,
    until: () => boolean,
  ) => {
    const logs = daemonLogs();
    return withTestClock(
      Effect.gen(function* () {
        const loop = yield* Effect.forkChild(runMessagingDelivery(input));
        yield* Effect.andThen(TestClock.adjust(1_000), settle).pipe(
          Effect.repeat({ until, times: 60 }),
        );
        yield* Fiber.interrupt(loop);
        return logs.entries;
      }).pipe(Effect.provide(logs.layer)),
    );
  };
  const twice = (message: string, error: string) => {
    const line = { level: 'warn', message, context: { error } };
    return [line, line];
  };

  it.each(failures)(
    'sends a waiting message on the first pass that works after %s in every pass before it, and says so once until a pass works again',
    async (_name, failure, error) => {
      await withDelivery(async (harness) => {
        await harness.propose('proposal-1');
        const telegram = recordingTelegram();
        const { passes, pass } = failingBut(5, failure, harness.programs.deliveryWork);

        const entries = await runLoops(
          {
            programs: idleSweepPrograms(() => Effect.void),
            deliveries: { ...harness.programs, deliveryWork: pass },
            transport: telegram.transport,
          },
          () => passes.count >= 9,
        );

        expect(telegram.of('sendMessage')).toHaveLength(1);
        expect(passes.count).toBe(9);
        expect(entries).toMatchObject(
          twice('the pass that sends Telegram messages failed; the next pass retries', error),
        );
      });
    },
  );

  it.each(failures)(
    'reads Telegram on the first pass that works after %s in every pass before it, and says so once until a pass works again',
    async (_name, failure, error) => {
      await withDelivery(async (harness) => {
        const telegram = polledOnceWith([]);
        const { passes, pass } = failingBut(5, failure, harness.channels.pollTargets);

        const entries = await runLoops(
          {
            programs: { ...harness.channels, pollTargets: pass },
            deliveries: idleDeliveries(harness),
            transport: telegram.transport,
          },
          () => passes.count >= 9,
        );

        expect(telegram.of('getUpdates').length).toBeGreaterThan(0);
        expect(passes.count).toBe(9);
        expect(entries).toMatchObject(
          twice('the pass that reads Telegram failed; the next pass retries', error),
        );
      });
    },
  );

  it('says once that a sent message could not be recorded over a run of passes, and once more after one was recorded', async () => {
    await withDelivery(async (harness) => {
      const telegram = recordingTelegram();
      const logs = daemonLogs();
      harness.financial.logTo(logs.layer);
      const pacing = makeMessagingChatPacing();
      const passes = (count: number) =>
        Effect.gen(function* () {
          for (let pass = 0; pass < count; pass += 1) {
            yield* deliverOnce(harness, telegram.transport, pacing);
            yield* TestClock.adjust(1_000);
          }
        });
      const refuseRecords = () =>
        harness.financial.execute(
          `CREATE TRIGGER fail_delivery_insert BEFORE INSERT ON ${deliveriesTable} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );
      await harness.propose('proposal-1');
      await refuseRecords();

      await withTestClock(
        Effect.gen(function* () {
          yield* passes(3);
          yield* Effect.promise(() =>
            harness.financial.execute('DROP TRIGGER fail_delivery_insert'),
          );
          yield* passes(1);
          yield* Effect.promise(() => harness.propose('proposal-2'));
          yield* Effect.promise(refuseRecords);
          yield* passes(3);
        }).pipe(Effect.provide(logs.layer)),
      );

      expect(await harness.deliveryRows()).toHaveLength(1);
      expect(logs.entries).toMatchObject(
        twice(
          'a Telegram message could not be sent and recorded; the next pass retries',
          'StorageTransactionError',
        ),
      );
    });
  });
});

describe('messaging delivery secret-effect sweep', () => {
  it('sweeps removable secret effects once per fifteen minutes, never at start', async () => {
    await withDelivery(async (harness) => {
      const telegram = recordingTelegram();
      const sweeps: number[] = [];
      const programs = idleSweepPrograms(() =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.sync(() => {
            sweeps.push(now);
          }),
        ),
      );
      await withTestClock(
        Effect.gen(function* () {
          const loop = yield* Effect.forkChild(
            runMessagingDelivery({
              programs,
              deliveries: idleDeliveries(harness),
              transport: telegram.transport,
            }),
          );
          yield* settle;
          expect(sweeps).toEqual([]);
          yield* TestClock.adjust(fifteenMinutes - 1);
          yield* settle;
          expect(sweeps).toEqual([]);
          yield* TestClock.adjust(1);
          yield* settle;
          expect(sweeps).toEqual([fifteenMinutes]);
          yield* TestClock.adjust(fifteenMinutes);
          yield* settle;
          expect(sweeps).toEqual([fifteenMinutes, 2 * fifteenMinutes]);
          yield* Fiber.interrupt(loop);
        }),
      );
    });
  });

  it('logs a failed sweep at error level for a custody outage and at warning level for a storage fault, with only the sweep and error identifiers, and keeps polling and sweeping', async () => {
    await withDelivery(async (harness) => {
      const telegram = recordingTelegram();
      const logs: DaemonLogEntry[] = [];
      const failures = [
        new ResourceUnavailable({
          resource: 'protected-secret-custody',
          cause: new Error('injected custody outage'),
        }),
        new StorageTransactionError({ kind: 'operation-failed', cause: new Error('injected') }),
      ];
      let sweeps = 0;
      let polls = 0;
      const programs = {
        ...idleSweepPrograms(() =>
          Effect.suspend(() => {
            sweeps += 1;
            const failure = failures.shift();
            return failure === undefined ? Effect.void : Effect.fail(failure);
          }),
        ),
        pollTargets: () =>
          Effect.sync(() => {
            polls += 1;
            return [];
          }),
      };
      await withTestClock(
        Effect.gen(function* () {
          const loop = yield* Effect.forkChild(
            runMessagingDelivery({
              programs,
              deliveries: harness.programs,
              transport: telegram.transport,
              secretEffectSweepMilliseconds: 60_000,
            }),
          );
          yield* TestClock.adjust(2 * 60_000);
          yield* settle;
          const pollsAfterFailures = polls;
          yield* TestClock.adjust(60_000);
          yield* settle;
          expect(sweeps).toBe(3);
          expect(polls).toBeGreaterThan(pollsAfterFailures);
          yield* Fiber.interrupt(loop);
        }).pipe(Effect.provide(recordingLogs(logs))),
      );
      expect(logs).toEqual([
        {
          level: 'error',
          message: 'messaging delivery secret effect sweep failed',
          context: { sweep: 'secret_effects', error: 'ResourceUnavailable' },
        },
        {
          level: 'warn',
          message: 'messaging delivery secret effect sweep failed',
          context: { sweep: 'secret_effects', error: 'StorageTransactionError' },
        },
      ]);
      expect(JSON.stringify(logs)).not.toContain('injected');
    });
  });

  it('survives a defect in a sweep, names it once and sweeps again', async () => {
    await withDelivery(async (harness) => {
      const telegram = recordingTelegram();
      const logs: DaemonLogEntry[] = [];
      let sweeps = 0;
      const programs = idleSweepPrograms(() =>
        Effect.suspend(() => {
          sweeps += 1;
          return sweeps < 3 ? Effect.die(new Error('injected sweep defect')) : Effect.void;
        }),
      );
      await withTestClock(
        Effect.gen(function* () {
          const loop = yield* Effect.forkChild(
            runMessagingDelivery({
              programs,
              deliveries: idleDeliveries(harness),
              transport: telegram.transport,
            }),
          );
          for (const _sweep of [1, 2, 3]) {
            yield* TestClock.adjust(fifteenMinutes);
            yield* settle;
          }
          yield* Fiber.interrupt(loop);
        }).pipe(Effect.provide(recordingLogs(logs))),
      );
      expect(sweeps).toBe(3);
      expect(logs.map(({ message }) => message)).toEqual([
        'messaging delivery secret effect sweep failed',
      ]);
    });
  });
});
