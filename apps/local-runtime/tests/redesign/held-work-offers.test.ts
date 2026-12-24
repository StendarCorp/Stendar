import { createECDH, createHash, randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionRow } from '@stendar/control/actions/assembly';
import {
  AGENT_CARD_APPROVALS_PERSISTENCE_DEFINITIONS,
  APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
  CARD_APPROVAL_CAP_PERSISTENCE_DEFINITIONS,
  setAgentCardApprovals,
} from '@stendar/control/authority/approval-settings/assembly';
import { recordStopEvent } from '@stendar/control/authority/emergency/assembly';
import {
  MessagingChannelIdSchema,
  MessagingCredentialHandleSchema,
  MessagingDecisionSettingsSchema,
  PairedPhoneDeviceTokenHashSchema,
  PairedPhoneKeySchema,
  PairedPhoneNameSchema,
  RelayUrlSchema,
  TelegramChatIdSchema,
  TelegramUserIdSchema,
} from '@stendar/control/authority/messaging';
import {
  MESSAGING_PERSISTENCE_DEFINITIONS,
  PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS,
  RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
  advanceMessagingPollPosition,
  changeMessagingDecisionSettings,
  claimMessagingStartCode,
  confirmMessagingChannel,
  createMessagingChannel,
  readPairedPhoneChannel,
  readTelegramChannel,
} from '@stendar/control/authority/messaging/assembly';
import { ACTIONS_APPROVE_ON_CARD_SCOPE } from '@stendar/control/authority/proposals';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  createProposalAssignmentReader,
} from '@stendar/control/authority/proposals/assembly';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { PhonePushSubscriptionSchema } from '@stendar/control/contracts/paired-phone';
import { makeProposalCards } from '@stendar/control/coordination/card-decision';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import { makeMessagingDeliveryPrograms } from '@stendar/control/coordination/messaging-delivery';
import { makePairedPhonePrograms } from '@stendar/control/coordination/paired-phone';
import { makePairedPhoneDecisionPrograms } from '@stendar/control/coordination/paired-phone-decision';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  makeProposalDecision,
  proposalApprovalOf,
} from '@stendar/control/coordination/proposal-decision';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import { acquireHumanSessions } from '@stendar/control/identity/sessions/assembly';
import {
  createProtectedSecretCustodyResource,
  relayCredentialCustody,
} from '@stendar/control/resources/protected-secret-custody';
import { makePhonePush } from '../../src/composition/phone-push.js';
import {
  enrolledHuman,
  financialStart,
  recordTrustedCheckpoint,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import {
  acceptanceDependencies,
  agent,
  day,
  dependencies,
  human,
  installGlobalRoute,
  iso,
  propose,
  resume,
  selfScope,
} from '../../../../control/tests/support/emergency-stop-fixtures.js';
import { ownerGrant } from '../../../../control/tests/support/owner-decision.js';
import type { ProviderRequestDestination } from '@stendar/control/resources';
import type { PhoneRequestType } from '@stendar/paired-phone-protocol';
import {
  publishedOperation,
  publishedOperationIds,
} from '../fixtures/redesign/published-operations.js';
import { daemonLogs } from './daemon-logs.js';
import { newPhoneAuthenticator } from './passkey-phone.js';

afterEach(removeFinancialDatabases);

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const base64url32 = (): string => randomBytes(32).toString('base64url');
const pageOrigin = 'https://relay.example.test';
const approvals = MessagingDecisionSettingsSchema.parse({
  kind: 'approve_and_reject',
  cap: { kind: 'bounded', amount: '1000' },
});
const scopes = [...agent.scopes, ACTIONS_APPROVE_ON_CARD_SCOPE];

const holdWork = (financial: FinancialHarness) =>
  financial.write((context) =>
    recordStopEvent(context, {
      access: financial.access,
      scope: selfScope(agent.principalId),
      actor: { principalKind: 'agent', principalId: agent.principalId },
      authority: { kind: 'derived_self_stop' },
      idempotency: {
        workspaceId: 'default',
        operationContractDigest: 'f'.repeat(64),
        idempotencyKey: 'stop-1',
        callerRequestId: 'caller-stop-1',
      },
      recordedAt: iso(financial.readings.wallClockMilliseconds),
    }),
  );

const enableCards = async (financial: FinancialHarness) => {
  const { access } = financial;
  const credentialId = await financial.write((context) => {
    const issued = createCredentialOwner({ access, scopes }).issueCredential(context, {
      kind: 'agent',
      displayName: 'Trading agent',
      decidingHumanId: enrolledHuman,
      decisionReference: decisionReference('decision-agent'),
      scopes,
      issuedAt: iso(financialStart),
      expiresAt: iso(financialStart + day),
    });
    if (issued.kind !== 'issued') throw new Error(`expected a credential ${issued.kind}`);
    return issued.credential.id;
  });
  await financial.write((context) =>
    setAgentCardApprovals(context, {
      access,
      humanId: enrolledHuman,
      credentialId,
      request: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
      expectedVersion: 0,
      clock: { kind: 'trusted', nowMilliseconds: financialStart },
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
    }),
  );
  return NonHumanCredentialPrincipalContextSchema.parse({ ...agent, credentialId, scopes });
};

const connectTelegram = (financial: FinancialHarness) =>
  financial.write((context) => {
    const { access } = financial;
    const channelId = MessagingChannelIdSchema.parse(`mch_${'a'.repeat(32)}`);
    const chatId = TelegramChatIdSchema.parse(4_200_001);
    const platformUserId = TelegramUserIdSchema.parse(4_200_001);
    const startCodeHash = createHash('sha256').update('start').digest('hex');
    const recordedAt = iso(financialStart);
    createMessagingChannel(context, {
      access,
      channelId,
      humanId: enrolledHuman,
      bot: { botUserId: TelegramUserIdSchema.parse(7_000_001), botUsername: 'stendar_test_bot' },
      credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'a'.repeat(32)}`),
      startCodeHash,
      startCodeExpiresAt: iso(financialStart + 600_000),
      recordedAt,
    });
    claimMessagingStartCode(context, {
      access,
      channelId,
      startCodeHash,
      account: { platformUserId, chatId, displayName: 'Ada Lovelace' },
      nowMilliseconds: financialStart,
      recordedAt,
    });
    confirmMessagingChannel(context, {
      access,
      channelId,
      humanId: enrolledHuman,
      platformUserId,
      recordedAt,
    });
    advanceMessagingPollPosition(context, {
      access,
      channelId,
      lastUpdateId: null,
      polledAt: recordedAt,
    });
    const channel = readTelegramChannel(context, { access, channelId });
    if (channel === null) throw new Error('expected the Telegram channel');
    changeMessagingDecisionSettings(context, { access, channel, settings: approvals, recordedAt });
    return channelId;
  });

const secretCustody = () => {
  const values = new Map<string, string>();
  return createProtectedSecretCustodyResource({
    get: (reference) => Effect.sync(() => values.get(reference) ?? null),
    set: (reference, value) =>
      Effect.sync(() => {
        values.set(reference, value);
      }),
    remove: (reference) => Effect.sync(() => values.delete(reference)),
  });
};

const pairPhone = async (financial: FinancialHarness) => {
  const custody = secretCustody();
  const phones = makePairedPhonePrograms({
    ...dependencies(financial),
    custody: relayCredentialCustody(custody),
  });
  const decisions = makePairedPhoneDecisionPrograms({
    ...dependencies(financial),
    stop: makeEmergencyStop(dependencies(financial)),
  });
  await run(
    phones.enableRelay({
      grant: ownerGrant(enrolledHuman, 'fixture.grant'),
      humanId: enrolledHuman,
      endpoint: {
        kind: 'user-operated',
        url: RelayUrlSchema.parse('wss://relay.example.test/relay'),
      },
      admission: base64url32(),
    }),
  );
  const paired = await run(
    phones.storePairedPhone({
      humanId: enrolledHuman,
      grant: ownerGrant(enrolledHuman, 'relay.pairing.start'),
      name: PairedPhoneNameSchema.parse('Phone'),
      phoneKey: PairedPhoneKeySchema.parse(base64url32()),
      deviceTokenHash: PairedPhoneDeviceTokenHashSchema.parse(base64url32()),
      runtimeToken: base64url32(),
    }),
  );
  if (paired.kind !== 'paired') throw new Error(`expected a paired phone ${paired.kind}`);
  const { channelId } = paired.channel;
  const registration = await run(decisions.beginPasskeyRegistration({ channelId }));
  if (registration.kind !== 'begun') throw new Error(`expected a challenge ${registration.kind}`);
  await run(
    decisions.registerPasskey({
      channelId,
      challengeId: registration.challenge.challengeId,
      registration: await (await newPhoneAuthenticator()).registration({
        challenge: registration.challenge.challenge,
        origin: pageOrigin,
        relyingPartyId: new URL(pageOrigin).hostname,
      }),
    }),
  );
  await financial.write((context) => {
    const channel = readPairedPhoneChannel(context, { access: financial.access, channelId });
    if (channel === null) throw new Error('expected the paired phone');
    changeMessagingDecisionSettings(context, {
      access: financial.access,
      channel,
      settings: approvals,
      recordedAt: iso(financialStart),
    });
  });
  await run(
    phones.setNotifications({
      channelId,
      push: newSubscription(),
    }),
  );
  return { channelId, phones, decisions, custody };
};

const newSubscription = () => {
  const receiver = createECDH('prime256v1');
  receiver.generateKeys();
  return PhonePushSubscriptionSchema.parse({
    endpoint: 'https://fcm.googleapis.com/fcm/send/phone-1',
    p256dh: receiver.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  });
};

const prepare = async (financial: FinancialHarness) => {
  await financial.write((context) => {
    for (const { createStatement } of [
      ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
      ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
      ...CARD_APPROVAL_CAP_PERSISTENCE_DEFINITIONS,
      ...MESSAGING_PERSISTENCE_DEFINITIONS,
      ...PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS,
      ...RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
    ]) {
      financial.access.execute(context, createStatement);
    }
    for (const { statements } of AGENT_CARD_APPROVALS_PERSISTENCE_DEFINITIONS) {
      for (const statement of statements) financial.access.execute(context, statement);
    }
  });
  await installGlobalRoute(financial);
  await recordTrustedCheckpoint(financial);
  const proposer = await enableCards(financial);
  const telegram = await connectTelegram(financial);
  const phone = await pairPhone(financial);
  financial.readings.wallClockMilliseconds += 1_000;
  financial.readings.monotonicMilliseconds += 1_000;
  await recordTrustedCheckpoint(financial);
  return { financial, proposer, telegram, phone };
};

type Prepared = Awaited<ReturnType<typeof prepare>>;

const deliveriesOf = ({ financial }: Prepared) =>
  makeMessagingDeliveryPrograms({
    ...dependencies(financial),
    runtimeInstanceId: 'runtime-1',
    showsEveryTermsLine: () => true,
  });

const phonePushOf = (
  { financial, phone }: Prepared,
  beforeSending: () => Promise<unknown> = async () => undefined,
) => {
  const sent: unknown[] = [];
  const { pass } = makePhonePush({
    programs: phone.phones,
    transport: {
      send: (request) =>
        Effect.sync(() => {
          sent.push(request);
          return { status: 201, headers: {}, body: '' };
        }),
    },
    loadKey: () =>
      Effect.andThen(
        Effect.promise(() => beforeSending()),
        phone.custody.webPushKey(),
      ),
    now: () => financial.readings.wallClockMilliseconds,
    logWarning: () => undefined,
  });
  return { sent, pass };
};

interface Offer<Name extends string = string> {
  readonly name: Name;
  readonly isMade: (prepared: Prepared, action: ActionRow) => Promise<boolean>;
}

const offers = [
  {
    name: 'an approval card',
    isMade: async ({ financial, proposer }, action) => {
      const cards = makeProposalCards(dependencies(financial));
      const read = await run(
        cards.readProposalCard({ principal: proposer, actionId: action.record.id }),
      );
      return read.kind === 'asking';
    },
  },
  {
    name: 'the buttons of a new Telegram message',
    isMade: async (prepared) =>
      (await run(deliveriesOf(prepared).deliveryWork())).some(
        (work) => work.kind === 'send' && work.offer.kind === 'approve_and_reject',
      ),
  },
  {
    name: 'the buttons of a Telegram message that was already prepared',
    isMade: async (prepared, action) => {
      const issued = await run(
        deliveriesOf(prepared).issueReferences({
          channelId: prepared.telegram,
          subject: { actionId: action.record.id, assignmentVersion: 1 },
          outcomes: ['approve', 'reject'],
        }),
      );
      return issued.kind === 'issued';
    },
  },
  {
    name: 'a notification on a paired phone',
    isMade: async (prepared) => {
      const { sent, pass } = phonePushOf(prepared);
      await run(pass);
      return sent.length > 0;
    },
  },
  {
    name: 'the buttons on a paired phone',
    isMade: async ({ phone }, action) => {
      const read = await run(
        phone.phones.readDecisionMaterial({
          channelId: phone.channelId,
          actionId: action.record.id,
        }),
      );
      return read.kind === 'read' && read.value.outcomes.includes('approve');
    },
  },
  {
    name: 'the confirmation on a paired phone',
    isMade: async ({ phone }, action) => {
      const begun = await run(
        phone.decisions.beginDecision({
          channelId: phone.channelId,
          actionId: action.record.id,
          outcome: 'approve',
        }),
      );
      return begun.kind === 'begun';
    },
  },
  {
    name: 'the first step at the terminal',
    isMade: async ({ financial }, action) => {
      const begun = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const sessions = yield* acquireHumanSessions({
              ...dependencies(financial),
              verifyPassphrase: () => Effect.die(new Error('nobody signs in here')),
              admissionEpoch: { epoch: 1, instanceId: 'runtime-1' },
              permittedScopes: [],
              appendAudit: () => undefined,
            });
            return yield* makeProposalDecision({
              ...dependencies(financial),
              sessions,
            }).beginProposalDecision({
              principal: human,
              actionId: action.record.id,
              outcome: 'approved_once',
              sessionId: human.sessionId,
              proof: {
                runtimeInstanceId: 'runtime-1',
                sessionId: human.sessionId,
                use: { kind: 'method', methodId: 'begin' },
                payloadDigest: 'a'.repeat(64),
                requestId: 'request-1',
                clientTimestamp: iso(financialStart),
                signature: new Uint8Array(64),
              },
            });
          }),
        ),
      );
      return begun.kind === 'authentication_required';
    },
  },
  {
    name: "the answer to an agent's repeated proposal",
    isMade: async ({ financial, proposer }, action) => {
      const repeated = await run(
        makeProposalAcceptance(acceptanceDependencies(financial)).acceptProposal({
          principal: proposer,
          body: {
            planId: action.record.planId,
            planDigest: action.record.planDigest,
            idempotencyKey: `repeat-${randomBytes(4).toString('hex')}`,
            callerRequestId: 'caller-repeat',
            explanation: null,
            operationContractDigest: 'e'.repeat(64),
          },
        }),
      );
      return repeated.kind === 'accepted' && repeated.action.blocker === null;
    },
  },
  {
    name: "the terminal's review of waiting proposals",
    isMade: async ({ financial }, action) => {
      const listed = await run(
        createProposalAssignmentReader({
          resource: financial.resource,
          access: financial.access,
          now: () => financial.readings.wallClockMilliseconds,
          approvalOf: proposalApprovalOf({ access: financial.access }),
        }).list({ humanId: enrolledHuman, cursor: null, limit: 10 }),
      );
      if (listed.kind !== 'listed') throw new Error(`expected a list ${listed.kind}`);
      const [proposal] = listed.proposals;
      expect(proposal?.actionId).toBe(action.record.id);
      return proposal?.approval === 'offered';
    },
  },
] as const satisfies readonly Offer[];

type OfferName = (typeof offers)[number]['name'];
type Ruling = { readonly offers: readonly OfferName[] } | { readonly offersNothing: string };

const phoneRequests: Readonly<Record<PhoneRequestType, Ruling>> = {
  'begin-decision': { offers: ['the confirmation on a paired phone'] },
  'read-decision-material': { offers: ['the buttons on a paired phone'] },
  'list-waiting-proposals': { offersNothing: 'names what waits, and held work can be rejected' },
  decide: { offersNothing: 'answers the confirmation' },
  'list-recent-decisions': { offersNothing: 'names what was decided' },
  'emergency-stop': { offersNothing: 'stops work' },
  'register-passkey': { offersNothing: 'registers a key' },
  'begin-passkey-registration': { offersNothing: 'registers a key' },
  'read-notifications': { offersNothing: 'reads a setting' },
  'turn-on-notifications': { offersNothing: 'changes a setting' },
  'turn-off-notifications': { offersNothing: 'changes a setting' },
};

const senders: Readonly<Record<ProviderRequestDestination['kind'], Ruling>> = {
  telegram: {
    offers: [
      'the buttons of a new Telegram message',
      'the buttons of a Telegram message that was already prepared',
    ],
  },
  web_push: { offers: ['a notification on a paired phone'] },
  connector_rail: { offersNothing: 'reaches a provider, never a person' },
};

const recordsAnAction = { offersNothing: 'shows a record, and names no way to decide' };
const answersAnOffer = { offersNothing: 'answers an offer that was made before' };

const operationsOnActions: Readonly<Record<string, Ruling>> = {
  'action.propose': { offers: ["the answer to an agent's repeated proposal"] },
  'authority.proposal-card.read': { offers: ['an approval card'] },
  'authority.proposal-decision.begin': { offers: ['the first step at the terminal'] },
  'authority.proposal-assignments.list': {
    offers: ["the terminal's review of waiting proposals"],
  },
  'authority.proposal-card.answer': answersAnOffer,
  'authority.proposal-decision.approve': answersAnOffer,
  'authority.proposal-decision.decline': answersAnOffer,
  'authority.proposal-routing.retry': {
    offersNothing: 'assigns a human, and the offer goes out by the senders',
  },
  'authority.emergency.stop': { offersNothing: 'names what it stopped' },
  'action.cancel': recordsAnAction,
  'action.list': recordsAnAction,
  'action.read': recordsAnAction,
  'action.withdraw': recordsAnAction,
  'authority.standing-authorization.list': recordsAnAction,
  'books.acquisitions.list': recordsAnAction,
  'books.fees.list': recordsAnAction,
  'books.fills.list': recordsAnAction,
  'books.orders.list': recordsAnAction,
  'connections.disconnect': recordsAnAction,
};

const namesAnAction = (operationId: string): boolean =>
  JSON.stringify(publishedOperation(operationId).artifact).includes('^act_');

const damageStops = async (financial: FinancialHarness): Promise<void> => {
  for (const statement of [
    'PRAGMA ignore_check_constraints = ON',
    'DROP TRIGGER stendar_authority_emergency_standings_follows_records',
    "UPDATE stendar_authority_emergency_standings SET stop_number = 'none'",
  ]) {
    await financial.execute(statement);
  }
};

describe('every place that offers a decision', () => {
  it.each(offers)(
    'offers an approval of waiting work, and none once a stop holds it, nor after the stop is lifted, in $name',
    async ({ isMade }) => {
      await withFinancialDatabase(async (financial) => {
        const prepared = await prepare(financial);
        const action = await propose(financial, prepared.proposer, 'proposal-1');

        expect(await isMade(prepared, action)).toBe(true);
        await holdWork(financial);
        expect(await isMade(prepared, action)).toBe(false);
        await seedAgentInWorkspace(financial, agent.principalId, 'default');
        await resume(financial, selfScope(agent.principalId), 'lift');
        expect(await isMade(prepared, action)).toBe(false);
      });
    },
  );

  it.each(offers)(
    'offers no approval while it cannot be read whether a stop holds the work, in $name',
    async ({ isMade }) => {
      await withFinancialDatabase(async (financial) => {
        const prepared = await prepare(financial);
        const action = await propose(financial, prepared.proposer, 'proposal-1');
        await holdWork(financial);
        await damageStops(financial);

        const [asked] = await Promise.allSettled([isMade(prepared, action)]);

        expect(asked).not.toMatchObject({ value: true });
      });
    },
  );

  it('sends no notification that was prepared before the stop', async () => {
    await withFinancialDatabase(async (financial) => {
      const prepared = await prepare(financial);
      await propose(financial, prepared.proposer, 'proposal-1');

      const { sent, pass } = phonePushOf(prepared, () => holdWork(financial));
      await run(pass);

      expect(sent).toEqual([]);
    });
  });

  const renamedKey = (table: string, column: string, from: string, to: string): string =>
    `UPDATE ${table} SET ${column} = replace(${column}, '"${from}":', '"${to}":')`;
  const damaged = {
    plan: renamedKey('stendar_actions_plans', 'effect_facts_json', 'bindingId', 'unknown'),
    terms: renamedKey(
      'stendar_authority_proposal_assignments',
      'material_json',
      'title',
      'unknown',
    ),
  };
  const repairedPlan = renamedKey(
    'stendar_actions_plans',
    'effect_facts_json',
    'unknown',
    'bindingId',
  );
  const unreadableLine = (action: ActionRow) => ({
    level: 'warn',
    message: 'a phone gets no notification of a proposal, because what it needs cannot be read',
    context: { actionId: action.record.id },
  });

  it.each([
    { what: 'its plan', damage: damaged.plan },
    { what: 'its terms', damage: damaged.terms },
  ])(
    'says once in the daemon log that a phone gets no notification of a proposal, because $what cannot be read, and still sends the one of another',
    async ({ damage }) => {
      await withFinancialDatabase(async (financial) => {
        const prepared = await prepare(financial);
        const unread = await propose(financial, prepared.proposer, 'proposal-1');
        await financial.execute(damage);
        const { sent, pass } = phonePushOf(prepared);
        const logs = daemonLogs();

        await run(Effect.provide(pass, logs.layer));
        expect(sent).toEqual([]);
        await propose(financial, prepared.proposer, 'proposal-2');
        await run(Effect.provide(pass, logs.layer));

        expect(sent).toHaveLength(1);
        expect(logs.entries).toMatchObject([unreadableLine(unread)]);
      });
    },
  );

  it('sends no second notification of a proposal that could not be read for a while', async () => {
    await withFinancialDatabase(async (financial) => {
      const prepared = await prepare(financial);
      const action = await propose(financial, prepared.proposer, 'proposal-1');
      const { sent, pass } = phonePushOf(prepared);
      const logs = daemonLogs();
      await run(Effect.provide(pass, logs.layer));

      for (const statement of [damaged.plan, repairedPlan, damaged.plan, repairedPlan]) {
        await financial.execute(statement);
        await run(Effect.provide(pass, logs.layer));
      }

      expect(sent).toHaveLength(1);
      expect(logs.entries).toMatchObject([unreadableLine(action)]);
    });
  });

  it('sends no notification of a proposal that waited before the phone turned them on, also when it could not be read then', async () => {
    await withFinancialDatabase(async (financial) => {
      const prepared = await prepare(financial);
      await propose(financial, prepared.proposer, 'proposal-1');
      financial.readings.wallClockMilliseconds += 1_000;
      financial.readings.monotonicMilliseconds += 1_000;
      await recordTrustedCheckpoint(financial);
      const { channelId, phones } = prepared.phone;
      await run(phones.setNotifications({ channelId, push: null }));
      await run(phones.setNotifications({ channelId, push: newSubscription() }));
      const { sent, pass } = phonePushOf(prepared);

      await financial.execute(damaged.plan);
      await run(pass);
      await financial.execute(repairedPlan);
      await run(pass);
      expect(sent).toEqual([]);
      await propose(financial, prepared.proposer, 'proposal-2');
      await run(pass);

      expect(sent).toHaveLength(1);
    });
  });

  it('is one that an operation, a phone request or a sender makes, each of which has a ruling', () => {
    const rulings = [operationsOnActions, phoneRequests, senders].flatMap((ruled) =>
      Object.values(ruled),
    );

    expect(Object.keys(operationsOnActions).toSorted()).toEqual(
      publishedOperationIds.filter(namesAnAction).toSorted(),
    );
    expect(new Set(rulings.flatMap((ruling) => ('offers' in ruling ? ruling.offers : [])))).toEqual(
      new Set(offers.map(({ name }) => name)),
    );
  });
});
