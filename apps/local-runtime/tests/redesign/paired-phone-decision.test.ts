import { ownerGrant } from '../../../../control/tests/support/owner-decision.js';
import { Buffer } from 'node:buffer';
import { createDecipheriv, createECDH, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { Context, Effect, Scope } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readActionRow, type ActionRow } from '@stendar/control/actions/assembly';
import type { PlanDraft } from '@stendar/control/actions';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import {
  applyAcceptedEmergencyAuthority,
  resumeScope,
} from '@stendar/control/authority/emergency/assembly';
import {
  MessagingDecisionSettingsSchema,
  PairedPhoneDeviceTokenHashSchema,
  PairedPhoneKeySchema,
  PairedPhoneNameSchema,
  RelayUrlSchema,
  type MessagingChannelId,
  type MessagingDecisionSettings,
} from '@stendar/control/authority/messaging';
import {
  MESSAGING_PERSISTENCE_DEFINITIONS,
  PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS,
  RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
  changeMessagingDecisionSettings,
  consumePairedPhoneChallenge,
  readPairedPhoneChannel,
  recordPairedPhonePasskeyUse,
} from '@stendar/control/authority/messaging/assembly';
import type { DecisionMaterialBuilder } from '@stendar/control/authority/proposals';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  readProposalDecision,
} from '@stendar/control/authority/proposals/assembly';
import { canonicalJsonStringify, EffectFactsSchema } from '@stendar/control/contracts';
import {
  PROPOSAL_WAITING_PUSH_TEXT,
  PhonePushSubscriptionSchema,
  PhoneStopIdSchema,
  type PhonePushSubscription,
  type PhoneStopId,
} from '@stendar/control/contracts/paired-phone';
import {
  ResourceUnavailable,
  StorageTransactionError,
  type ProviderHttpRequest,
  type ProviderHttpTransport,
} from '@stendar/control/resources';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  makeEmergencyStop,
  type EmergencyStop,
} from '@stendar/control/coordination/emergency-stop';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import {
  makePairedPhonePrograms,
  type PairedPhonePrograms,
} from '@stendar/control/coordination/paired-phone';
import {
  makePairedPhoneDecisionPrograms,
  type PairedPhoneDecisionPrograms,
} from '@stendar/control/coordination/paired-phone-decision';
import { financialAuditAppender } from '@stendar/control/coordination/financial-support';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import {
  commitProposalDecision,
  openProposal,
  proposalDecisionPreconditions,
} from '@stendar/control/coordination/proposal-decision';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import {
  createProtectedSecretCustodyResource,
  relayCredentialCustody,
  type ProtectedSecretValueStore,
  type WebPushKey,
} from '@stendar/control/resources/protected-secret-custody';
import {
  PHONE_PUSH_RETRY_BASE_MILLISECONDS,
  makePhonePush,
  type PhonePush,
  type PhonePushDependencies,
} from '../../src/composition/phone-push.js';
import {
  enrolledHuman,
  financialStart,
  recordTrustedCheckpoint,
  readableOnly,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import {
  USER_PRESENT_FLAG,
  newPhoneAuthenticator,
  type PhoneAuthenticator,
} from './passkey-phone.js';
import { daemonLogs } from './daemon-logs.js';
import { matching } from '../../../../tests/matchers.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const runtime = 'runtime-paired-phone-decision';
const planValidUntil = iso(financialStart + 900_000);
const auditTable = 'stendar_audit_records';
const relayEndpoint = {
  kind: 'user-operated',
  url: RelayUrlSchema.parse('wss://relay.example.test/relay'),
} as const;
const pageOrigin = 'https://relay.example.test';
const relyingPartyId = 'relay.example.test';
const phoneName = 'Avery pixel';

const base64url32 = (): string => randomBytes(32).toString('base64url');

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

const draft = (notional: string): PlanDraft => {
  const envelope = { side: 'buy', quantity: '10', accountId: 'venue-account-1', notional };
  return {
    effectType: 'exchange',
    envelope,
    digest: sha256(canonicalJsonStringify(envelope)),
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
      worstCaseNotional: notional,
      count: 1,
    }),
    preview: { summary: 'Buy VTK' },
    executionPosture: 'verification_fixture',
    validUntil: planValidUntil,
  };
};

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const memoryStore = (values: Map<string, string>): ProtectedSecretValueStore => ({
  get: (reference) => Effect.sync(() => values.get(reference) ?? null),
  set: (reference, value) =>
    Effect.sync(() => {
      values.set(reference, value);
    }),
  remove: (reference) => Effect.sync(() => values.delete(reference)),
});

const issueAgent = async (
  financial: FinancialHarness,
): Promise<NonHumanCredentialPrincipalContext> => {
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
  return NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: 'agent-1',
    principalKind: 'agent',
    credentialId,
    expiresAt: iso(financialStart + day),
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: ['actions:propose'],
  });
};

interface Harness {
  readonly financial: FinancialHarness;
  readonly phones: PairedPhonePrograms;
  readonly decisions: PairedPhoneDecisionPrograms;
  readonly stop: EmergencyStop;
  readonly channelId: MessagingChannelId;
  readonly phone: PhoneAuthenticator;
  readonly propose: (key: string, notional?: string) => Promise<ActionRow>;
  readonly settings: (next: MessagingDecisionSettings) => Promise<void>;
  readonly advance: (milliseconds: number) => Promise<void>;
}

const withHarness = <A>(test: (harness: Harness) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    await financial.write((context) => {
      for (const definition of [
        ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
        ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
        ...MESSAGING_PERSISTENCE_DEFINITIONS,
        ...PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS,
        ...RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
      ]) {
        financial.access.execute(context, definition.createStatement);
      }
      commitEnrollmentGlobalRoute(context, {
        access: financial.access,
        choice: 'global',
        humanId: enrolledHuman,
        attemptId: 'paired-phone-decision-route',
      });
    });
    const agent = await issueAgent(financial);
    await recordTrustedCheckpoint(financial);
    const dependencies = {
      resource: financial.resource,
      access: financial.access,
      clock: financial.clock,
    };
    const phones = makePairedPhonePrograms({
      ...dependencies,
      custody: relayCredentialCustody(
        createProtectedSecretCustodyResource(memoryStore(new Map<string, string>())),
      ),
    });
    const enabled = await run(
      phones.enableRelay({
        grant: ownerGrant('human-1', 'fixture.grant'),
        humanId: enrolledHuman,
        endpoint: relayEndpoint,
        admission: base64url32(),
      }),
    );
    if (enabled.kind !== 'enabled') throw new Error(`expected the relay on ${enabled.kind}`);
    const paired = await run(
      phones.storePairedPhone({
        humanId: enrolledHuman,
        grant: ownerGrant('human-1', 'relay.pairing.start'),
        name: PairedPhoneNameSchema.parse(phoneName),
        phoneKey: PairedPhoneKeySchema.parse(base64url32()),
        deviceTokenHash: PairedPhoneDeviceTokenHashSchema.parse(base64url32()),
        runtimeToken: base64url32(),
      }),
    );
    if (paired.kind !== 'paired') throw new Error(`expected a paired phone ${paired.kind}`);
    const { channelId } = paired.channel;
    let proposalNumber = 0;
    return test({
      financial,
      phones,
      decisions: makePairedPhoneDecisionPrograms({
        ...dependencies,
        stop: makeEmergencyStop({
          ...dependencies,
          cancelling: Context.make(Scope.Scope, financial.scope),
        }),
      }),
      stop: makeEmergencyStop({
        ...dependencies,
        cancelling: Context.make(Scope.Scope, financial.scope),
      }),
      channelId,
      phone: await newPhoneAuthenticator(),
      propose: async (key, notional = '100.5'): Promise<ActionRow> => {
        proposalNumber += 1;
        const stored = await run(
          makePlanStorage(dependencies)(agent, () => ({ kind: 'plan', draft: draft(notional) })),
        );
        if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
        const accepted = await run(
          makeProposalAcceptance({
            ...dependencies,
            materialBuilders: { exchange: material },
            runtimeInstanceId: runtime,
          }).acceptProposal({
            principal: agent,
            body: {
              planId: stored.plan.id,
              planDigest: stored.plan.digest,
              idempotencyKey: `${key}-${String(proposalNumber)}`,
              callerRequestId: `caller-${key}-${String(proposalNumber)}`,
              explanation: null,
              operationContractDigest: 'e'.repeat(64),
            },
          }),
        );
        if (accepted.kind !== 'accepted' || accepted.action.record.state !== 'awaiting_approval') {
          throw new Error('expected a proposal routed for approval');
        }
        return accepted.action;
      },
      settings: async (next) => {
        await financial.write((context) => {
          const channel = readPairedPhoneChannel(context, {
            access: financial.access,
            channelId,
          });
          if (channel === null) throw new Error('expected the paired phone');
          changeMessagingDecisionSettings(context, {
            access: financial.access,
            channel,
            settings: next,
            recordedAt: iso(financial.readings.wallClockMilliseconds),
          });
        });
      },
      advance: async (milliseconds) => {
        financial.readings.wallClockMilliseconds += milliseconds;
        financial.readings.monotonicMilliseconds += milliseconds;
        await recordTrustedCheckpoint(financial);
      },
    });
  });

const decisionSettings = (value: unknown): MessagingDecisionSettings =>
  MessagingDecisionSettingsSchema.parse(value);

const approveUpTo = (cap: string) =>
  decisionSettings({ kind: 'approve_and_reject', cap: { kind: 'bounded', amount: cap } });

const actionOf = async (harness: Harness, action: ActionRow): Promise<ActionRow> => {
  const row = await harness.financial.write((context) =>
    readActionRow(context, harness.financial.access, action.record.id),
  );
  if (row === null) throw new Error('expected the action');
  return row;
};

const terminalSessionId = `hse_${'5'.repeat(32)}`;

const decideAtTheTerminal = (
  harness: Harness,
  action: ActionRow,
  outcome: 'approved_once' | 'rejected',
) =>
  harness.financial.write((context) => {
    const { resource, access, clock } = harness.financial;
    const dependencies = { resource, access, clock };
    const opened = openProposal(context, {
      dependencies,
      actionId: action.record.id,
      intent: outcome,
      assignee: enrolledHuman,
      whenStopped: () => ({ kind: 'emergency_stop' as const }),
    });
    if (opened.kind === 'stopped') return opened.answer;
    if (opened.kind !== 'awaiting') return 'no_proposal' as const;
    const { proposal } = opened;
    const precondition = proposalDecisionPreconditions(context, {
      dependencies,
      proposal,
      approvalValidity: null,
      pinPolicyRevision: false,
      expected: {
        actionVersion: proposal.action.record.version,
        planDigest: proposal.action.record.planDigest,
        assignmentVersion: proposal.assignment.assignmentVersion,
      },
      nowMilliseconds: harness.financial.readings.wallClockMilliseconds,
    });
    if (precondition.kind !== 'ready') return precondition.kind;
    commitProposalDecision(context, {
      dependencies,
      appendAudit: financialAuditAppender({ resource, access }),
      ready: precondition.decision,
      proof: {
        kind: 'session',
        sessionId: terminalSessionId,
        methodClass: 'secret-knowledge',
      },
      recordedAt: iso(harness.financial.readings.wallClockMilliseconds),
    });
    return 'decided' as const;
  });

const decisionOf = (harness: Harness, action: ActionRow) =>
  harness.financial.write((context) =>
    readProposalDecision(context, {
      access: harness.financial.access,
      actionId: action.record.id,
    }),
  );

const auditRows = (harness: Harness, eventType: string) =>
  harness.financial.query(
    `SELECT event_type, actor_id, evidence_json FROM ${auditTable} WHERE event_type = ? ORDER BY recorded_at`,
    [eventType],
  );

const evidenceOf = (stored: unknown): Readonly<Record<string, unknown>> =>
  z.record(z.string(), z.unknown()).parse(JSON.parse(String(stored)));

const beginRegistration = async (harness: Harness) => {
  const begun = await run(
    harness.decisions.beginPasskeyRegistration({ channelId: harness.channelId }),
  );
  if (begun.kind !== 'begun') throw new Error(`expected a registration challenge ${begun.kind}`);
  return begun.challenge;
};

const registerPasskey = async (
  harness: Harness,
  options: {
    readonly authenticator?: PhoneAuthenticator;
    readonly origin?: string;
    readonly flags?: number;
    readonly challenge?: string;
  } = {},
) => {
  const challenge = await beginRegistration(harness);
  const authenticator = options.authenticator ?? harness.phone;
  return run(
    harness.decisions.registerPasskey({
      channelId: harness.channelId,
      challengeId: challenge.challengeId,
      registration: await authenticator.registration({
        challenge: options.challenge ?? challenge.challenge,
        origin: options.origin ?? pageOrigin,
        relyingPartyId,
        flags: options.flags,
      }),
    }),
  );
};

const enrolPasskey = async (harness: Harness): Promise<void> => {
  const registered = await registerPasskey(harness);
  if (registered.kind !== 'registered') {
    throw new Error(`expected a registered passkey ${registered.kind}`);
  }
};

const beginDecision = async (
  harness: Harness,
  input: { readonly action: ActionRow; readonly outcome: 'approve' | 'reject' },
) => {
  const begun = await run(
    harness.decisions.beginDecision({
      channelId: harness.channelId,
      actionId: input.action.record.id,
      outcome: input.outcome,
    }),
  );
  return begun;
};

const openDecision = async (
  harness: Harness,
  input: { readonly action: ActionRow; readonly outcome: 'approve' | 'reject' },
) => {
  const begun = await beginDecision(harness, input);
  if (begun.kind !== 'begun') throw new Error(`expected a decision challenge ${begun.kind}`);
  return begun.challenge;
};

const confirm = async (
  harness: Harness,
  input: {
    readonly challengeId: string;
    readonly challenge: string;
    readonly authenticator?: PhoneAuthenticator;
    readonly origin?: string;
    readonly flags?: number;
    readonly signCount?: number;
  },
) => {
  const authenticator = input.authenticator ?? harness.phone;
  return run(
    harness.decisions.decide({
      channelId: harness.channelId,
      challengeId: input.challengeId,
      assertion: await authenticator.assertion({
        challenge: input.challenge,
        origin: input.origin ?? pageOrigin,
        relyingPartyId,
        flags: input.flags,
        signCount: input.signCount,
      }),
    }),
  );
};

const rejectWithoutPasskey = async (harness: Harness, input: { readonly action: ActionRow }) => {
  const challenge = await openDecision(harness, { action: input.action, outcome: 'reject' });
  return {
    challenge,
    decided: await run(
      harness.decisions.decide({
        channelId: harness.channelId,
        challengeId: challenge.challengeId,
      }),
    ),
  };
};

const decide = async (
  harness: Harness,
  input: {
    readonly action: ActionRow;
    readonly outcome: 'approve' | 'reject';
    readonly authenticator?: PhoneAuthenticator;
    readonly origin?: string;
    readonly flags?: number;
    readonly signCount?: number;
  },
) => {
  const challenge = await openDecision(harness, input);
  return confirm(harness, { ...input, ...challenge });
};

const stopId = (): PhoneStopId => PhoneStopIdSchema.parse(base64url32());

const stopWithoutEndingWork = async (harness: Harness): Promise<void> => {
  await run(harness.decisions.stopFromPhone({ channelId: harness.channelId, stopId: stopId() }));
  for (const statement of [
    "UPDATE stendar_actions_records SET state = 'awaiting_approval', terminal_cause = NULL",
    "UPDATE stendar_authority_proposal_assignments SET status = 'active', resolved_at = NULL",
  ]) {
    await harness.financial.execute(statement);
  }
};

const damageStops = async (harness: Harness): Promise<void> => {
  for (const statement of [
    'PRAGMA ignore_check_constraints = ON',
    'DROP TRIGGER stendar_authority_emergency_standings_follows_records',
    "UPDATE stendar_authority_emergency_standings SET stop_number = 'none'",
  ]) {
    await harness.financial.execute(statement);
  }
};

const grantResume = (harness: Harness): Promise<void> =>
  harness.financial.write((context) => {
    const { access } = harness.financial;
    applyAcceptedEmergencyAuthority(context, {
      appendAudit: () => undefined,
      access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${'3'.repeat(32)}`),
        requester: { kind: 'human', id: enrolledHuman },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'execution_controls',
        proposal: {
          kind: 'grant_emergency_authority',
          capability: 'resume',
          scope: { kind: 'global' },
        },
        revisionDigest: 'ab'.repeat(32),
        disclosureDigest: 'cd'.repeat(32),
        expiresAt: iso(financialStart + day),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: 'caller-phone-resume-grant',
        assignment: null,
      },
    });
  });

const resumeEverything = async (harness: Harness): Promise<void> => {
  await grantResume(harness);
  await harness.financial.write((context) => {
    const { access } = harness.financial;
    const resumed = resumeScope(context, {
      access,
      principal: { principalKind: 'human', principalId: enrolledHuman },
      scope: { kind: 'global' },
      idempotency: {
        workspaceId: 'default',
        operationContractDigest: 'ef'.repeat(32),
        idempotencyKey: 'phone-resume-1',
        callerRequestId: 'caller-phone-resume-1',
      },
      recordedAt: iso(financialStart),
      appendAudit: financialAuditAppender(harness.financial),
    });
    if (resumed.kind !== 'resumed') throw new Error(`expected a resume ${resumed.kind}`);
  });
};

const enrolledSession = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: enrolledHuman,
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-1',
  sessionId: 'session-1',
  authenticatedAt: iso(financialStart),
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

afterEach(() => {
  removeFinancialDatabases();
});

describe('deciding a proposal from a paired phone', () => {
  it('approves a proposal that no standing authorization covers once the passkey confirms it, and schedules the action', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('approve');

      const decided = await decide(harness, { action, outcome: 'approve' });

      return {
        decided,
        action: await actionOf(harness, action),
        decision: await decisionOf(harness, action),
      };
    });

    expect(result.decided).toEqual({
      kind: 'decided',
      actionId: result.action.record.id,
      outcome: 'approved_once',
      title: 'Buy 10 VTK-USD',
    });
    expect(result.action.record.state).toBe('scheduled');
    expect(result.action.record.coverage).toEqual({ kind: 'human_approval' });
    expect(result.decision).toMatchObject({
      outcome: 'approved_once',
      proof: { kind: 'paired_device', methodClass: 'paired-device' },
    });
  });

  it('records the phone and its passkey as the paired-device method of the decision it audits', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('audited');

      await decide(harness, { action, outcome: 'approve' });

      return {
        channelId: harness.channelId,
        credentialId: harness.phone.credentialId,
        decision: await decisionOf(harness, action),
        audit: (await auditRows(harness, 'authority.proposal-decision.decided')).map((row) => ({
          actorId: row.actor_id,
          evidence: evidenceOf(row.evidence_json),
        })),
      };
    });

    expect(result.decision).toMatchObject({
      proof: {
        kind: 'paired_device',
        messagingChannelId: result.channelId,
        phoneName,
        passkeyCredentialId: result.credentialId,
        methodClass: 'paired-device',
      },
    });
    expect(result.audit).toHaveLength(1);
    expect(result.audit[0]?.actorId).toBe(enrolledHuman);
    expect(result.audit[0]?.evidence).toMatchObject({
      outcome: 'approved_once',
      methodClass: 'paired-device',
      messagingChannelId: result.channelId,
      phoneName,
      passkeyCredentialId: result.credentialId,
    });
  });

  it('rejects a proposal from a phone that only offers Reject', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(decisionSettings({ kind: 'reject' }));
      await enrolPasskey(harness);
      const action = await harness.propose('reject');

      const decided = await decide(harness, { action, outcome: 'reject' });

      return {
        decided,
        action: await actionOf(harness, action),
        decision: await decisionOf(harness, action),
      };
    });

    expect(result.decided).toMatchObject({ kind: 'decided', outcome: 'rejected' });
    expect(result.action.record.state).toBe('denied');
    expect(result.decision).toMatchObject({
      outcome: 'rejected',
      proof: { kind: 'paired_device', methodClass: 'paired-device' },
    });
  });

  it('rejects a proposal on a phone that holds no passkey, and names no passkey in what it records', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(decisionSettings({ kind: 'reject' }));
      const action = await harness.propose('reject-without-passkey');

      const rejected = await rejectWithoutPasskey(harness, { action });

      return {
        ...rejected,
        channelId: harness.channelId,
        action: await actionOf(harness, action),
        decision: await decisionOf(harness, action),
        audit: (await auditRows(harness, 'authority.proposal-decision.decided')).map((row) =>
          evidenceOf(row.evidence_json),
        ),
      };
    });

    expect(result.challenge.credentialId).toBeNull();
    expect(result.decided).toMatchObject({ kind: 'decided', outcome: 'rejected' });
    expect(result.action.record.state).toBe('denied');
    expect(result.decision).toMatchObject({
      outcome: 'rejected',
      proof: {
        kind: 'paired_device',
        messagingChannelId: result.channelId,
        phoneName,
        passkeyCredentialId: null,
        methodClass: 'paired-device',
      },
    });
    expect(result.audit).toHaveLength(1);
    expect(result.audit[0]).toMatchObject({
      outcome: 'rejected',
      methodClass: 'paired-device',
      phoneName,
      passkeyCredentialId: null,
    });
  });

  it('counts the first phone decision: a second phone challenge for the same proposal decides nothing', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('twice');
      const second = await openDecision(harness, { action, outcome: 'approve' });

      const first = await decide(harness, { action, outcome: 'approve' });
      const again = await confirm(harness, { ...second });

      return { first, again, decision: await decisionOf(harness, action) };
    });

    expect(result.first).toMatchObject({ kind: 'decided', outcome: 'approved_once' });
    expect(result.again).toEqual({ kind: 'not_found' });
    expect(result.decision).toMatchObject({ outcome: 'approved_once' });
  });

  it.each(['approve', 'reject'] as const)(
    'answers a phone that asks to %s an ended proposal when it cannot read who was asked',
    async (outcome) => {
      const begun = await withHarness(async (harness) => {
        await harness.settings(approveUpTo('1000'));
        await enrolPasskey(harness);
        const action = await harness.propose('ended');
        await decideAtTheTerminal(harness, action, 'rejected');
        await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
        await harness.financial.execute('PRAGMA foreign_keys = OFF');
        await harness.financial.execute(
          "UPDATE stendar_authority_proposal_assignments SET material_digest = 'damaged'",
        );
        return beginDecision(harness, { action, outcome });
      });

      expect(begun).toEqual({ kind: 'not_found' });
    },
  );

  it('decides nothing from a phone challenge begun before the terminal decided that proposal', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('terminal-first');
      const begun = await openDecision(harness, { action, outcome: 'approve' });

      const terminal = await decideAtTheTerminal(harness, action, 'rejected');
      const fromPhone = await confirm(harness, { ...begun });

      return {
        terminal,
        fromPhone,
        action: await actionOf(harness, action),
        decision: await decisionOf(harness, action),
      };
    });

    expect(result.terminal).toBe('decided');
    expect(result.fromPhone).toEqual({ kind: 'not_found' });
    expect(result.action.record.state).toBe('denied');
    expect(result.decision).toMatchObject({
      outcome: 'rejected',
      proof: { kind: 'session', methodClass: 'secret-knowledge' },
    });
  });

  it('leaves the terminal nothing to decide once the phone decided that proposal', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('phone-first');

      const fromPhone = await decide(harness, { action, outcome: 'approve' });
      const terminal = await decideAtTheTerminal(harness, action, 'rejected');

      return { fromPhone, terminal, decision: await decisionOf(harness, action) };
    });

    expect(result.fromPhone).toMatchObject({ kind: 'decided', outcome: 'approved_once' });
    expect(result.terminal).toBe('no_proposal');
    expect(result.decision).toMatchObject({
      outcome: 'approved_once',
      proof: { kind: 'paired_device', methodClass: 'paired-device' },
    });
  });
});

describe('a paired phone decides nothing without a bound, confirmed assertion', () => {
  it('refuses an approval the phone has no passkey for, and keeps the proposal waiting', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      const action = await harness.propose('no-passkey');

      return {
        begun: await beginDecision(harness, { action, outcome: 'approve' }),
        action: await actionOf(harness, action),
        decision: await decisionOf(harness, action),
      };
    });

    expect(result.begun).toEqual({ kind: 'passkey_missing' });
    expect(result.action.record.state).toBe('awaiting_approval');
    expect(result.decision).toBeNull();
  });

  it('refuses an approval that carries no assertion, even on a phone that holds a passkey', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('approve-without-assertion');
      const challenge = await openDecision(harness, { action, outcome: 'approve' });

      return {
        decided: await run(
          harness.decisions.decide({
            channelId: harness.channelId,
            challengeId: challenge.challengeId,
          }),
        ),
        action: await actionOf(harness, action),
      };
    });

    expect(result.decided).toEqual({ kind: 'passkey_missing' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('refuses a reject with no passkey once the terms it named moved on', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(decisionSettings({ kind: 'reject' }));
      const action = await harness.propose('reject-stale');
      const challenge = await openDecision(harness, { action, outcome: 'reject' });
      await harness.financial.execute(
        "UPDATE stendar_authority_proposal_assignments SET material_digest = ? WHERE action_id = ? AND status = 'active'",
        ['c'.repeat(64), action.record.id],
      );

      return {
        decided: await run(
          harness.decisions.decide({
            channelId: harness.channelId,
            challengeId: challenge.challengeId,
          }),
        ),
        action: await actionOf(harness, action),
      };
    });

    expect(result.decided).toEqual({ kind: 'stale' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('offers no reject on a phone set to notify', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(decisionSettings({ kind: 'notify' }));
      const action = await harness.propose('notify-reject');

      return {
        begun: await beginDecision(harness, { action, outcome: 'reject' }),
        action: await actionOf(harness, action),
      };
    });

    expect(result.begun).toEqual({ kind: 'not_allowed' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('refuses an assertion that confirms another proposal and decides neither', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const mine = await harness.propose('mine');
      const other = await harness.propose('other');
      const challenge = await openDecision(harness, { action: mine, outcome: 'approve' });
      const elsewhere = await openDecision(harness, { action: other, outcome: 'approve' });

      const decided = await confirm(harness, {
        challengeId: challenge.challengeId,
        challenge: elsewhere.challenge,
      });

      return {
        decided,
        mine: await actionOf(harness, mine),
        other: await actionOf(harness, other),
      };
    });

    expect(result.decided).toEqual({
      kind: 'assertion_rejected',
      reason: 'challenge_mismatch',
    });
    expect(result.mine.record.state).toBe('awaiting_approval');
    expect(result.other.record.state).toBe('awaiting_approval');
  });

  it('refuses an approval confirmed by the assertion the person signed to reject', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('outcome');
      const approve = await openDecision(harness, { action, outcome: 'approve' });
      const reject = await openDecision(harness, { action, outcome: 'reject' });

      const decided = await confirm(harness, {
        challengeId: approve.challengeId,
        challenge: reject.challenge,
      });

      return { decided, action: await actionOf(harness, action) };
    });

    expect(result.decided).toEqual({
      kind: 'assertion_rejected',
      reason: 'challenge_mismatch',
    });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it.each([
    {
      field: 'the material of the assignment',
      sql: "UPDATE stendar_authority_proposal_assignments SET material_digest = ? WHERE action_id = ? AND status = 'active'",
      value: 'c'.repeat(64),
      twice: false,
    },
    {
      field: 'the version and decision epoch of the assignment',
      sql: "UPDATE stendar_authority_proposal_assignments SET assignment_version = ?, decision_epoch = ? WHERE action_id = ? AND status = 'active'",
      value: 2,
      twice: true,
    },
    {
      field: 'the authority epoch of the person',
      sql: "UPDATE stendar_authority_proposal_assignments SET human_authority_epoch = ? WHERE action_id = ? AND status = 'active'",
      value: 2,
      twice: false,
    },
  ])('refuses a challenge after $field moved under it', async ({ sql, value, twice }) => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('moved');
      const challenge = await openDecision(harness, { action, outcome: 'approve' });
      await harness.financial.execute(sql, [
        ...(twice === true ? [value, value] : [value]),
        action.record.id,
      ]);

      return {
        decided: await confirm(harness, { ...challenge }),
        action: await actionOf(harness, action),
        decision: await decisionOf(harness, action),
      };
    });

    expect(result.decided).toEqual({ kind: 'stale' });
    expect(result.action.record.state).toBe('awaiting_approval');
    expect(result.decision).toBeNull();
  });

  it('refuses a challenge the phone already spent', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(decisionSettings({ kind: 'reject' }));
      await enrolPasskey(harness);
      const action = await harness.propose('reused');
      const challenge = await openDecision(harness, { action, outcome: 'reject' });

      const first = await confirm(harness, { ...challenge });
      const reused = await confirm(harness, { ...challenge });

      return { first, reused };
    });

    expect(result.first).toMatchObject({ kind: 'decided', outcome: 'rejected' });
    expect(result.reused).toEqual({ kind: 'challenge_rejected' });
  });

  it('refuses a challenge that has run out', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('expired');
      const challenge = await openDecision(harness, { action, outcome: 'approve' });
      await harness.advance(180_000);

      return {
        decided: await confirm(harness, { ...challenge }),
        action: await actionOf(harness, action),
      };
    });

    expect(result.decided).toEqual({ kind: 'challenge_rejected' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('refuses an assertion the person never verified themselves for', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('presence-only');

      return {
        decided: await decide(harness, {
          action,
          outcome: 'approve',
          flags: USER_PRESENT_FLAG,
        }),
        action: await actionOf(harness, action),
      };
    });

    expect(result.decided).toEqual({ kind: 'assertion_rejected', reason: 'user_not_verified' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('refuses an assertion a page on another origin collected', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('other-origin');

      return {
        decided: await decide(harness, {
          action,
          outcome: 'approve',
          origin: 'https://phone.example.invalid',
        }),
        action: await actionOf(harness, action),
      };
    });

    expect(result.decided).toEqual({ kind: 'assertion_rejected', reason: 'origin_mismatch' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('refuses an assertion whose signature counter did not move', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(decisionSettings({ kind: 'reject' }));
      await enrolPasskey(harness);
      const first = await harness.propose('counter-first');
      const second = await harness.propose('counter-second');
      const decided = await decide(harness, {
        action: first,
        outcome: 'reject',
        signCount: 7,
      });

      return {
        decided,
        replayed: await decide(harness, { action: second, outcome: 'reject', signCount: 7 }),
        second: await actionOf(harness, second),
      };
    });

    expect(result.decided).toMatchObject({ kind: 'decided', outcome: 'rejected' });
    expect(result.replayed).toEqual({
      kind: 'assertion_rejected',
      reason: 'counter_not_increasing',
    });
    expect(result.second.record.state).toBe('awaiting_approval');
  });

  it('refuses an assertion from a passkey the phone does not hold', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('other-passkey');

      return {
        decided: await decide(harness, {
          action,
          outcome: 'approve',
          authenticator: await newPhoneAuthenticator({ label: 64 }),
        }),
        action: await actionOf(harness, action),
      };
    });

    expect(result.decided).toEqual({ kind: 'assertion_rejected', reason: 'credential_mismatch' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it.each([
    { mode: 'notify', settings: decisionSettings({ kind: 'notify' }) },
    { mode: 'reject', settings: decisionSettings({ kind: 'reject' }) },
  ])('offers no approval on a phone set to $mode', async ({ settings: mode }) => {
    const result = await withHarness(async (harness) => {
      await harness.settings(mode);
      await enrolPasskey(harness);
      const action = await harness.propose('mode');

      return {
        begun: await beginDecision(harness, { action, outcome: 'approve' }),
        action: await actionOf(harness, action),
      };
    });

    expect(result.begun).toEqual({ kind: 'not_allowed' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('offers no approval above the cap the person set, and still offers Reject', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('50'));
      await enrolPasskey(harness);
      const action = await harness.propose('capped');

      const begun = await beginDecision(harness, { action, outcome: 'approve' });
      const rejected = await decide(harness, { action, outcome: 'reject' });

      return { begun, rejected, action: await actionOf(harness, action) };
    });

    expect(result.begun).toEqual({ kind: 'not_allowed' });
    expect(result.rejected).toMatchObject({ kind: 'decided', outcome: 'rejected' });
    expect(result.action.record.state).toBe('denied');
  });

  it('refuses an approval the person reduced the settings under before confirming it', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('reduced');
      const challenge = await openDecision(harness, { action, outcome: 'approve' });
      await harness.settings(decisionSettings({ kind: 'reject' }));

      return {
        decided: await confirm(harness, { ...challenge }),
        action: await actionOf(harness, action),
      };
    });

    expect(result.decided).toEqual({ kind: 'not_allowed' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('refuses every decision from a revoked phone', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('revoked');
      const challenge = await openDecision(harness, { action, outcome: 'approve' });
      await run(
        harness.phones.revokePhone({ humanId: enrolledHuman, channelId: harness.channelId }),
      );

      return {
        decided: await confirm(harness, { ...challenge }),
        begun: await beginDecision(harness, { action, outcome: 'approve' }),
        stopped: await run(
          harness.decisions.stopFromPhone({
            channelId: harness.channelId,
            stopId: stopId(),
          }),
        ),
        action: await actionOf(harness, action),
      };
    });

    expect(result.decided).toEqual({ kind: 'not_found' });
    expect(result.begun).toEqual({ kind: 'not_found' });
    expect(result.stopped).toEqual({ kind: 'not_found' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });
});

describe('consuming a paired phone challenge', () => {
  const consumeAt = (harness: Harness, challengeId: string, recordedAt: string) =>
    harness.financial.write((context) =>
      consumePairedPhoneChallenge(context, {
        access: harness.financial.access,
        challengeId,
        recordedAt,
      }),
    );

  const challengeState = (harness: Harness, challengeId: string) =>
    harness.financial.query(
      'SELECT state FROM stendar_authority_paired_phone_challenges WHERE challenge_id = ?',
      [challengeId],
    );

  it('refuses a challenge that expired by the time the decision is recorded, and leaves it open', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(decisionSettings({ kind: 'reject' }));
      const action = await harness.propose('expired-at-consume');
      const challenge = await openDecision(harness, { action, outcome: 'reject' });
      const past = await consumeAt(harness, challenge.challengeId, challenge.expiresAt);

      return {
        past,
        afterPast: await challengeState(harness, challenge.challengeId),
        inTime: await consumeAt(
          harness,
          challenge.challengeId,
          iso(Date.parse(challenge.expiresAt) - 1),
        ),
        afterInTime: await challengeState(harness, challenge.challengeId),
      };
    });

    expect(result.past).toBe(false);
    expect(result.afterPast).toStrictEqual([{ state: 'open' }]);
    expect(result.inTime).toBe(true);
    expect(result.afterInTime).toStrictEqual([{ state: 'used' }]);
  });
});

describe('recording the signature counter of a paired phone passkey', () => {
  const useOf = (harness: Harness, signCount: number, credentialId?: string) =>
    harness.financial.write((context) =>
      recordPairedPhonePasskeyUse(context, {
        access: harness.financial.access,
        channelId: harness.channelId,
        credentialId: credentialId ?? harness.phone.credentialId,
        signCount,
      }),
    );

  const storedCount = async (harness: Harness) => {
    const channel = await harness.financial.write((context) =>
      readPairedPhoneChannel(context, {
        access: harness.financial.access,
        channelId: harness.channelId,
      }),
    );
    return channel?.status.state === 'active' ? (channel.status.passkey?.signCount ?? null) : null;
  };

  it('refuses a counter that the stored one already reached, and keeps the stored counter', async () => {
    const result = await withHarness(async (harness) => {
      await enrolPasskey(harness);
      return {
        advanced: await useOf(harness, 5),
        afterAdvance: await storedCount(harness),
        repeated: await useOf(harness, 5),
        dropped: await useOf(harness, 3),
        stored: await storedCount(harness),
        unknown: await useOf(harness, 9, 'AAEC'),
      };
    });

    expect(result.advanced).toBe('recorded');
    expect(result.afterAdvance).toBe(5);
    expect(result.repeated).toBe('counter_not_increasing');
    expect(result.dropped).toBe('counter_not_increasing');
    expect(result.stored).toBe(5);
    expect(result.unknown).toBe('not_found');
  });

  it('records a counter that stays at zero, which says the authenticator keeps none', async () => {
    const result = await withHarness(async (harness) => {
      await enrolPasskey(harness);
      return { used: await useOf(harness, 0), stored: await storedCount(harness) };
    });

    expect(result).toEqual({ used: 'recorded', stored: 0 });
  });
});

describe('registering the passkey of a paired phone', () => {
  it('stores the credential the authenticator attested on the origin of the relay page', async () => {
    const result = await withHarness(async (harness) => {
      const registered = await registerPasskey(harness);
      const channel = await harness.financial.write((context) =>
        readPairedPhoneChannel(context, {
          access: harness.financial.access,
          channelId: harness.channelId,
        }),
      );
      return {
        registered,
        credentialId: harness.phone.credentialId,
        status: channel?.status,
        audit: (await auditRows(harness, 'messaging.paired-phone.passkey-registered')).map((row) =>
          evidenceOf(row.evidence_json),
        ),
      };
    });

    expect(result.registered).toEqual({
      kind: 'registered',
      credentialId: result.credentialId,
    });
    expect(result.status).toMatchObject({
      state: 'active',
      passkey: {
        credentialId: result.credentialId,
        algorithm: -7,
        origin: pageOrigin,
        signCount: 0,
      },
    });
    expect(result.audit).toEqual([
      matching.objectContaining({
        phoneName,
        passkeyCredentialId: result.credentialId,
        passkeyOrigin: pageOrigin,
      }),
    ]);
  });

  it('refuses a registration from a revoked phone', async () => {
    const result = await withHarness(async (harness) => {
      const challenge = await beginRegistration(harness);
      const registration = await harness.phone.registration({
        challenge: challenge.challenge,
        origin: pageOrigin,
        relyingPartyId,
      });
      await run(
        harness.phones.revokePhone({ humanId: enrolledHuman, channelId: harness.channelId }),
      );

      return {
        begun: await run(
          harness.decisions.beginPasskeyRegistration({ channelId: harness.channelId }),
        ),
        registered: await run(
          harness.decisions.registerPasskey({
            channelId: harness.channelId,
            challengeId: challenge.challengeId,
            registration,
          }),
        ),
      };
    });

    expect(result.begun).toEqual({ kind: 'not_found' });
    expect(result.registered).toEqual({ kind: 'not_found' });
  });

  it('refuses a second passkey and keeps the first', async () => {
    const result = await withHarness(async (harness) => {
      const spare = await beginRegistration(harness);
      const other = await newPhoneAuthenticator({ label: 32 });
      await enrolPasskey(harness);

      return {
        again: await run(
          harness.decisions.registerPasskey({
            channelId: harness.channelId,
            challengeId: spare.challengeId,
            registration: await other.registration({
              challenge: spare.challenge,
              origin: pageOrigin,
              relyingPartyId,
            }),
          }),
        ),
        begun: await run(
          harness.decisions.beginPasskeyRegistration({ channelId: harness.channelId }),
        ),
        credentialId: harness.phone.credentialId,
        channel: await harness.financial.write((context) =>
          readPairedPhoneChannel(context, {
            access: harness.financial.access,
            channelId: harness.channelId,
          }),
        ),
      };
    });

    expect(result.again).toEqual({ kind: 'passkey_already_registered' });
    expect(result.begun).toEqual({ kind: 'passkey_already_registered' });
    expect(result.channel?.status).toMatchObject({
      passkey: { credentialId: result.credentialId },
    });
  });

  it.each([
    {
      flaw: 'a page on another origin made it',
      options: { origin: 'https://phone.example.invalid' },
      reason: 'origin_mismatch',
    },
    {
      flaw: 'the person never verified themselves',
      options: { flags: USER_PRESENT_FLAG },
      reason: 'user_not_verified',
    },
  ])('refuses a registration $flaw', async ({ options, reason }) => {
    const result = await withHarness(async (harness) => ({
      registered: await registerPasskey(harness, options),
      channel: await harness.financial.write((context) =>
        readPairedPhoneChannel(context, {
          access: harness.financial.access,
          channelId: harness.channelId,
        }),
      ),
    }));

    expect(result.registered).toEqual({ kind: 'assertion_rejected', reason });
    expect(result.channel?.status).toMatchObject({ passkey: null });
  });

  it('refuses a registration that answers a challenge Stendar never issued', async () => {
    const result = await withHarness(async (harness) => ({
      registered: await registerPasskey(harness, { challenge: base64url32() }),
      channel: await harness.financial.write((context) =>
        readPairedPhoneChannel(context, {
          access: harness.financial.access,
          channelId: harness.channelId,
        }),
      ),
    }));

    expect(result.registered).toEqual({
      kind: 'assertion_rejected',
      reason: 'challenge_mismatch',
    });
    expect(result.channel?.status).toMatchObject({ passkey: null });
  });

  it('refuses a registration that answers a challenge that has run out', async () => {
    const result = await withHarness(async (harness) => {
      const challenge = await beginRegistration(harness);
      const registration = await harness.phone.registration({
        challenge: challenge.challenge,
        origin: pageOrigin,
        relyingPartyId,
      });
      await harness.advance(180_000);

      return run(
        harness.decisions.registerPasskey({
          channelId: harness.channelId,
          challengeId: challenge.challengeId,
          registration,
        }),
      );
    });

    expect(result).toEqual({ kind: 'challenge_rejected' });
  });

  it('names the relay page as the relying party of the challenge it issues', async () => {
    const result = await withHarness(async (harness) => beginRegistration(harness));

    expect(result).toMatchObject({ relyingPartyId, algorithm: -7 });
    expect(Date.parse(result.expiresAt) - financialStart).toBe(120_000);
  });
});

const expireBeyondReading = async (harness: Harness, action: ActionRow) => {
  for (const statement of [
    'PRAGMA ignore_check_constraints = ON',
    'PRAGMA foreign_keys = OFF',
    "UPDATE stendar_actions_plans SET valid_until = '2026-01-01T00:00:00.000Z'",
  ]) {
    await harness.financial.execute(statement);
  }
  await harness.financial.execute(
    "INSERT INTO stendar_actions_claims (action_id, admission_epoch, execution_generation, instance_id, claimed_at, status) VALUES (?, 'damaged', 1, 'worker', '', 'active')",
    [action.record.id],
  );
};

const opened = (harness: Harness, action: ActionRow) =>
  run(
    harness.phones.readDecisionMaterial({
      channelId: harness.channelId,
      actionId: action.record.id,
    }),
  );

describe('stopping from a paired phone', () => {
  it('stops everything on the phone key alone: no passkey, and settings that offer no decision', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(decisionSettings({ kind: 'notify' }));
      const action = await harness.propose('stopped');

      const stopped = await run(
        harness.decisions.stopFromPhone({
          channelId: harness.channelId,
          stopId: stopId(),
        }),
      );

      return { stopped, action: await actionOf(harness, action) };
    });

    expect(result.stopped).toEqual({
      kind: 'stopped',
      cancelledActionIds: [result.action.record.id],
    });
    expect(result.action.record.state).toBe('cancelled');
  });

  it('cancels every waiting action when the phone stops everything', async () => {
    const result = await withHarness(async (harness) => {
      for (let index = 0; index < 1_000; index += 1) await harness.propose('waiting');

      const stopped = await run(
        Effect.result(
          harness.decisions.stopFromPhone({ channelId: harness.channelId, stopId: stopId() }),
        ),
      );

      return {
        stopped,
        states: await harness.financial.query(
          'SELECT state, COUNT(*) AS count FROM stendar_actions_records GROUP BY state',
        ),
      };
    });

    expect(result.stopped).toMatchObject({ _tag: 'Success', success: { kind: 'stopped' } });
    expect(result.states).toEqual([{ state: 'cancelled', count: 1_000 }]);
  }, 60_000);

  it('names the stop to a phone that opens, begins or confirms a decision on an action that the stop cancelled', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('stopped');
      const challenge = await openDecision(harness, { action, outcome: 'approve' });
      await run(
        harness.decisions.stopFromPhone({ channelId: harness.channelId, stopId: stopId() }),
      );

      return {
        confirmed: await confirm(harness, { ...challenge }),
        begun: await run(
          harness.decisions.beginDecision({
            channelId: harness.channelId,
            actionId: action.record.id,
            outcome: 'reject',
          }),
        ),
        opened: await opened(harness, action),
        action: await actionOf(harness, action),
      };
    });

    expect(result.confirmed).toEqual({ kind: 'emergency_stop' });
    expect(result.begun).toEqual({ kind: 'emergency_stop' });
    expect(result.opened).toEqual({ kind: 'emergency_stop' });
    expect(result.action.record.state).toBe('cancelled');
  });

  it.each(['approve', 'reject'] as const)(
    'lets nobody %s a waiting proposal that another person was asked to decide, also with a challenge from before',
    async (outcome) => {
      const result = await withHarness(async (harness) => {
        await harness.settings(approveUpTo('1000'));
        await enrolPasskey(harness);
        const action = await harness.propose('reassigned');
        const before = await openDecision(harness, { action, outcome });
        await harness.financial.execute('PRAGMA foreign_keys = OFF');
        await harness.financial.execute(
          "UPDATE stendar_authority_proposal_assignments SET assigned_human_id = 'human-2' WHERE action_id = ?",
          [action.record.id],
        );
        return {
          confirmed: await confirm(harness, { ...before }),
          begun: await beginDecision(harness, { action, outcome }),
          action: await actionOf(harness, action),
          decision: await decisionOf(harness, action),
        };
      });

      expect(result).toMatchObject({
        confirmed: { kind: 'not_found' },
        begun: { kind: 'not_found' },
        action: { record: { state: 'awaiting_approval' } },
        decision: null,
      });
    },
  );

  it('names no stop for an action that another person was asked to decide', async () => {
    const begun = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      const action = await harness.propose('of-someone-else');
      await run(
        harness.decisions.stopFromPhone({ channelId: harness.channelId, stopId: stopId() }),
      );
      await harness.financial.execute('PRAGMA foreign_keys = OFF');
      await harness.financial.execute(
        "UPDATE stendar_authority_proposal_assignments SET assigned_human_id = 'human-2' WHERE action_id = ?",
        [action.record.id],
      );
      return run(
        harness.decisions.beginDecision({
          channelId: harness.channelId,
          actionId: action.record.id,
          outcome: 'reject',
        }),
      );
    });

    expect(begun).toEqual({ kind: 'not_found' });
  });

  it('writes in the daemon log why the list of stops leaves something out, once for each record it cannot read', async () => {
    const result = await withHarness(async (harness) => {
      const { resource, access, clock } = harness.financial;
      await run(
        harness.decisions.stopFromPhone({ channelId: harness.channelId, stopId: stopId() }),
      );
      await grantResume(harness);
      const listed = async () => {
        const logs = daemonLogs();
        harness.financial.logTo(logs.layer);
        const list = await run(
          makeFinancialAuthorityPrograms({ resource, access, clock })
            .listEmergency(enrolledSession)
            .pipe(Effect.provide(logs.layer)),
        );
        return { list, entries: logs.entries, lines: logs.lines };
      };
      const before = await listed();
      for (const statement of [
        'DROP TRIGGER stendar_authority_emergency_restrictions_kept_update',
        'PRAGMA ignore_check_constraints = ON',
        "UPDATE stendar_authority_emergency_restrictions SET recorded_at = 'yesterday'",
        "UPDATE stendar_authority_emergency_grants SET scope_json = '{}'",
      ]) {
        await harness.financial.execute(statement);
      }
      return { before, after: await listed() };
    });

    expect(result.before.entries).toEqual([]);
    expect(result.after.list).toMatchObject({
      restrictions: [{ scopeKey: 'global', record: { kind: 'unreadable' } }],
      grants: { kind: 'read', fact: [{ kind: 'unreadable' }] },
    });
    expect(result.after.entries).toMatchObject([
      { level: 'warn', message: 'the list of emergency stops leaves out what cannot be read' },
      {
        level: 'warn',
        message: 'a permission to stop or resume cannot be read, so it allows nothing',
      },
    ]);
  });

  it('says that it stopped, without a number, when a phone stop is interrupted, and never starts what waited, also once a person resumes', async () => {
    const result = await withHarness(async (harness) => {
      const { resource, access, clock } = harness.financial;
      const request = { channelId: harness.channelId, stopId: stopId() };
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const waiting = await harness.propose('interrupted');
      await grantResume(harness);
      const resume = (key: string) =>
        run(
          makeFinancialAuthorityPrograms({ resource, access, clock }).resumeScope({
            principal: enrolledSession,
            scope: { kind: 'global' },
            idempotencyKey: key,
            callerRequestId: key,
            operationContractDigest: 'ef'.repeat(32),
            grant: ownerGrant(enrolledHuman, 'authority.emergency.resume'),
          }),
        );
      let writes = 0;
      const interrupted = makePairedPhoneDecisionPrograms({
        resource,
        access,
        clock,
        stop: makeEmergencyStop({
          cancelling: Context.make(Scope.Scope, harness.financial.scope),
          access,
          clock,
          resource: {
            ...resource,
            write: (operation) => {
              writes += 1;
              return writes === 1
                ? resource.write(operation)
                : Effect.fail(
                    new StorageTransactionError({
                      kind: 'operation-failed',
                      cause: new Error('no'),
                    }),
                  );
            },
          },
        }),
      });
      return {
        waiting: waiting.record.id,
        first: await run(interrupted.stopFromPhone(request)),
        resumed: await resume('resume-1'),
        again: await run(harness.decisions.stopFromPhone(request)),
        decided: await run(
          harness.decisions.beginDecision({
            channelId: harness.channelId,
            actionId: waiting.record.id,
            outcome: 'approve',
          }),
        ),
        opened: await opened(harness, waiting),
        rejectable: await run(
          harness.decisions.beginDecision({
            channelId: harness.channelId,
            actionId: waiting.record.id,
            outcome: 'reject',
          }),
        ),
        left: (await actionOf(harness, waiting)).record.state,
        action: await run(harness.stop.endStoppedWork).then(() => actionOf(harness, waiting)),
      };
    });

    expect(result.first).toEqual({ kind: 'already_stopped' });
    expect(result.resumed).toMatchObject({ kind: 'resumed' });
    expect(result.again).toEqual({ kind: 'stale' });
    expect(result.decided).toEqual({ kind: 'emergency_stop' });
    expect(result.opened).toMatchObject({
      kind: 'read',
      value: { approval: 'emergency_stop', outcomes: ['reject'] },
    });
    expect(result.rejectable).toMatchObject({ kind: 'begun' });
    expect(result.left).toBe('awaiting_approval');
    expect(result.action.record).toMatchObject({
      state: 'cancelled',
      terminalCause: 'emergency_stop',
    });
  });

  it('records the stop of a phone when nothing can be read but the stops, the audit log and the phone', async () => {
    const result = await withHarness(async (harness) => {
      await harness.propose('unread');
      const { resource, access, clock } = harness.financial;
      return {
        stopped: await run(
          makeEmergencyStop({
            cancelling: Context.make(Scope.Scope, harness.financial.scope),
            resource,
            access: readableOnly(access, [
              'stendar_authority_emergency_restrictions',
              'stendar_authority_emergency_standings',
              'stendar_audit_records',
              'stendar_audit_chain_state',
              'stendar_authority_messaging_channels',
            ]),
            clock,
          }).emergencyStopFromPairedPhone({
            humanId: enrolledHuman,
            messagingChannelId: harness.channelId,
            phoneName,
            idempotencyKey: 'stop-unread',
            callerRequestId: 'stop-unread',
          }),
        ),
        events: await harness.financial.query(
          'SELECT event FROM stendar_authority_emergency_restrictions',
        ),
      };
    });

    expect(result.stopped).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
    expect(result.events).toEqual([{ event: 'stop' }]);
  });

  it('answers a stop ID that a person already lifted as stale and changes nothing, and stops on the next new one, hours later too', async () => {
    const result = await withHarness(async (harness) => {
      const request = { channelId: harness.channelId, stopId: stopId() };
      const first = await run(harness.decisions.stopFromPhone(request));
      await resumeEverything(harness);
      const waiting = await harness.propose('after-resume');
      const events = () =>
        harness.financial.query(
          'SELECT event FROM stendar_authority_emergency_restrictions ORDER BY sequence',
        );
      harness.financial.readings.wallClockMilliseconds += 6 * 3_600_000;
      harness.financial.readings.monotonicMilliseconds += 6 * 3_600_000;

      const again = await run(harness.decisions.stopFromPhone(request));

      return {
        first,
        again,
        untouched: { action: await actionOf(harness, waiting), events: await events() },
        fresh: await run(harness.decisions.stopFromPhone({ ...request, stopId: stopId() })),
        waiting: await actionOf(harness, waiting),
        events: await events(),
      };
    });

    expect(result.first).toMatchObject({ kind: 'stopped' });
    expect(result.again).toEqual({ kind: 'stale' });
    expect(result.untouched.action.record.state).toBe('awaiting_approval');
    expect(result.untouched.events.map((row) => row.event)).toEqual(['stop', 'resume']);
    expect(result.fresh).toEqual({
      kind: 'stopped',
      cancelledActionIds: [result.waiting.record.id],
    });
    expect(result.waiting.record.state).toBe('cancelled');
    expect(result.events.map((row) => row.event)).toEqual(['stop', 'resume', 'stop']);
  });

  it('refuses the stop of a phone revoked after its request was read, writing no restriction', async () => {
    const result = await withHarness(async (harness) => {
      await harness.propose('revoked-mid-stop');
      await run(
        harness.phones.revokePhone({ humanId: enrolledHuman, channelId: harness.channelId }),
      );

      const stopped = await run(
        harness.stop.emergencyStopFromPairedPhone({
          humanId: enrolledHuman,
          messagingChannelId: harness.channelId,
          phoneName,
          idempotencyKey: 'stop-after-revoke',
          callerRequestId: 'stop-after-revoke',
        }),
      );

      return {
        stopped,
        events: await harness.financial.query(
          'SELECT id FROM stendar_authority_emergency_restrictions',
        ),
      };
    });

    expect(result.stopped).toEqual({ kind: 'forbidden' });
    expect(result.events).toStrictEqual([]);
  });

  it('names the phone that stopped everything in the audit evidence', async () => {
    const evidence = await withHarness(async (harness) => {
      await run(
        harness.decisions.stopFromPhone({ channelId: harness.channelId, stopId: stopId() }),
      );
      const rows = await harness.financial.query(
        "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'authority.emergency.stopped'",
      );
      return rows.map((row) => evidenceOf(row.evidence_json));
    });

    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({ authoritySource: 'paired_phone', phoneName });
  });

  it('answers the same stop twice without stopping twice, and says the second time that it already stopped', async () => {
    const result = await withHarness(async (harness) => {
      await harness.propose('twice-stopped');
      const request = { channelId: harness.channelId, stopId: stopId() };

      return {
        first: await run(harness.decisions.stopFromPhone(request)),
        again: await run(harness.decisions.stopFromPhone(request)),
        events: await harness.financial.query(
          'SELECT authority_source, messaging_channel_id FROM stendar_authority_emergency_restrictions',
        ),
      };
    });

    expect(result.first).toMatchObject({ kind: 'stopped' });
    expect(result.again).toEqual({ kind: 'already_stopped' });
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ authority_source: 'paired_phone' });
  });

  it('refuses a stop while the relay is off', async () => {
    const result = await withHarness(async (harness) => {
      await run(harness.phones.disableRelay({ humanId: enrolledHuman }));

      return run(
        harness.decisions.stopFromPhone({
          channelId: harness.channelId,
          stopId: stopId(),
        }),
      );
    });

    expect(result).toEqual({ kind: 'relay_disabled' });
  });
});

describe('a paired phone needs the relay on', () => {
  it('refuses a registration, a decision and a challenge while the relay is off', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('relay-off');
      const challenge = await openDecision(harness, { action, outcome: 'approve' });
      await run(harness.phones.disableRelay({ humanId: enrolledHuman }));

      return {
        begunRegistration: await run(
          harness.decisions.beginPasskeyRegistration({ channelId: harness.channelId }),
        ),
        begun: await beginDecision(harness, { action, outcome: 'approve' }),
        decided: await confirm(harness, { ...challenge }),
        action: await actionOf(harness, action),
      };
    });

    expect(result.begunRegistration).toEqual({ kind: 'relay_disabled' });
    expect(result.begun).toEqual({ kind: 'relay_disabled' });
    expect(result.decided).toEqual({ kind: 'relay_disabled' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });
});

describe('the clock a paired phone approval needs', () => {
  it('refuses an approval while the clock is uncertain and still rejects', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('clock');
      await harness.financial.execute(
        'UPDATE stendar_lifecycle_trusted_time_checkpoints SET status = ? WHERE singleton = 1',
        ['clock_uncertain'],
      );

      return {
        begun: await beginDecision(harness, { action, outcome: 'approve' }),
        rejected: await decide(harness, { action, outcome: 'reject' }),
      };
    });

    expect(result.begun).toEqual({ kind: 'clock_uncertain' });
    expect(result.rejected).toMatchObject({ kind: 'decided', outcome: 'rejected' });
  });

  it('ends no proposal on time while the clock is uncertain, so a late reject leaves the proposal waiting with no expiry recorded', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      const action = await harness.propose('uncertain-late');
      await harness.advance(Date.parse(planValidUntil) - financialStart + 60_000);
      await harness.financial.execute(
        'UPDATE stendar_lifecycle_trusted_time_checkpoints SET status = ? WHERE singleton = 1',
        ['clock_uncertain'],
      );

      const { decided } = await rejectWithoutPasskey(harness, { action });

      return {
        rejected: decided,
        state: (await actionOf(harness, action)).record.state,
        expired: await auditRows(harness, 'action.expired'),
      };
    });

    expect(result.rejected).toEqual({ kind: 'stale' });
    expect(result.state).toBe('awaiting_approval');
    expect(result.expired).toEqual([]);
  });
});

describe('what a paired phone may decide on a waiting proposal', () => {
  const offeredFor = async (harness: Harness, action: ActionRow) => {
    const read = await opened(harness, action);
    if (read.kind !== 'read') throw new Error(`expected a read ${read.kind}`);
    return read.value;
  };

  it('offers what the settings allow, so a phone that only notifies is offered nothing', async () => {
    const result = await withHarness(async (harness) => {
      const action = await harness.propose('offer');
      const notifying = await offeredFor(harness, action);
      await harness.settings(decisionSettings({ kind: 'reject' }));
      const rejectOnly = await offeredFor(harness, action);
      await harness.settings(approveUpTo('50'));
      const aboveCap = await offeredFor(harness, action);
      await harness.settings(approveUpTo('1000'));
      const underCap = await offeredFor(harness, action);
      return { notifying, rejectOnly, aboveCap, underCap };
    });

    expect(result.notifying.outcomes).toEqual([]);
    expect(result.rejectOnly.outcomes).toEqual(['reject']);
    expect(result.aboveCap.outcomes).toEqual(['reject']);
    expect(result.underCap.outcomes).toEqual(['approve', 'reject']);
    expect(result.underCap.material.title).toBe('Buy 10 VTK-USD');
  });

  it('opens nothing for a proposal that another person was asked to decide, nor on a revoked phone', async () => {
    const result = await withHarness(async (harness) => {
      const reassigned = await harness.propose('reassigned');
      const waiting = await harness.propose('waiting');
      await harness.financial.execute('PRAGMA foreign_keys = OFF');
      await harness.financial.execute(
        "UPDATE stendar_authority_proposal_assignments SET assigned_human_id = 'human-2' WHERE action_id = ?",
        [reassigned.record.id],
      );
      const before = await opened(harness, waiting);
      const ofAnother = await opened(harness, reassigned);
      await run(
        harness.phones.revokePhone({ humanId: enrolledHuman, channelId: harness.channelId }),
      );
      return { before, ofAnother, revoked: await opened(harness, waiting) };
    });

    expect(result.before.kind).toBe('read');
    expect(result.ofAnother).toEqual({ kind: 'not-found' });
    expect(result.revoked).toEqual({ kind: 'not-found' });
  });

  it('answers unavailable, rather than not found, when the waiting proposal holds material it cannot read', async () => {
    const answered = await withHarness(async (harness) => {
      const action = await harness.propose('damaged');
      await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
      await harness.financial.execute(
        "UPDATE stendar_authority_proposal_assignments SET material_json = '{}' WHERE action_id = ?",
        [action.record.id],
      );
      return opened(harness, action);
    });

    expect(answered).toEqual({ kind: 'unavailable' });
  });

  it('names the stop when it holds a proposal whose material it cannot read', async () => {
    const answered = await withHarness(async (harness) => {
      const action = await harness.propose('held');
      await stopWithoutEndingWork(harness);
      await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
      await harness.financial.execute(
        "UPDATE stendar_authority_proposal_assignments SET material_json = '{}' WHERE action_id = ?",
        [action.record.id],
      );
      return opened(harness, action);
    });

    expect(answered).toEqual({ kind: 'emergency_stop' });
  });

  it('offers and begins no approval while it cannot be read whether a stop holds the action, and still begins a rejection', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      const action = await harness.propose('unreadable');
      await stopWithoutEndingWork(harness);
      const held = await opened(harness, action);
      await damageStops(harness);
      const begin = (outcome: 'approve' | 'reject') =>
        run(
          harness.decisions.beginDecision({
            channelId: harness.channelId,
            actionId: action.record.id,
            outcome,
          }),
        );
      return {
        held,
        unread: await opened(harness, action),
        approval: await begin('approve'),
        rejection: await begin('reject'),
      };
    });

    expect(result.held).toMatchObject({
      kind: 'read',
      value: { approval: 'emergency_stop', outcomes: ['reject'] },
    });
    expect(result.unread).toMatchObject({
      kind: 'read',
      value: { approval: 'unavailable', outcomes: ['reject'] },
    });
    expect(result.approval).toEqual({ kind: 'unavailable' });
    expect(result.rejection).toMatchObject({ kind: 'begun' });
  });

  it('decides nothing on a confirmed approval once it cannot be read whether a stop holds the action, and still records a rejection', async () => {
    const result = await withHarness(async (harness) => {
      await harness.settings(approveUpTo('1000'));
      await enrolPasskey(harness);
      await run(
        harness.decisions.stopFromPhone({ channelId: harness.channelId, stopId: stopId() }),
      );
      await resumeEverything(harness);
      const action = await harness.propose('unreadable');
      const approval = await openDecision(harness, { action, outcome: 'approve' });
      await damageStops(harness);
      const approved = await confirm(harness, { ...approval });
      const undecided = {
        action: await actionOf(harness, action),
        decision: await decisionOf(harness, action),
      };
      return { approved, undecided, rejected: await rejectWithoutPasskey(harness, { action }) };
    });

    expect(result.approved).toEqual({ kind: 'unavailable' });
    expect(result.undecided.action.record.state).toBe('awaiting_approval');
    expect(result.undecided.decision).toBeNull();
    expect(result.rejected.decided).toMatchObject({ kind: 'decided', outcome: 'rejected' });
  });

  it('answers a phone, rather than dropping it, when a late decision cannot end its expired plan', async () => {
    const begun = await withHarness(async (harness) => {
      const action = await harness.propose('expired');
      await expireBeyondReading(harness, action);
      return run(
        harness.decisions.beginDecision({
          channelId: harness.channelId,
          actionId: action.record.id,
          outcome: 'reject',
        }),
      );
    });

    expect(begun).toEqual({ kind: 'unavailable' });
  });
});

const pushEndpoint = 'https://fcm.googleapis.com/fcm/send/phone-subscription-1';

const pushReceiver = () => {
  const agent = createECDH('prime256v1');
  agent.generateKeys();
  const auth = randomBytes(16);
  const receiverKey = agent.getPublicKey();
  return {
    subscription: (endpoint = pushEndpoint): PhonePushSubscription =>
      PhonePushSubscriptionSchema.parse({
        endpoint,
        p256dh: receiverKey.toString('base64url'),
        auth: auth.toString('base64url'),
      }),
    open: (body: string | Uint8Array | null): string => {
      if (!(body instanceof Uint8Array)) throw new Error('expected an encrypted body');
      const message = Buffer.from(body);
      const salt = message.subarray(0, 16);
      const keyLength = message.readUInt8(20);
      const senderKey = message.subarray(21, 21 + keyLength);
      const sealed = message.subarray(21 + keyLength);
      const keyMaterial = Buffer.from(
        hkdfSync(
          'sha256',
          agent.computeSecret(senderKey),
          auth,
          Buffer.concat([Buffer.from('WebPush: info\0'), receiverKey, senderKey]),
          32,
        ),
      );
      const derive = (info: string, length: number) =>
        Buffer.from(hkdfSync('sha256', keyMaterial, salt, Buffer.from(info), length));
      const decipher = createDecipheriv(
        'aes-128-gcm',
        derive('Content-Encoding: aes128gcm\0', 16),
        derive('Content-Encoding: nonce\0', 12),
      );
      decipher.setAuthTag(sealed.subarray(sealed.length - 16));
      const padded = Buffer.concat([
        decipher.update(sealed.subarray(0, sealed.length - 16)),
        decipher.final(),
      ]);
      if (padded.at(-1) !== 0x02) throw new Error('expected the last-record delimiter');
      return padded.subarray(0, -1).toString('utf8');
    },
  };
};

const pushService = (statuses: readonly number[] = [201]) => {
  const sent: ProviderHttpRequest[] = [];
  const transport: ProviderHttpTransport = {
    send: (request) =>
      Effect.sync(() => {
        sent.push(request);
        return { status: statuses[sent.length - 1] ?? 201, headers: {}, body: '' };
      }),
  };
  return { sent, transport };
};

const vapidOf = (request: ProviderHttpRequest) => {
  const header = request.headers.authorization ?? '';
  const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=([A-Za-z0-9_-]+)$/u.exec(header);
  if (match === null) throw new Error(`expected a VAPID authorization, got ${header}`);
  const [, head = '', claims = '', signature = '', key = ''] = match;
  return {
    header: z
      .strictObject({ typ: z.string(), alg: z.string() })
      .parse(JSON.parse(Buffer.from(head, 'base64url').toString('utf8'))),
    claims: z
      .strictObject({ aud: z.string(), exp: z.number(), sub: z.string() })
      .parse(JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'))),
    key: Buffer.from(key, 'base64url'),
    verifies: async (): Promise<boolean> =>
      crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        await crypto.subtle.importKey(
          'raw',
          Buffer.from(key, 'base64url'),
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify'],
        ),
        Buffer.from(signature, 'base64url'),
        new TextEncoder().encode(`${head}.${claims}`),
      ),
  };
};

const withPush = <A>(
  statuses: readonly number[],
  test: (input: {
    readonly harness: Harness;
    readonly service: ReturnType<typeof pushService>;
    readonly push: PhonePush;
    readonly start: (overrides?: Partial<PhonePushDependencies>) => PhonePush;
    readonly key: WebPushKey;
    readonly turn: (subscription: PhonePushSubscription | null) => Promise<unknown>;
  }) => Promise<A>,
): Promise<A> =>
  withHarness(async (harness) => {
    const service = pushService(statuses);
    const custody = createProtectedSecretCustodyResource(memoryStore(new Map<string, string>()));
    const key = await run(custody.webPushKey());
    const start = (overrides: Partial<PhonePushDependencies> = {}): PhonePush =>
      makePhonePush({
        programs: harness.phones,
        transport: service.transport,
        loadKey: () => custody.webPushKey(),
        now: () => harness.financial.readings.wallClockMilliseconds,
        logWarning: () => {},
        ...overrides,
      });
    return test({
      harness,
      service,
      key,
      start,
      push: start(),
      turn: async (subscription) => {
        await harness.advance(1_000);
        const turned = await run(
          harness.phones.setNotifications({ channelId: harness.channelId, push: subscription }),
        );
        await harness.advance(1_000);
        return turned;
      },
    });
  });

describe('pushing to a paired phone when a proposal starts waiting', () => {
  it('sends nothing before the phone turns notifications on, nor for a proposal that already waited when it did', async () => {
    const receiver = pushReceiver();
    const sent = await withPush([], async ({ harness, service, push, turn }) => {
      await harness.propose('before');
      await run(push.pass);
      const beforeTurningOn = service.sent.length;
      await turn(receiver.subscription());
      await run(push.pass);
      await run(push.pass);
      return { beforeTurningOn, afterTurningOn: service.sent.length };
    });

    expect(sent).toEqual({ beforeTurningOn: 0, afterTurningOn: 0 });
  });

  it("sends one push only to the subscription's endpoint, holding the fixed text and no proposal data", async () => {
    const receiver = pushReceiver();
    const result = await withPush([], async ({ harness, service, push, turn }) => {
      await turn(receiver.subscription());
      await run(push.pass);
      const action = await harness.propose('waiting');
      await run(push.pass);
      await run(push.pass);
      const [request] = service.sent;
      if (request === undefined) throw new Error('expected a push');
      return {
        count: service.sent.length,
        request,
        text: receiver.open(request.body),
        actionId: action.record.id,
      };
    });

    expect(result.count).toBe(1);
    expect(result.request).toMatchObject({
      destination: { kind: 'web_push', host: 'fcm.googleapis.com' },
      method: 'POST',
      path: '/fcm/send/phone-subscription-1',
      query: [],
      credential: { kind: 'caller_signed' },
      headers: matching.objectContaining({
        'content-encoding': 'aes128gcm',
        ttl: matching.stringMatching(/^[1-9][0-9]*$/u),
      }),
    });
    expect(result.text).toBe(PROPOSAL_WAITING_PUSH_TEXT);
    expect(result.text).not.toContain(result.actionId);
    expect(result.text).not.toContain('VTK');
  });

  it("signs each push with Stendar's key for the push service's origin, naming the relay page's origin as its contact", async () => {
    const receiver = pushReceiver();
    const result = await withPush([], async ({ harness, service, push, key, turn }) => {
      await turn(receiver.subscription());
      await run(push.pass);
      await harness.propose('signed');
      await run(push.pass);
      const [request] = service.sent;
      if (request === undefined) throw new Error('expected a push');
      const vapid = vapidOf(request);
      return {
        vapid,
        verifies: await vapid.verifies(),
        key: Buffer.from(key.publicKey),
        now: Math.floor(harness.financial.readings.wallClockMilliseconds / 1_000),
      };
    });

    expect(result.vapid.header).toEqual({ typ: 'JWT', alg: 'ES256' });
    expect(result.vapid.claims).toMatchObject({
      aud: 'https://fcm.googleapis.com',
      sub: pageOrigin,
    });
    expect(result.vapid.claims.exp).toBeGreaterThan(result.now);
    expect(result.vapid.claims.exp).toBeLessThanOrEqual(result.now + 86_400);
    expect(result.vapid.key.equals(result.key)).toBe(true);
    expect(result.verifies).toBe(true);
  });

  it('sends nothing after the phone turns notifications off', async () => {
    const receiver = pushReceiver();
    const sent = await withPush([], async ({ harness, service, push, turn }) => {
      await turn(receiver.subscription());
      await run(push.pass);
      await turn(null);
      await harness.propose('off');
      await run(push.pass);
      await run(push.pass);
      return service.sent.length;
    });

    expect(sent).toBe(0);
  });

  it('sends nothing after the phone is revoked, and revoking deletes the subscription', async () => {
    const receiver = pushReceiver();
    const result = await withPush([], async ({ harness, service, push, turn }) => {
      await turn(receiver.subscription());
      await run(push.pass);
      await run(
        harness.phones.revokePhone({ humanId: enrolledHuman, channelId: harness.channelId }),
      );
      await harness.propose('revoked');
      await run(push.pass);
      return {
        sent: service.sent.length,
        stored: await harness.financial.query(
          'SELECT state, push_endpoint, push_p256dh, push_auth, push_enabled_at FROM stendar_authority_messaging_channels WHERE channel_id = ?',
          [harness.channelId],
        ),
      };
    });

    expect(result.sent).toBe(0);
    expect(result.stored).toEqual([
      {
        state: 'disconnected',
        push_endpoint: null,
        push_p256dh: null,
        push_auth: null,
        push_enabled_at: null,
      },
    ]);
  });

  it('audits turning notifications on and off with the push service, never the endpoint', async () => {
    const receiver = pushReceiver();
    const audits = await withPush([], async ({ harness, turn }) => {
      await turn(receiver.subscription());
      await turn(receiver.subscription());
      await turn(null);
      return {
        on: await auditRows(harness, 'messaging.paired-phone.notifications-on'),
        off: await auditRows(harness, 'messaging.paired-phone.notifications-off'),
        channelId: harness.channelId,
      };
    });

    expect(audits.on.map((row) => evidenceOf(row.evidence_json))).toEqual([
      matching.objectContaining({
        channelId: audits.channelId,
        channelKind: 'paired-phone',
        pushService: 'fcm.googleapis.com',
      }),
    ]);
    expect(audits.off.map((row) => evidenceOf(row.evidence_json))).toEqual([
      matching.objectContaining({
        channelId: audits.channelId,
        channelKind: 'paired-phone',
        reason: 'phone',
      }),
    ]);
    expect(JSON.stringify([...audits.on, ...audits.off])).not.toContain('phone-subscription-1');
  });

  it('deletes the subscription when the push service says it is gone, and audits why', async () => {
    const receiver = pushReceiver();
    const result = await withPush([410], async ({ harness, service, push, turn }) => {
      await turn(receiver.subscription());
      await run(push.pass);
      await harness.propose('gone');
      await run(push.pass);
      await harness.propose('after-gone');
      await run(push.pass);
      return {
        sent: service.sent.length,
        notifications: await run(
          harness.phones.readNotifications({ channelId: harness.channelId }),
        ),
        off: (await auditRows(harness, 'messaging.paired-phone.notifications-off')).map((row) => ({
          actor: row.actor_id,
          evidence: evidenceOf(row.evidence_json),
        })),
      };
    });

    expect(result.sent).toBe(1);
    expect(result.notifications).toEqual({ kind: 'read', value: { enabled: false } });
    expect(result.off).toEqual([
      {
        actor: null,
        evidence: matching.objectContaining({ reason: 'push_service_refused' }),
      },
    ]);
  });

  it('waits before trying a failed push again instead of sending on every pass', async () => {
    const receiver = pushReceiver();
    const sent = await withPush([503, 201], async ({ harness, service, push, turn }) => {
      await turn(receiver.subscription());
      await run(push.pass);
      await harness.propose('retry');
      await run(push.pass);
      await run(push.pass);
      const beforeTheWait = service.sent.length;
      await harness.advance(PHONE_PUSH_RETRY_BASE_MILLISECONDS);
      await run(push.pass);
      await run(push.pass);
      return { beforeTheWait, afterTheWait: service.sent.length };
    });

    expect(sent).toEqual({ beforeTheWait: 1, afterTheWait: 2 });
  });
  it('keeps the subscription and tries again later when the push service refuses the sender rather than the subscription', async () => {
    const receiver = pushReceiver();
    const result = await withPush([403, 201], async ({ harness, service, push, turn }) => {
      await turn(receiver.subscription());
      await run(push.pass);
      await harness.propose('refused-sender');
      await run(push.pass);
      const notifications = await run(
        harness.phones.readNotifications({ channelId: harness.channelId }),
      );
      await harness.advance(PHONE_PUSH_RETRY_BASE_MILLISECONDS);
      await run(push.pass);
      return { notifications, sent: service.sent.length };
    });

    expect(result).toEqual({ notifications: { kind: 'read', value: { enabled: true } }, sent: 2 });
  });

  it('sends a push that waited for its retry once Stendar starts again, rather than losing it', async () => {
    const receiver = pushReceiver();
    const sent = await withPush([503, 201], async ({ harness, service, push, start, turn }) => {
      await turn(receiver.subscription());
      await run(push.pass);
      await harness.propose('before-restart');
      await run(push.pass);
      const restarted = start();
      await run(restarted.pass);
      await run(restarted.pass);
      return service.sent.length;
    });

    expect(sent).toBe(2);
  });

  it('pauses pushes while the relay is off and resumes them for the same subscription once it is back on', async () => {
    const receiver = pushReceiver();
    const result = await withPush([], async ({ harness, service, push, turn }) => {
      await turn(receiver.subscription());
      await run(push.pass);
      await run(harness.phones.disableRelay({ humanId: enrolledHuman }));
      await harness.propose('relay-off');
      await run(push.pass);
      const whileOff = service.sent.length;
      await run(
        harness.phones.enableRelay({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: enrolledHuman,
          endpoint: relayEndpoint,
          admission: base64url32(),
        }),
      );
      await run(push.pass);
      return {
        whileOff,
        afterOn: service.sent.length,
        notifications: await run(
          harness.phones.readNotifications({ channelId: harness.channelId }),
        ),
      };
    });

    expect(result).toEqual({
      whileOff: 0,
      afterOn: 1,
      notifications: { kind: 'read', value: { enabled: true } },
    });
  });

  it('sends a pending push to the subscription that replaced the one it failed on', async () => {
    const receiver = pushReceiver();
    const replaced = {
      ...receiver.subscription(),
      endpoint: 'https://fcm.googleapis.com/fcm/send/phone-subscription-2',
    };
    const paths = await withPush([503, 201], async ({ harness, service, push, turn }) => {
      await turn(receiver.subscription());
      await run(push.pass);
      await harness.propose('replaced');
      await run(push.pass);
      await turn(replaced);
      await run(push.pass);
      return service.sent.map((request) => request.path);
    });

    expect(paths).toEqual(['/fcm/send/phone-subscription-1', '/fcm/send/phone-subscription-2']);
  });

  it('waits out the retry delay before reading an unreadable push key again', async () => {
    const receiver = pushReceiver();
    const reads = await withPush([], async ({ harness, start, turn }) => {
      let attempts = 0;
      const push = start({
        loadKey: () =>
          Effect.suspend(() => {
            attempts += 1;
            return Effect.fail(
              new ResourceUnavailable({ resource: 'protected-secret-custody', cause: 'locked' }),
            );
          }),
      });
      await turn(receiver.subscription());
      await run(push.pass);
      await harness.propose('locked-key');
      await run(push.pass);
      await run(push.pass);
      const beforeTheWait = attempts;
      await harness.advance(PHONE_PUSH_RETRY_BASE_MILLISECONDS);
      await run(push.pass);
      return { beforeTheWait, afterTheWait: attempts };
    });

    expect(reads).toEqual({ beforeTheWait: 1, afterTheWait: 2 });
  });

  it('waits out the retry delay before pushing again to a refused subscription that Stendar could not delete', async () => {
    const receiver = pushReceiver();
    const sent = await withPush([410, 410], async ({ harness, service, start, turn }) => {
      const push = start({
        programs: {
          ...harness.phones,
          dropRefusedPush: () => Effect.fail(new StorageTransactionError({ kind: 'busy' })),
        },
      });
      await turn(receiver.subscription());
      await run(push.pass);
      await harness.propose('undeletable');
      await run(Effect.ignore(push.pass));
      await run(Effect.ignore(push.pass));
      const beforeTheWait = service.sent.length;
      await harness.advance(PHONE_PUSH_RETRY_BASE_MILLISECONDS);
      await run(Effect.ignore(push.pass));
      return { beforeTheWait, afterTheWait: service.sent.length };
    });

    expect(sent).toEqual({ beforeTheWait: 1, afterTheWait: 2 });
  });
});
