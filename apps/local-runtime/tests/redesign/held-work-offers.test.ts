import { createECDH, createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { Cause, Effect, Exit, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionRow } from '@stendar/control/actions/assembly';
import {
  AGENT_CARD_APPROVALS_PERSISTENCE_DEFINITIONS,
  APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
  CARD_APPROVAL_CAP_PERSISTENCE_DEFINITIONS,
  setAgentCardApprovals,
} from '@stendar/control/authority/approval-settings/assembly';
import {
  ControlChangeProposalV2Schema,
  controlChangeDisclosureDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
} from '@stendar/control/authority/control-changes';
import { BUILT_IN_POLICY_REVISION } from '@stendar/control/authority/policy';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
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
import {
  ACTIONS_APPROVE_ON_CARD_SCOPE,
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
} from '@stendar/control/authority/proposals';
import { canonicalJsonBytes } from '@stendar/control/contracts';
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
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  sessionProofSigningBytes,
  type HumanSession,
} from '@stendar/control/identity/sessions/assembly';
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
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import { ownerGrant } from '../../../../control/tests/support/owner-decision.js';
import {
  StorageTransactionError,
  type ProviderRequestDestination,
} from '@stendar/control/resources';
import type { PhoneRequestType } from '@stendar/paired-phone-protocol';
import {
  publishedOperation,
  publishedOperationIds,
} from '../fixtures/redesign/published-operations.js';
import { matching } from '../../../../tests/matchers.js';
import { daemonLogs } from './daemon-logs.js';
import { newPhoneAuthenticator } from './passkey-phone.js';

afterEach(removeFinancialDatabases);

const settled = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    }),
);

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

const prepare = async (financial: FinancialHarness, logLayer: Layer.Layer<never> = Layer.empty) => {
  await financial.write((context) => {
    for (const { createStatement } of [
      AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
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
  await run(
    commitEnrolledPassphrase({
      resource: financial.resource,
      access: financial.access,
      derivation: {
        derive: () => Effect.succeed({ kind: 'derived', verifier: new Uint8Array(32) }),
      },
      humanId: enrolledHuman,
      secret: 'abcdefghijklmno',
    }),
  );
  await installGlobalRoute(financial);
  await recordTrustedCheckpoint(financial);
  const proposer = await enableCards(financial);
  const telegram = await connectTelegram(financial);
  const phone = await pairPhone(financial);
  financial.readings.wallClockMilliseconds += 1_000;
  financial.readings.monotonicMilliseconds += 1_000;
  await recordTrustedCheckpoint(financial);
  return {
    financial,
    proposer,
    telegram,
    phone,
    run: <A, E>(effect: Effect.Effect<A, E>) => run(Effect.provide(effect, logLayer)),
  };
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
  programs = phone.phones,
) => {
  const sent: unknown[] = [];
  const arrival = Promise.withResolvers<void>();
  const push = makePhonePush({
    programs,
    transport: {
      send: (request) =>
        Effect.sync(() => {
          sent.push(request);
          arrival.resolve();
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
  return { sent, arrived: arrival.promise, ...push };
};

const atTheTerminal = <A>(
  { financial, run }: Prepared,
  use: (terminal: {
    readonly programs: ReturnType<typeof makeProposalDecision>;
    readonly session: HumanSession;
    readonly signed: (bytes: Uint8Array) => Uint8Array;
  }) => Effect.Effect<A, unknown>,
): Promise<A> =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const sessions = yield* acquireHumanSessions({
          ...dependencies(financial),
          verifyPassphrase: () => Effect.succeed({ kind: 'verified', humanId: enrolledHuman }),
          admissionEpoch: { epoch: 1, instanceId: 'runtime-1' },
          permittedScopes: [],
          appendAudit: () => undefined,
        });
        const { privateKey, publicKey } = generateKeyPairSync('ed25519');
        const signed = (bytes: Uint8Array) =>
          new Uint8Array(sign(null, Buffer.from(bytes), privateKey));
        const begun = yield* sessions.beginAuthentication({
          humanId: enrolledHuman,
          clientPublicKey: new Uint8Array(
            publicKey.export({ format: 'der', type: 'spki' }).subarray(-32),
          ),
        });
        if (begun.kind !== 'challenge') throw new Error(`expected a challenge ${begun.kind}`);
        const authenticated = yield* sessions.completeAuthentication({
          challengeId: begun.challengeId,
          passphrase: 'verified by the port above',
          signature: signed(
            authenticationChallengeSigningBytes({
              challengeId: begun.challengeId,
              challenge: begun.challenge,
              humanId: enrolledHuman,
              admissionEpoch: 1,
              runtimeInstanceId: 'runtime-1',
            }),
          ),
        });
        if (authenticated.kind !== 'authenticated') {
          throw new Error(`expected a session ${authenticated.kind}`);
        }
        return yield* use({
          programs: makeProposalDecision({ ...dependencies(financial), sessions }),
          session: authenticated.session,
          signed,
        });
      }),
    ),
  );

const beginAtTheTerminal = async (prepared: Prepared, action: ActionRow) => {
  const { financial } = prepared;
  const [assignment] = await financial.query(
    "SELECT material_digest, assignment_version, decision_epoch, human_authority_epoch FROM stendar_authority_proposal_assignments WHERE action_id = ? AND status = 'active'",
    [action.record.id],
  );
  const payload = canonicalJsonBytes({
    materialVersions: proposalDecisionChallengeMaterial({
      actionId: action.record.id,
      actionVersion: action.record.version,
      planDigest: action.record.planDigest,
      materialDigest: String(assignment?.material_digest),
      assignmentVersion: Number(assignment?.assignment_version),
      decisionEpoch: Number(assignment?.decision_epoch),
      humanAuthorityEpoch: Number(assignment?.human_authority_epoch),
    }),
    operation: PROPOSAL_DECISION_DECIDE_OPERATION,
  });
  return atTheTerminal(prepared, ({ programs, session, signed }) => {
    const proof = {
      runtimeInstanceId: session.runtimeInstanceId,
      sessionId: session.sessionId,
      use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
      payloadDigest: createHash('sha256').update(payload).digest('hex'),
      requestId: 'request-1',
      clientTimestamp: iso(financial.readings.wallClockMilliseconds),
    };
    return programs.beginProposalDecision({
      principal: human,
      actionId: action.record.id,
      sessionId: session.sessionId,
      proof: { ...proof, signature: signed(sessionProofSigningBytes(proof)) },
    });
  });
};

interface Offer<Name extends string = string> {
  readonly name: Name;
  readonly answer: (prepared: Prepared, action: ActionRow) => Promise<unknown>;
  readonly waiting: unknown;
  readonly held: unknown;
  readonly unreadable: unknown;
  readonly terms:
    | ((prepared: Prepared, action: ActionRow) => Promise<unknown>)
    | { readonly shownBy: string };
}

const readCard = ({ financial, proposer, run }: Prepared, action: ActionRow) =>
  run(
    makeProposalCards(dependencies(financial)).readProposalCard({
      principal: proposer,
      actionId: action.record.id,
    }),
  );

const readOnThePhone = ({ phone, run }: Prepared, action: ActionRow) =>
  run(
    phone.phones.readDecisionMaterial({
      channelId: phone.channelId,
      actionId: action.record.id,
    }),
  );

const listAtTheTerminal = ({ financial, run }: Prepared) =>
  run(
    createProposalAssignmentReader({
      resource: financial.resource,
      access: financial.access,
      now: () => financial.readings.wallClockMilliseconds,
      approvalOf: proposalApprovalOf({ access: financial.access }),
    }).list({ humanId: enrolledHuman, cursor: null, limit: 10 }),
  );

const offers = [
  {
    name: 'an approval card',
    answer: async (prepared, action) => (await readCard(prepared, action)).kind,
    waiting: 'asking',
    held: 'not_asking',
    unreadable: 'unreadable',
    terms: readCard,
  },
  {
    name: 'the buttons of a new Telegram message',
    answer: async (prepared) =>
      (await prepared.run(deliveriesOf(prepared).deliveryWork())).map((work) =>
        work.kind === 'send' ? work.offer.kind : work.kind,
      ),
    waiting: ['approve_and_reject'],
    held: [],
    unreadable: ['none'],
    terms: (prepared) => prepared.run(deliveriesOf(prepared).deliveryWork()),
  },
  {
    name: 'the buttons of a Telegram message that was already prepared',
    answer: async (prepared, action) => {
      const { kind } = await prepared.run(
        deliveriesOf(prepared).issueReferences({
          channelId: prepared.telegram,
          subject: { actionId: action.record.id, assignmentVersion: 1 },
          outcomes: ['approve', 'reject'],
        }),
      );
      return kind;
    },
    waiting: 'issued',
    held: 'stale',
    unreadable: 'stale',
    terms: { shownBy: 'the message' },
  },
  {
    name: 'a notification on a paired phone',
    answer: async (prepared) => {
      const { sent, pass } = phonePushOf(prepared);
      await prepared.run(pass);
      return sent.length;
    },
    waiting: 1,
    held: 0,
    unreadable: 0,
    terms: { shownBy: 'the page that it opens' },
  },
  {
    name: 'the buttons on a paired phone',
    answer: async (prepared, action) => {
      const read = await readOnThePhone(prepared, action);
      if (read.kind !== 'read') return read.kind;
      const { approval, outcomes } = read.value;
      return { approval, outcomes };
    },
    waiting: { approval: 'offered', outcomes: ['approve', 'reject'] },
    held: { approval: 'emergency_stop', outcomes: ['reject'] },
    unreadable: { approval: 'unavailable', outcomes: ['reject'] },
    terms: readOnThePhone,
  },
  {
    name: 'the confirmation on a paired phone',
    answer: async ({ phone, run }, action) => {
      const { kind } = await run(
        phone.decisions.beginDecision({
          channelId: phone.channelId,
          actionId: action.record.id,
          outcome: 'approve',
        }),
      );
      return kind;
    },
    waiting: 'begun',
    held: 'emergency_stop',
    unreadable: 'unavailable',
    terms: { shownBy: 'the page with the buttons' },
  },
  {
    name: 'the first step at the terminal',
    answer: async (prepared, action) => {
      const begun = await beginAtTheTerminal(prepared, action);
      if (begun.kind !== 'begun') return begun.kind;
      if (begun.prompt === null) return 'the terms cannot be read';
      const { approval, allowedDecisions } = begun.prompt;
      return { approval, allowedDecisions };
    },
    waiting: {
      approval: 'offered',
      allowedDecisions: ['approved_once', 'changes_requested', 'rejected'],
    },
    held: { approval: 'emergency_stop', allowedDecisions: ['changes_requested', 'rejected'] },
    unreadable: { approval: 'unavailable', allowedDecisions: ['changes_requested', 'rejected'] },
    terms: beginAtTheTerminal,
  },
  {
    name: "the answer to an agent's repeated proposal",
    answer: async ({ financial, proposer, run }, action) => {
      const repeated = await run(
        makeProposalAcceptance(acceptanceDependencies(financial))
          .acceptProposal({
            principal: proposer,
            body: {
              planId: action.record.planId,
              planDigest: action.record.planDigest,
              idempotencyKey: `repeat-${randomBytes(4).toString('hex')}`,
              callerRequestId: 'caller-repeat',
              explanation: null,
              operationContractDigest: 'e'.repeat(64),
            },
          })
          .pipe(Effect.result),
      );
      if (repeated._tag === 'Failure') return repeated.failure.cause;
      const accepted = repeated.success;
      return accepted.kind === 'accepted' ? accepted.action.blocker : accepted.kind;
    },
    waiting: null,
    held: matching.objectContaining({ code: 'EMERGENCY_STOP' }),
    unreadable: matching.objectContaining({ _tag: 'EmergencyStoredFactError' }),
    terms: { shownBy: 'the approval card' },
  },
  {
    name: "the terminal's review of waiting proposals",
    answer: async (prepared, action) => {
      const listed = await listAtTheTerminal(prepared);
      if (listed.kind !== 'listed') return listed.kind;
      expect(listed.proposals.map(({ actionId }) => actionId)).toEqual([action.record.id]);
      return listed.proposals[0]?.approval;
    },
    waiting: 'offered',
    held: 'emergency_stop',
    unreadable: 'unavailable',
    terms: listAtTheTerminal,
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

const limitEveryOrder = (financial: FinancialHarness) =>
  financial.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_policy',
      expectedRevision: 1,
      document: {
        ...BUILT_IN_POLICY_REVISION.document,
        rules: [
          ...BUILT_IN_POLICY_REVISION.document.rules,
          {
            kind: 'rolling_budget',
            name: 'every-order',
            match: {
              effectTypes: { kind: 'any' },
              accounts: { kind: 'any' },
              instruments: { kind: 'any' },
              sides: { kind: 'any' },
              executionPostures: { kind: 'any' },
            },
            windowMilliseconds: 86_400_000,
            maximumNotional: '1000',
            onExceed: 'deny',
          },
        ],
      },
    });
    if (proposal.kind !== 'change_policy') throw new Error('expected a policy change');
    applyAcceptedPolicyChange(context, {
      access: financial.access,
      appendAudit: () => undefined,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${'9'.repeat(32)}`),
        requester: { kind: 'agent', id: 'agent-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'policy',
        proposal,
        revisionDigest: controlChangeRevisionDigest(proposal),
        disclosureDigest: controlChangeDisclosureDigest(proposal),
        expiresAt: iso(financialStart + 86_400_000),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: 'caller-policy',
        assignment: null,
      },
    });
  });

const damageAnAmount = async (financial: FinancialHarness) => {
  for (const statement of [
    'PRAGMA ignore_check_constraints = ON',
    "INSERT INTO stendar_authority_usage VALUES ('?', 'policy_rule', 'every-order', 1, '1', 1, 0, 'outcome', '?')",
    'PRAGMA ignore_check_constraints = OFF',
  ]) {
    await financial.execute(statement);
  }
};

const WAITS_AFTER_APPROVAL =
  'While an amount held or used under a limit cannot be read, this order waits even if you approve it. stendar doctor names the record.';

const showsItsTerms = (offers satisfies readonly Offer[]).flatMap(({ name, terms }) =>
  'shownBy' in terms ? [] : [{ name, terms }],
);

describe('every place that offers a decision', () => {
  it.each(showsItsTerms)(
    'says that the order waits after an approval while an amount under a limit cannot be read, in $name',
    async ({ terms }) => {
      await withFinancialDatabase(async (financial) => {
        const prepared = await prepare(financial);
        await limitEveryOrder(financial);
        const shown = async (key: string) => {
          const action = await propose(financial, prepared.proposer, key);
          return JSON.stringify(await terms(prepared, action));
        };

        expect(await shown('before-the-damage')).not.toContain(WAITS_AFTER_APPROVAL);
        await damageAnAmount(financial);
        expect(await shown('after-the-damage')).toContain(WAITS_AFTER_APPROVAL);
      });
    },
  );

  it.each(offers)(
    'offers an approval of waiting work, and says that a stop holds it, also after the stop is lifted, in $name',
    async ({ answer, waiting, held }) => {
      await withFinancialDatabase(async (financial) => {
        const prepared = await prepare(financial);
        const action = await propose(financial, prepared.proposer, 'proposal-1');

        expect(await answer(prepared, action)).toEqual(waiting);
        await holdWork(financial);
        expect(await answer(prepared, action)).toEqual(held);
        await seedAgentInWorkspace(financial, agent.principalId, 'default');
        await resume(financial, selfScope(agent.principalId), 'lift');
        expect(await answer(prepared, action)).toEqual(held);
      });
    },
  );

  it.each(offers)(
    'offers no approval, and fails in no other way, while it cannot be read whether a stop holds the work, in $name',
    async ({ answer, unreadable }) => {
      await withFinancialDatabase(async (financial) => {
        const prepared = await prepare(financial);
        const action = await propose(financial, prepared.proposer, 'proposal-1');
        await holdWork(financial);
        await damageStops(financial);

        expect(await answer(prepared, action)).toEqual(unreadable);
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
  const unreadableLine = (action: ActionRow, message: string) => ({
    level: 'warn',
    message,
    context: { actionId: action.record.id },
  });
  const damagedTerms =
    'what a proposal shows cannot be read, so no phone or message offers to decide it';
  const damagedStop =
    'whether an emergency stop holds an action cannot be read, so nothing offers to approve it and it does not start';
  const unreadablePlan =
    'the plan of an action cannot be read, so nothing offers to decide it and it does not start';

  it.each([
    { what: 'its plan', damage: damaged.plan, message: unreadablePlan },
    {
      what: 'its terms',
      damage: damaged.terms,
      message: damagedTerms,
    },
  ])(
    'says once in the daemon log that $what cannot be read, and still notifies the phone of another proposal',
    async ({ damage, message }) => {
      await withFinancialDatabase(async (financial) => {
        const prepared = await prepare(financial);
        const unread = await propose(financial, prepared.proposer, 'proposal-1');
        await financial.execute(damage);
        const { sent, pass } = phonePushOf(prepared);
        const logs = daemonLogs();
        financial.logTo(logs.layer);

        await run(Effect.provide(pass, logs.layer));
        expect(sent).toEqual([]);
        await propose(financial, prepared.proposer, 'proposal-2');
        await run(Effect.provide(pass, logs.layer));

        expect(sent).toHaveLength(1);
        expect(logs.entries).toMatchObject([unreadableLine(unread, message)]);
      });
    },
  );

  it('lists on a phone the waiting proposals that it can read and counts the others, and fails as a whole when the database does', async () => {
    await withFinancialDatabase(async (financial) => {
      const prepared = await prepare(financial);
      const withoutTerms = await propose(financial, prepared.proposer, 'proposal-1');
      const withoutAssignment = await propose(financial, prepared.proposer, 'proposal-2');
      const readable = await propose(financial, prepared.proposer, 'proposal-3');
      await financial.execute('PRAGMA ignore_check_constraints = ON');
      await financial.execute(`${damaged.terms} WHERE action_id = ?`, [withoutTerms.record.id]);
      await financial.execute(
        "UPDATE stendar_authority_proposal_assignments SET material_digest = 'damaged' WHERE action_id = ?",
        [withoutAssignment.record.id],
      );
      const { channelId, phones } = prepared.phone;
      const listed = () => run(Effect.exit(phones.listWaitingProposals({ channelId })));

      expect(await listed()).toMatchObject(
        Exit.succeed({
          kind: 'read',
          value: { proposals: [{ actionId: readable.record.id }], unreadable: 2 },
        }),
      );
      await financial.execute(
        'ALTER TABLE stendar_authority_proposal_assignments RENAME TO missing_assignments',
      );

      const failed = await listed();
      expect(Exit.isFailure(failed) && Cause.squash(failed.cause)).toBeInstanceOf(
        StorageTransactionError,
      );
    });
  });

  it('sends no second notification of a proposal that could not be read for a while, and names it once however often it is read in between', async () => {
    await withFinancialDatabase(async (financial) => {
      const prepared = await prepare(financial);
      const action = await propose(financial, prepared.proposer, 'proposal-1');
      const { sent, pass } = phonePushOf(prepared);
      const logs = daemonLogs();
      financial.logTo(logs.layer);
      await run(Effect.provide(pass, logs.layer));

      for (const statement of [damaged.plan, repairedPlan, damaged.plan, repairedPlan]) {
        await financial.execute(statement);
        await run(Effect.provide(pass, logs.layer));
      }

      expect(sent).toHaveLength(1);
      expect(logs.entries).toMatchObject([unreadableLine(action, unreadablePlan)]);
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

  it.each([
    {
      what: 'its plan',
      damage: (financial: FinancialHarness) => financial.execute(damaged.plan),
      loops: 'the Telegram loop and the phone loop',
      message: unreadablePlan,
    },
    {
      what: 'its terms',
      damage: (financial: FinancialHarness) => financial.execute(damaged.terms),
      loops: 'the phone loop alone',
      message: damagedTerms,
    },
  ] as const)(
    'writes one line in the daemon log when $what cannot be read, over sixty passes of $loops that each work and deliver the proposal beside it, and no other for the same fact when every place is asked twice',
    async ({ damage, loops, message }) => {
      await withFinancialDatabase(async (financial) => {
        const logs = daemonLogs();
        financial.logTo(logs.layer);
        const prepared = await prepare(financial, logs.layer);
        const action = await propose(financial, prepared.proposer, 'proposal-1');
        await damage(financial);
        const beside = await propose(financial, prepared.proposer, 'proposal-2');
        const { sent, pass } = phonePushOf(prepared);

        for (let turn = 0; turn < 60; turn += 1) {
          if (loops === 'the Telegram loop and the phone loop') {
            const work = await prepared.run(deliveriesOf(prepared).deliveryWork());
            expect(
              Object.fromEntries(
                work.map((item) => [
                  item.subject.actionId,
                  item.kind === 'send' ? item.offer.kind : item.kind,
                ]),
              ),
            ).toEqual({ [action.record.id]: 'none', [beside.record.id]: 'approve_and_reject' });
          }
          await prepared.run(pass);
          expect(sent).toHaveLength(1);
        }
        expect(logs.entries).toMatchObject([unreadableLine(action, message)]);
        for (const { answer } of [...offers, ...offers]) {
          await answer(prepared, action).catch(() => undefined);
        }

        expect(logs.entries).toMatchObject([unreadableLine(action, message)]);
      });
    },
  );

  it('writes one line in the daemon log when whether a stop holds an action cannot be read, over sixty passes of the Telegram loop and the phone loop that each work and offer nothing, and no other for the same fact when every place is asked twice', async () => {
    await withFinancialDatabase(async (financial) => {
      const logs = daemonLogs();
      financial.logTo(logs.layer);
      const prepared = await prepare(financial, logs.layer);
      const action = await propose(financial, prepared.proposer, 'proposal-1');
      await holdWork(financial);
      await damageStops(financial);
      const { sent, pass } = phonePushOf(prepared);

      for (let turn = 0; turn < 60; turn += 1) {
        expect(await prepared.run(deliveriesOf(prepared).deliveryWork())).toMatchObject([
          { kind: 'send', subject: { actionId: action.record.id }, offer: { kind: 'none' } },
        ]);
        await prepared.run(pass);
        expect(sent).toEqual([]);
      }
      for (const { answer } of [...offers, ...offers]) {
        await answer(prepared, action).catch(() => undefined);
      }

      expect(logs.entries).toMatchObject([unreadableLine(action, damagedStop)]);
    });
  });

  it('says nothing about a pass that ends because the daemon stops', async () => {
    await withFinancialDatabase(async (financial) => {
      const prepared = await prepare(financial);
      const logs = daemonLogs();
      financial.logTo(logs.layer);
      const reached = Promise.withResolvers<void>();
      const { run: loop } = phonePushOf(prepared, async () => undefined, {
        ...prepared.phone.phones,
        readRelaySettings: () =>
          Effect.suspend(() => {
            reached.resolve();
            return Effect.never;
          }),
      });

      const ended = await run(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(loop);
          yield* Effect.promise(() => reached.promise);
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }).pipe(Effect.provide(logs.layer)),
      );

      expect(Exit.hasInterrupts(ended)).toBe(true);
      expect(logs.entries).toEqual([]);
    });
  });

  it.each([
    [
      'a mistake in the program',
      () => Effect.die(new TypeError('a mistake')),
      { error: 'TypeError' },
    ],
    [
      'a storage failure',
      () =>
        Effect.fail(
          new StorageTransactionError({ kind: 'operation-failed', cause: new Error('disk') }),
        ),
      { error: 'StorageTransactionError' },
    ],
    ['an interruption of its own', () => Effect.interrupt, {}],
  ] as const)(
    'notifies a phone in the first pass that works after %s in every pass before it, and says so once until a pass works again',
    async (_name, failure, context) => {
      await withFinancialDatabase(async (financial) => {
        const prepared = await prepare(financial);
        const logs = daemonLogs();
        financial.logTo(logs.layer);
        const { phones } = prepared.phone;
        let passes = 0;
        let isFailing = true;
        await propose(financial, prepared.proposer, 'proposal-1');
        const {
          run: loop,
          sent,
          arrived,
        } = phonePushOf(prepared, async () => undefined, {
          ...phones,
          readRelaySettings: () => {
            passes += 1;
            return isFailing ? failure() : phones.readRelaySettings();
          },
        });
        const passesUntil = (count: number) =>
          Effect.andThen(TestClock.adjust(2_000), settled).pipe(
            Effect.repeat({ until: () => passes >= count }),
          );

        const ended = await run(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(loop);
            yield* settled;
            yield* passesUntil(60);
            expect(sent).toEqual([]);
            isFailing = false;
            yield* passesUntil(61);
            yield* Effect.promise(() => arrived);
            isFailing = true;
            yield* passesUntil(90);
            yield* Fiber.interrupt(fiber);
            return yield* Fiber.await(fiber);
          }).pipe(Effect.provide(TestClock.layer()), Effect.provide(logs.layer)),
        );

        const line = {
          level: 'warn',
          message: 'the paired phone push pass failed; the next pass retries',
          context,
        };
        expect(passes).toBe(90);
        expect(sent).toHaveLength(1);
        expect(logs.entries).toMatchObject([line, line]);
        expect(Exit.hasInterrupts(ended)).toBe(true);
      });
    },
  );

  it.each([
    [
      'the list for Telegram messages',
      (prepared: Prepared) => prepared.run(deliveriesOf(prepared).deliveryWork()),
    ],
    [
      'the list for phone notifications',
      ({ phone, run }: Prepared) =>
        run(phone.phones.listProposalsToNotify({ channelId: phone.channelId })),
    ],
    [
      'the list at the terminal',
      ({ financial, run }: Prepared) =>
        run(
          createProposalAssignmentReader({
            resource: financial.resource,
            access: financial.access,
            now: () => financial.readings.wallClockMilliseconds,
            approvalOf: proposalApprovalOf({ access: financial.access }),
          }).list({ humanId: enrolledHuman, cursor: null, limit: 25 }),
        ),
    ],
  ])('reads the stops once and each plan once for %s', async (_name, list) => {
    await withFinancialDatabase(async (financial) => {
      const prepared = await prepare(financial);
      const waiting: ActionRow[] = [];
      for (let index = 0; index < 20; index += 1) {
        waiting.push(await propose(financial, prepared.proposer, `proposal-${String(index)}`));
      }
      const read = vi.spyOn(financial.access, 'queryRows');

      await list(prepared);

      const readsOf = (table: string) =>
        read.mock.calls.filter(([, sql]) => sql.includes(`FROM ${table}`)).length;
      expect(readsOf('stendar_authority_emergency_standings')).toBe(1);
      expect(readsOf('stendar_actions_plans')).toBe(waiting.length);
      read.mockRestore();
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
