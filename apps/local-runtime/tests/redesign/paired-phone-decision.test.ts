import { createHash, randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readActionRow, type ActionRow } from '@stendar/control/actions/assembly';
import { readActiveProposalAssignment } from '@stendar/control/authority/proposals/assembly';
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
import { PhoneStopIdSchema, type PhoneStopId } from '@stendar/control/contracts/paired-phone';
import {
  NonHumanCredentialPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  makeEmergencyStop,
  type EmergencyStop,
} from '@stendar/control/coordination/emergency-stop';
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
} from '../../src/adapters/protected-secret-custody.js';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './coordination-financial-harness.js';
import {
  USER_PRESENT_FLAG,
  newPhoneAuthenticator,
  type PhoneAuthenticator,
} from './passkey-phone.js';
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

const recordTrustedCheckpoint = (financial: FinancialHarness): Promise<void> => {
  const { wallClockMilliseconds, monotonicMilliseconds } = financial.readings;
  return financial.execute(
    'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (singleton) DO UPDATE SET wall_clock_milliseconds = excluded.wall_clock_milliseconds, monotonic_milliseconds = excluded.monotonic_milliseconds, monotonic_epoch = excluded.monotonic_epoch, status = excluded.status, last_trusted_wall_clock_milliseconds = excluded.last_trusted_wall_clock_milliseconds',
    [
      wallClockMilliseconds,
      monotonicMilliseconds,
      financialEpoch,
      'trusted',
      wallClockMilliseconds,
    ],
  );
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
        humanId: enrolledHuman,
        endpoint: relayEndpoint,
        admission: base64url32(),
      }),
    );
    if (enabled.kind !== 'enabled') throw new Error(`expected the relay on ${enabled.kind}`);
    const paired = await run(
      phones.storePairedPhone({
        humanId: enrolledHuman,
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
        stop: makeEmergencyStop(dependencies),
      }),
      stop: makeEmergencyStop(dependencies),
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
    const row = readActionRow(context, access, action.record.id);
    const assignment = readActiveProposalAssignment(context, {
      access,
      actionId: action.record.id,
    });
    if (row === null || assignment === null) return 'no_proposal' as const;
    const proposal = { action: row, assignment };
    const precondition = proposalDecisionPreconditions(context, {
      dependencies,
      proposal,
      humanId: enrolledHuman,
      outcome,
      pinPolicyRevision: false,
      expected: {
        actionVersion: row.record.version,
        planDigest: row.record.planDigest,
        assignmentVersion: assignment.assignmentVersion,
      },
      nowMilliseconds: harness.financial.readings.wallClockMilliseconds,
    });
    if (precondition.kind !== 'ready') return precondition.kind;
    commitProposalDecision(context, {
      dependencies,
      appendAudit: financialAuditAppender({ resource, access }),
      proposal,
      plan: precondition.plan,
      outcome,
      approvalValidity: null,
      pinnedPolicyRevision: precondition.pinnedPolicyRevision,
      humanId: enrolledHuman,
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

const resumeEverything = (harness: Harness): Promise<void> =>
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
      appendAudit: () => undefined,
    });
    if (resumed.kind !== 'resumed') throw new Error(`expected a resume ${resumed.kind}`);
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

  it('stops again on a stop id the person already resumed, rather than replaying it', async () => {
    const result = await withHarness(async (harness) => {
      const repeated = stopId();
      const request = { channelId: harness.channelId, stopId: repeated };
      await harness.propose('before-resume');
      const first = await run(harness.decisions.stopFromPhone(request));
      await resumeEverything(harness);
      const waiting = await harness.propose('after-resume');

      const again = await run(harness.decisions.stopFromPhone(request));

      return {
        first,
        again,
        waiting: await actionOf(harness, waiting),
        events: await harness.financial.query(
          'SELECT event FROM stendar_authority_emergency_restrictions ORDER BY sequence',
        ),
      };
    });

    expect(result.first).toMatchObject({ kind: 'stopped' });
    expect(result.again).toEqual({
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
    const read = await run(
      harness.phones.readDecisionMaterial({
        channelId: harness.channelId,
        actionId: action.record.id,
      }),
    );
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
});
