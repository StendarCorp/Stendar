import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Effect, Logger } from 'effect';
import { z } from 'zod';
import {
  ExecutionUncertain,
  providerEvidenceDigest,
  type EffectExecutionPort,
  type PlanDraft,
  type ProviderEvidence,
} from '@stendar/control/actions';
import {
  createActionRecord,
  recordCancellationRequest,
  type ActionRow,
} from '@stendar/control/actions/assembly';
import {
  APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
  setApprovalSetting,
} from '@stendar/control/authority/approval-settings/assembly';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import {
  ControlChangeProposalV2Schema,
  controlChangeDisclosureDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
} from '@stendar/control/authority/control-changes';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import {
  applyAcceptedEmergencyAuthority,
  configureSelfStop,
  recordStopEvent,
  revokeEmergencyGrants,
} from '@stendar/control/authority/emergency/assembly';
import {
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
  MessagingChannelIdSchema,
  MessagingCredentialHandleSchema,
  MessagingDecisionReferenceSchema,
  MessagingDecisionSettingsSchema,
  PairedPhoneDeviceTokenHashSchema,
  PairedPhoneKeySchema,
  PairedPhoneNameSchema,
  RelayUrlSchema,
  TelegramCallbackQueryIdSchema,
  TelegramChatIdSchema,
  TelegramMessageIdSchema,
  TelegramUpdateIdSchema,
  TelegramUserIdSchema,
  messagingDecisionSettingsMaterial,
  messagingWeaknessStatementRevision,
  type MessagingChannelId,
  type MessagingDecisionSettingsOperation,
  type TelegramMessageId,
} from '@stendar/control/authority/messaging';
import {
  MESSAGING_PERSISTENCE_DEFINITIONS,
  PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS,
  RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
  advanceMessagingPollPosition,
  claimMessagingStartCode,
  confirmMessagingChannel,
  createMessagingChannel,
} from '@stendar/control/authority/messaging/assembly';
import { BUILT_IN_POLICY_REVISION } from '@stendar/control/authority/policy';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
  type DecisionMaterialBuilder,
} from '@stendar/control/authority/proposals';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  createProposalAssignmentReader,
} from '@stendar/control/authority/proposals/assembly';
import type { Capacity } from '@stendar/control/authority/reservations';
import {
  commitActualUsage,
  reserveCapacity,
} from '@stendar/control/authority/reservations/assembly';
import { standingAuthorizationId } from '@stendar/control/authority/standing-authorizations';
import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import {
  DecimalSchema,
  EffectFactsSchema,
  canonicalJsonBytes,
  canonicalJsonStringify,
} from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeActionWorker } from '@stendar/control/coordination/action-worker';
import { makeCancellationAttempt } from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeExpiry } from '@stendar/control/coordination/expiry';
import { makeMessagingChannelPrograms } from '@stendar/control/coordination/messaging-channel';
import {
  makeMessagingDeliveryPrograms,
  type MessagingDeliveryWork,
} from '@stendar/control/coordination/messaging-delivery';
import {
  makeInFlightPortCalls,
  makeOutcomeRecording,
} from '@stendar/control/coordination/outcome-recording';
import { makeRestartHoldPrograms } from '@stendar/control/coordination/owner-programs';
import { makePairedPhonePrograms } from '@stendar/control/coordination/paired-phone';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  makeProposalDecision,
  proposalApprovalOf,
} from '@stendar/control/coordination/proposal-decision';
import { makeReconciliation } from '@stendar/control/coordination/reconciliation';
import { makeRestartClassification } from '@stendar/control/coordination/restart-classification';
import { createIdentityOwner } from '@stendar/control/identity/assembly';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
  type HumanSession,
  type HumanSessionService,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import type { PassphraseDerivationResource } from '@stendar/control/resources';
import {
  createProtectedSecretCustodyResource,
  relayCredentialCustody,
} from '@stendar/control/resources/protected-secret-custody';
import {
  enrolledHuman,
  financialStart,
  recordTrustedCheckpoint,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './coordination-financial-harness.js';
import {
  agent as fixtureAgent,
  createStandingGrant,
  day,
  dependencies,
  globalScope,
  human as stoppingHuman,
  iso,
  resumeAnswer,
  selfScope,
  startWorker,
  stop,
  stopInput,
  venueA,
  workerInstance,
  type Fence,
} from './emergency-stop-fixtures.js';
import { commitEnrolledPassphrase } from './enrolled-passphrase.js';
import { ownerGrant } from './owner-decision.js';
import type { AlterableTestDatabase } from './sqlite-test-database.js';

export type Database = FinancialHarness<AlterableTestDatabase>;

export type Role = 'waiting' | 'approved' | 'granted' | 'executing';
export type Owner = 'damaged' | 'healthy';
export type ItemName = `${Owner}.${Role}`;

export interface Item {
  readonly name: ItemName;
  readonly actionId: string;
  readonly rowid: number;
  readonly ids: readonly string[];
}

export type Refusal =
  | 'over the limits'
  | 'over the Telegram limit'
  | 'held by a stop'
  | 'held by a lifted stop'
  | 'held for the restart'
  | 'stop permission revoked'
  | 'assigned to another user';

export type Button = 'approve' | 'reject';

export interface PreparedWorld {
  readonly snapshot: Buffer;
  readonly items: readonly Item[];
  readonly taps: Readonly<Record<string, SentMessage>>;
  readonly phoneId: MessagingChannelId;
  readonly agent: NonHumanCredentialPrincipalContext;
  readonly fence: Fence;
  readonly triggers: readonly string[];
}

const runtime = 'runtime-damaged-values';
const secret = 'abcdefghijklmno';
const waitingAccount = 'venue-account-2';
const approvedAccount = 'venue-account-3';
const grantedAccount = 'venue-account-1';
const enrolledChat = TelegramChatIdSchema.parse(4_200_001);
const enrolledUser = TelegramUserIdSchema.parse(4_200_001);
const telegramId = MessagingChannelIdSchema.parse(`mch_${'a'.repeat(32)}`);
const recordedAt = iso(financialStart);
const agentScope = selfScope('agent-1');
const appendNothing = () => undefined;
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(Logger.layer([]))));

const expectKind = <Result extends { readonly kind: string }, Kind extends Result['kind']>(
  result: Result,
  kind: Kind,
): Extract<Result, { readonly kind: Kind }> => {
  const isExpected = (value: Result): value is Extract<Result, { readonly kind: Kind }> =>
    value.kind === kind;
  if (!isExpected(result)) throw new Error(`expected ${kind}, got ${result.kind}`);
  return result;
};

const agentWith = (credentialId: string) =>
  NonHumanCredentialPrincipalContextSchema.parse({
    ...fixtureAgent,
    credentialId,
    scopes: ['actions:propose', 'actions:cancel'],
  });

const material: DecisionMaterialBuilder = (source) => ({
  revision: 'decision-material.v1',
  effectType: source.effectType,
  title: 'Buy 10 VTK-USD',
  lines: [{ label: 'Account', value: source.effectFacts.accountId, disclosureClass: 'identifier' }],
  consequences: 'Debits the account',
  feeExplanation: 'No fee',
  expiresAt: source.validUntil,
});

const draft = (accountId: string, notional: string, caller: string): PlanDraft => {
  const envelope = { side: 'buy', quantity: '10', accountId, notional, caller };
  return {
    effectType: 'exchange',
    envelope,
    digest: sha256(canonicalJsonStringify(envelope)),
    effectFacts: EffectFactsSchema.parse({
      effectType: 'exchange',
      workspaceId: 'default',
      accountId,
      instrumentIds: ['VTK-USD'],
      side: 'buy',
      executionPosture: 'verification_fixture',
      bindingId: venueA,
      bindingRevision: 1,
      capabilityDigest: 'b'.repeat(64),
      recoveryStrength: 'conclusive_lookup',
      worstCaseNotional: notional,
      count: 1,
    }),
    preview: { summary: 'Buy VTK' },
    executionPosture: 'verification_fixture',
    validUntil: iso(financialStart + 900_000),
  };
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const derivation: PassphraseDerivationResource = {
  derive: ({ normalizedSecret, salt }) =>
    Effect.succeed({
      kind: 'derived',
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

const phoneCustody = () => {
  const values = new Map<string, string>();
  return relayCredentialCustody(
    createProtectedSecretCustodyResource({
      get: (reference) => Effect.sync(() => values.get(reference) ?? null),
      set: (reference, value) => Effect.sync(() => void values.set(reference, value)),
      remove: (reference) => Effect.sync(() => values.delete(reference)),
    }),
  );
};

const evidence = (kind: 'submission_accepted' | 'order_status' | 'cancellation_pending') => {
  const fact = { kind, payload: { orderRef: 'order-1' }, sourceSequence: null };
  const observedAt = recordedAt;
  return {
    ...fact,
    observedAt,
    digest: providerEvidenceDigest({ ...fact, observedAt }),
    executionPosture: 'verification_fixture',
  } satisfies ProviderEvidence;
};

interface Venue {
  readonly port: EffectExecutionPort;
  readonly submitted: string[];
  readonly cancelled: string[];
}

const makeVenue = (): Venue => {
  const submitted: string[] = [];
  const cancelled: string[] = [];
  return {
    submitted,
    cancelled,
    port: {
      effectType: 'exchange',
      bindingId: venueA,
      prepare: () => Effect.succeed({ kind: 'ready' }),
      submit: (_plan, { actionId }) =>
        Effect.suspend(() => {
          submitted.push(actionId);
          return Effect.fail(new ExecutionUncertain({ reason: 'answer lost' }));
        }),
      cancel: (_plan, { actionId }) =>
        Effect.sync(() => {
          cancelled.push(actionId);
          return [evidence('cancellation_pending')];
        }),
      lookup: () => Effect.succeed({ kind: 'found', evidence: [evidence('order_status')] }),
      observe: () => Effect.succeed(null),
      interpret: (_plan, recorded) => {
        const isFilled = recorded.some(({ kind }) => kind === 'order_status');
        return {
          status: isFilled ? 'succeeded' : 'working',
          financialResult: null,
          objectiveMet: isFilled ? true : null,
          exposure: isFilled
            ? { kind: 'resolved', actualNotional: DecimalSchema.parse('6'), actualCount: 1 }
            : { kind: 'open' },
          cancellation: 'none',
          books: null,
          observations: null,
        };
      },
    },
  };
};

interface SignedIn {
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
}

export interface World {
  readonly db: Database;
  readonly prepared: PreparedWorld;
  readonly venue: Venue;
  readonly programs: ReturnType<typeof programsOf>;
  readonly sessions: HumanSessionService;
  readonly signedIn: SignedIn | null;
}

const programsOf = (db: Database, sessions: HumanSessionService, venue: Venue) => {
  const base = dependencies(db);
  const ports = [venue.port];
  const inFlight = makeInFlightPortCalls();
  const { commitOutcome } = makeOutcomeRecording({ ...base, ports });
  const executionStart = makeExecutionStart({
    ...base,
    materialBuilders: { exchange: material },
    runtimeInstanceId: runtime,
  });
  const commitment = makeCommitment(base);
  const never = () => Effect.die(new Error('no step of this test does this'));
  return {
    commitOutcome,
    executionStart,
    commitment,
    acceptance: makeProposalAcceptance({
      ...base,
      materialBuilders: { exchange: material },
      runtimeInstanceId: runtime,
    }),
    channels: makeMessagingChannelPrograms({
      ...base,
      custody: { importBearer: never, deleteHandle: never, listHandles: never },
      checkBot: never,
      clearButtons: never,
      sessions,
      runtimeInstanceId: runtime,
    }),
    deliveries: makeMessagingDeliveryPrograms({
      ...base,
      runtimeInstanceId: runtime,
      showsEveryTermsLine: () => true,
    }),
    phones: makePairedPhonePrograms({ ...base, custody: phoneCustody() }),
    terminal: makeProposalDecision({ ...base, sessions }),
    terminalList: createProposalAssignmentReader({
      ...base,
      now: () => db.readings.wallClockMilliseconds,
      approvalOf: proposalApprovalOf(base),
    }),
    stop: makeEmergencyStop(base),
    restart: makeRestartClassification(base),
    restartHold: makeRestartHoldPrograms(base),
    expiry: makeExpiry(base),
    reconciliation: makeReconciliation({ ...base, ports, inFlight, commitOutcome }),
    worker: makeActionWorker({
      ...base,
      ports,
      inFlight,
      executionStart,
      commitment,
      commitOutcome,
      cancellationAttempt: makeCancellationAttempt({ ...base, ports, inFlight, commitOutcome }),
    }),
  };
};

const signInAs = (sessions: HumanSessionService) =>
  Effect.gen(function* () {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const spki = publicKey.export({ format: 'der', type: 'spki' });
    const begun = expectKind(
      yield* sessions.beginAuthentication({
        humanId: enrolledHuman,
        clientPublicKey: new Uint8Array(spki.subarray(spki.length - 32)),
      }),
      'challenge',
    );
    const { session } = expectKind(
      yield* sessions.completeAuthentication({
        challengeId: begun.challengeId,
        passphrase: secret,
        signature: signBytes(
          authenticationChallengeSigningBytes({
            challengeId: begun.challengeId,
            challenge: begun.challenge,
            humanId: enrolledHuman,
            admissionEpoch: 1,
            runtimeInstanceId: runtime,
          }),
          privateKey,
        ),
      }),
      'authenticated',
    );
    return { session, privateKey };
  });

const withSession = <A>(
  db: Database,
  signIn: 'first time' | 'again' | 'not needed',
  use: (world: Omit<World, 'prepared'>) => Promise<A>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { resource, access, clock } = db;
        const admission = yield* acquireAuthenticationAdmissionController();
        const identity = createIdentityOwner({ resource, access, derivation, clock, admission });
        if (signIn === 'first time') {
          yield* commitEnrolledPassphrase({
            resource,
            access,
            derivation,
            humanId: enrolledHuman,
            secret,
          });
        }
        const sessions = yield* acquireHumanSessions({
          resource,
          access,
          verifyPassphrase: identity.verifyPassphrase,
          clock,
          admissionEpoch: { epoch: 1, instanceId: runtime },
          permittedScopes: ['audit:read'],
          appendAudit: () => {
            throw new Error('no step of this test changes the session lifetime');
          },
        });
        const signedIn = signIn === 'not needed' ? null : yield* signInAs(sessions);
        const venue = makeVenue();
        return yield* Effect.promise(() =>
          use({
            db,
            venue,
            sessions,
            signedIn,
            programs: programsOf(db, sessions, venue),
          }),
        );
      }),
    ),
  );

const signedInTo = ({ signedIn }: Pick<World, 'signedIn'>): SignedIn => {
  if (signedIn === null) throw new Error('this step needs a user who is signed in');
  return signedIn;
};

let requests = 0;

const proofFor = (
  { session, privateKey }: SignedIn,
  operation: string,
  materialVersions: Readonly<Record<string, number>>,
) => {
  const payload = canonicalJsonBytes({ materialVersions, operation });
  requests += 1;
  const fields = {
    runtimeInstanceId: session.runtimeInstanceId,
    sessionId: session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: createHash('sha256').update(payload).digest('hex'),
    requestId: `damaged-values-${String(requests)}`,
    clientTimestamp: recordedAt,
  };
  return {
    payload,
    proof: { ...fields, signature: signBytes(sessionProofSigningBytes(fields), privateKey) },
  };
};

const signatureOver = (
  { session, privateKey }: SignedIn,
  operation: string,
  materialVersions: Readonly<Record<string, number>>,
  begun: { readonly challengeId: string; readonly challenge: Uint8Array },
) =>
  signBytes(
    decisionChallengeSigningBytes({
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      operation,
      materialVersions,
      humanId: session.humanId,
      admissionEpoch: session.admissionEpoch,
      runtimeInstanceId: session.runtimeInstanceId,
    }),
    privateKey,
  );

export const changeTelegramSettings = async (
  world: Omit<World, 'prepared'>,
  cap: string,
  operation: MessagingDecisionSettingsOperation = MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
  channelId: MessagingChannelId = telegramId,
): Promise<string> => {
  const { channels } = world.programs;
  const signedIn = signedInTo(world);
  const view = (await run(channels.read({ humanId: enrolledHuman }))).find(
    (channel) => channel.channelId === channelId,
  );
  if (view === undefined) return 'not listed';
  const settings = MessagingDecisionSettingsSchema.parse({
    kind: 'approve_and_reject',
    cap: { kind: 'bounded', amount: cap },
  });
  const weaknessRevision = messagingWeaknessStatementRevision('telegram');
  const signed = messagingDecisionSettingsMaterial({
    operation,
    channelId,
    channelVersion: view.version,
    settings,
    weaknessRevision,
  });
  const begun = await run(
    world.sessions.beginChallenge({
      ...proofFor(signedIn, operation, signed),
      operation,
      materialVersions: signed,
    }),
  );
  if (begun.kind !== 'challenge') return begun.kind;
  const changed = await run(
    channels.changeDecisionSettings({
      grant: ownerGrant(enrolledHuman, 'fixture.grant'),
      humanId: enrolledHuman,
      sessionId: signedIn.session.sessionId,
      operation,
      channelId,
      expectedVersion: view.version,
      settings,
      weaknessRevision,
      challengeId: begun.challengeId,
      signature: signatureOver(signedIn, operation, signed, begun),
    }),
  );
  return changed.kind;
};

export interface ShownFacts {
  readonly actionVersion: number;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly assignmentVersion: number;
  readonly decisionEpoch: number;
  readonly humanAuthorityEpoch: number;
}

export const decideAtTerminal = async (
  world: Omit<World, 'prepared'>,
  actionId: string,
  facts: ShownFacts,
  outcome: 'approved_once' | 'rejected',
): Promise<string> => {
  const { terminal } = world.programs;
  const signedIn = signedInTo(world);
  const { sessionId } = signedIn.session;
  const signed = proposalDecisionChallengeMaterial({ actionId, ...facts });
  const principal = HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: enrolledHuman,
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: runtime,
    sessionId,
    authenticatedAt: recordedAt,
    authorityEpoch: 1,
    workspaceId: 'default',
    scopes: [],
  });
  const operation = PROPOSAL_DECISION_DECIDE_OPERATION;
  const { proof } = proofFor(signedIn, operation, signed);
  const begun = await run(
    terminal.beginProposalDecision({ principal, actionId, sessionId, proof }),
  );
  if (begun.kind !== 'begun') return `begin: ${begun.kind}`;
  const decided = await run(
    terminal.decideProposal({
      principal,
      actionId,
      expectedActionVersion: facts.actionVersion,
      expectedPlanDigest: facts.planDigest,
      expectedAssignmentVersion: facts.assignmentVersion,
      outcome,
      pinPolicyRevision: false,
      approvalValidity: null,
      sessionId,
      challengeId: begun.challengeId,
      challenge: begun.challenge,
      signature: signatureOver(signedIn, operation, signed, begun),
    }),
  );
  return decided.kind;
};

export const storedFacts = async (
  db: Pick<Database, 'query'>,
  item: Pick<Item, 'rowid'>,
): Promise<ShownFacts | null> => {
  const [row] = await db.query(
    'SELECT a.version, a.plan_digest, p.material_digest, p.assignment_version, p.decision_epoch, p.human_authority_epoch FROM stendar_actions_records a JOIN stendar_authority_proposal_assignments p ON p.action_id = a.id WHERE a.rowid = ?',
    [item.rowid],
  );
  return row === undefined
    ? null
    : {
        actionVersion: Number(row['version']),
        planDigest: String(row['plan_digest']),
        materialDigest: String(row['material_digest']),
        assignmentVersion: Number(row['assignment_version']),
        decisionEpoch: Number(row['decision_epoch']),
        humanAuthorityEpoch: Number(row['human_authority_epoch']),
      };
};

export const tapButtons = async (
  { programs, prepared }: World,
  taps: readonly { readonly item: Item; readonly button: Button }[],
): Promise<readonly string[]> => {
  const committed = await run(
    programs.channels.commitPollBatch({
      channelId: telegramId,
      lastUpdateId: TelegramUpdateIdSchema.parse(9_001),
      startCodes: [],
      taps: taps.map(({ item, button }) => {
        const sent = prepared.taps[item.name];
        if (sent === undefined) throw new Error(`expected a message for ${item.name}`);
        return {
          kind: 'decision' as const,
          callbackQueryId: TelegramCallbackQueryIdSchema.parse(`query-${item.name}`),
          platformUserId: enrolledUser,
          chatId: enrolledChat,
          messageId: sent.messageId,
          reference: MessagingDecisionReferenceSchema.parse(sent.buttons[button]),
        };
      }),
    }),
  );
  return committed.kind === 'committed'
    ? committed.taps.map(({ result }) => result.kind)
    : taps.map(() => committed.kind);
};

const insertTelegram = (db: Database) =>
  db.write((context) => {
    const { access } = db;
    const startCodeHash = sha256('start-a');
    createMessagingChannel(context, {
      access,
      channelId: telegramId,
      humanId: enrolledHuman,
      bot: { botUserId: TelegramUserIdSchema.parse(7_000_001), botUsername: 'stendar_test_bot' },
      credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'a'.repeat(32)}`),
      startCodeHash,
      startCodeExpiresAt: iso(financialStart + 600_000),
      recordedAt,
    });
    claimMessagingStartCode(context, {
      access,
      channelId: telegramId,
      startCodeHash,
      account: { platformUserId: enrolledUser, chatId: enrolledChat, displayName: 'Ada Lovelace' },
      nowMilliseconds: financialStart,
      recordedAt,
    });
    confirmMessagingChannel(context, {
      access,
      channelId: telegramId,
      humanId: enrolledHuman,
      platformUserId: enrolledUser,
      recordedAt,
    });
    advanceMessagingPollPosition(context, {
      access,
      channelId: telegramId,
      lastUpdateId: TelegramUpdateIdSchema.parse(9_000),
      polledAt: recordedAt,
    });
  });

const issueAgent = (db: Database) =>
  db.write((context) => {
    const issued = createCredentialOwner({
      access: db.access,
      scopes: ['actions:propose'],
    }).issueCredential(context, {
      kind: 'agent',
      displayName: 'Trading agent',
      decidingHumanId: enrolledHuman,
      decisionReference: decisionReference('decision-agent'),
      scopes: ['actions:propose'],
      issuedAt: recordedAt,
      expiresAt: iso(financialStart + day),
    });
    return expectKind(issued, 'issued').credential.id;
  });

const budget = (name: string, account: string, maximumNotional: string) => ({
  kind: 'rolling_budget',
  name,
  match: {
    effectTypes: { kind: 'any' },
    accounts: { kind: 'list', values: [account] },
    instruments: { kind: 'any' },
    sides: { kind: 'any' },
    executionPostures: { kind: 'any' },
  },
  windowMilliseconds: day,
  maximumNotional,
  onExceed: 'deny',
});

const acceptBudgets = (
  db: Database,
  revision: number,
  limits: { readonly waiting: string; readonly approved: string },
) =>
  db.write((context) => {
    const proposal = expectKind(
      ControlChangeProposalV2Schema.parse({
        kind: 'change_policy',
        expectedRevision: revision,
        document: {
          ...BUILT_IN_POLICY_REVISION.document,
          rules: [
            ...BUILT_IN_POLICY_REVISION.document.rules,
            budget('waiting-budget', waitingAccount, limits.waiting),
            budget('approved-budget', approvedAccount, limits.approved),
          ],
        },
      }),
      'change_policy',
    );
    applyAcceptedPolicyChange(context, {
      appendAudit: appendNothing,
      access: db.access,
      humanId: enrolledHuman,
      recordedAt,
      request: {
        id: controlChangeRequestId(`ccr_${String(revision).repeat(32)}`),
        requester: { kind: 'agent', id: 'agent-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'policy',
        proposal,
        revisionDigest: controlChangeRevisionDigest(proposal),
        disclosureDigest: controlChangeDisclosureDigest(proposal),
        expiresAt: iso(financialStart + day),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: 'caller-policy',
        assignment: null,
      },
    });
  });

type Preparing = Omit<World, 'prepared'> & { readonly agent: NonHumanCredentialPrincipalContext };

const storePlan = async (
  { db, agent }: Preparing,
  account: string,
  notional: string,
  caller: string,
) =>
  expectKind(
    await run(
      makePlanStorage(dependencies(db))(agent, () => ({
        kind: 'plan',
        draft: draft(account, notional, caller),
      })),
    ),
    'stored',
  ).plan;

const propose = async (
  world: Preparing,
  caller: string,
  account: string,
  notional: string,
): Promise<ActionRow> => {
  const plan = await storePlan(world, account, notional, caller);
  const { action } = expectKind(
    await run(
      world.programs.acceptance.acceptProposal({
        principal: world.agent,
        body: {
          planId: plan.id,
          planDigest: plan.digest,
          idempotencyKey: caller,
          callerRequestId: caller,
          explanation: null,
          operationContractDigest: 'e'.repeat(64),
        },
      }),
    ),
    'accepted',
  );
  if (action.record.state !== 'awaiting_approval') throw new Error(action.record.state);
  return action;
};

type InitialState = Parameters<typeof createActionRecord>[1]['initial'];

const storeAction = async (
  world: Preparing,
  caller: string,
  { account, notional }: { readonly account: string; readonly notional: string },
  initial: Pick<InitialState, 'state' | 'coverage' | 'terminalCause'>,
) => {
  const plan = await storePlan(world, account, notional, caller);
  return world.db.write((context) =>
    createActionRecord(context, {
      access: world.db.access,
      plan,
      principal: world.agent,
      callerRequestId: caller,
      coverageCutoff: 1,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: { ...initial, pendingReason: null },
      recordedAt,
    }),
  );
};

const scheduleUnderGrant = (world: Preparing, caller: string, grant: string) =>
  storeAction(
    world,
    caller,
    { account: grantedAccount, notional: '6' },
    {
      state: 'scheduled',
      terminalCause: null,
      coverage: {
        kind: 'standing_authorization',
        standingAuthorizationId: grant,
        standingAuthorizationVersion: 1,
      },
    },
  );

const endedAction = (world: Preparing, caller: string) =>
  storeAction(
    world,
    caller,
    { account: waitingAccount, notional: '5' },
    { state: 'denied', terminalCause: 'policy_denied', coverage: { kind: 'pending_selection' } },
  );

const beginExecuting = async (world: Preparing, fence: Fence, action: ActionRow) => {
  const { programs, db } = world;
  const { id } = action.record;
  const { claim } = expectKind(
    await run(
      programs.executionStart.startExecution({
        actionId: id,
        ...fence,
        instanceId: workerInstance,
      }),
    ),
    'reserved',
  );
  const { attempt } = expectKind(
    await run(programs.commitment.commitAttempt({ actionId: id, claim, bindingId: venueA })),
    'committed',
  );
  await run(
    programs.commitOutcome({
      actionId: id,
      attemptId: attempt.id,
      evidence: [evidence('submission_accepted')],
      uncertain: false,
      executionGeneration: fence.executionGeneration,
    }),
  );
  expectKind(
    await db.write((context) =>
      recordCancellationRequest(context, {
        access: db.access,
        actionId: id,
        requester: world.agent,
        callerRequestId: `cancel-${id}`,
        recordedAt,
      }),
    ),
    'after_attempt',
  );
};

const hold = (
  db: Database,
  action: ActionRow,
  {
    notional,
    capacity,
    isUsed,
  }: { readonly notional: string; readonly capacity: Capacity; readonly isUsed: boolean },
) =>
  db.write((context) => {
    const { access } = db;
    const actionId = action.record.id;
    const amount = { notional: DecimalSchema.parse(notional), count: 1 };
    expectKind(
      reserveCapacity(context, {
        access,
        actionId,
        requests: [{ capacity, ...amount }],
        now: financialStart,
        recordedAt,
      }),
      'reserved',
    );
    if (isUsed) commitActualUsage(context, { access, actionId, actual: amount, recordedAt });
  });

type NewMessage = Extract<MessagingDeliveryWork, { readonly kind: 'send' }>;

interface SentMessage {
  readonly messageId: TelegramMessageId;
  readonly buttons: Readonly<Partial<Record<Button, string>>>;
}

export const sendMessage = async (
  { programs }: Pick<World, 'programs'>,
  work: NewMessage,
  number: number,
): Promise<SentMessage> => {
  const record = { channelId: work.target.channelId, subject: work.subject };
  const { references } = expectKind(
    await run(programs.deliveries.issueReferences({ ...record, outcomes: ['approve', 'reject'] })),
    'issued',
  );
  const messageId = TelegramMessageIdSchema.parse(number);
  await run(
    programs.deliveries.recordSent({
      ...record,
      messageId,
      referenceIds: references.map(({ referenceId }) => referenceId),
      replaces: work.replaces,
      paused: false,
    }),
  );
  return {
    messageId,
    buttons: Object.fromEntries(references.map(({ outcome, reference }) => [outcome, reference])),
  };
};

const deliver = async (world: Preparing) => {
  const sent: Record<string, SentMessage> = {};
  let number = 100;
  for (const work of await run(world.programs.deliveries.deliveryWork())) {
    if (work.kind !== 'send') throw new Error(`expected only new messages, got ${work.kind}`);
    number += 1;
    sent[work.subject.actionId] = await sendMessage(world, work, number);
  }
  return sent;
};

const grantEmergency = (
  db: Database,
  capability: 'stop' | 'resume',
  scope: EmergencyScope,
  digit: string,
) =>
  db.write((context) =>
    applyAcceptedEmergencyAuthority(context, {
      appendAudit: appendNothing,
      access: db.access,
      humanId: enrolledHuman,
      recordedAt,
      request: {
        id: controlChangeRequestId(`ccr_${digit.repeat(32)}`),
        requester: { kind: 'human', id: enrolledHuman },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'execution_controls',
        proposal: { kind: 'grant_emergency_authority', capability, scope },
        revisionDigest: 'ab'.repeat(32),
        disclosureDigest: 'cd'.repeat(32),
        expiresAt: iso(financialStart + day),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: `caller-grant-${digit}`,
        assignment: null,
      },
    }),
  );

const recordAgentStop = (db: Database, key: string) =>
  db.write((context) =>
    recordStopEvent(context, {
      access: db.access,
      scope: agentScope,
      actor: { principalKind: 'agent', principalId: 'agent-1' },
      authority: { kind: 'derived_self_stop' },
      idempotency: {
        workspaceId: 'default',
        operationContractDigest: 'f'.repeat(64),
        idempotencyKey: key,
        callerRequestId: key,
      },
      recordedAt,
    }),
  );

const lift = async (db: Database, scope: EmergencyScope, key: string) => {
  expectKind(await resumeAnswer(db, scope, key), 'resumed');
};

const applyRefusal = async (world: Preparing, refusal: Refusal, held: ActionRow): Promise<void> => {
  const { db, programs } = world;
  switch (refusal) {
    case 'over the limits': {
      await acceptBudgets(db, 2, { waiting: '110', approved: '10' });
      const [grant] = await db.query('SELECT id FROM stendar_authority_standing_authorizations');
      const ref = standingAuthorizationId(String(grant?.['id']));
      const capacity = { kind: 'standing_authorization' as const, ref };
      return hold(db, held, { notional: '85', capacity, isUsed: true });
    }
    case 'over the Telegram limit':
      return db.execute(
        "UPDATE stendar_authority_messaging_channels SET approve_cap = '50' WHERE channel_id = ?",
        [telegramId],
      );
    case 'held by a stop':
      await recordAgentStop(db, 'agent-stop-2');
      return;
    case 'held by a lifted stop':
      await recordAgentStop(db, 'agent-stop-2');
      return lift(db, agentScope, 'agent-lift-2');
    case 'held for the restart':
      expectKind(
        await run(
          programs.restartHold.set({ humanId: enrolledHuman, held: true, expectedVersion: 0 }),
        ),
        'set',
      );
      return;
    case 'stop permission revoked':
      expectKind(
        await db.write((context) =>
          revokeEmergencyGrants(context, {
            access: db.access,
            holderHumanId: enrolledHuman,
            capability: 'stop',
            scope: globalScope,
            humanId: enrolledHuman,
            workspaceId: 'default',
            recordedAt,
            appendAudit: appendNothing,
          }),
        ),
        'revoked',
      );
      return;
    case 'assigned to another user':
      await db.execute(
        "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-2', 'Blake', 'active', 1, ?)",
        [recordedAt],
      );
      return db.execute(
        "UPDATE stendar_authority_proposal_assignments SET assigned_human_id = 'human-2'",
      );
  }
};

const approve = async (world: Preparing, action: ActionRow) => {
  const [row] = await world.db.query('SELECT rowid FROM stendar_actions_records WHERE id = ?', [
    action.record.id,
  ]);
  const facts = await storedFacts(world.db, { rowid: Number(row?.['rowid']) });
  if (facts === null) throw new Error('expected a proposal to approve');
  const decided = await decideAtTerminal(world, action.record.id, facts, 'approved_once');
  if (decided !== 'decided') throw new Error(`expected a decided proposal, got ${decided}`);
};

const installTables = (db: Database) =>
  db.write((context) => {
    for (const { createStatement } of [
      AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
      ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
      ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
      ...MESSAGING_PERSISTENCE_DEFINITIONS,
      ...PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS,
      ...RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
      ...BOOKS_PERSISTENCE_DEFINITIONS,
    ]) {
      db.access.execute(context, createStatement);
    }
    commitEnrollmentGlobalRoute(context, {
      access: db.access,
      choice: 'global',
      humanId: enrolledHuman,
      attemptId: 'damaged-values-route',
    });
    setApprovalSetting(context, {
      access: db.access,
      humanId: enrolledHuman,
      settingKey: 'global',
      value: { kind: 'milliseconds', milliseconds: 600_000 },
      expectedVersion: 0,
      recordedAt,
      appendAudit: appendNothing,
    });
  });

const pairPhone = async ({ programs }: Preparing): Promise<MessagingChannelId> => {
  const grant = ownerGrant(enrolledHuman, 'relay.pairing.start');
  expectKind(
    await run(
      programs.phones.enableRelay({
        grant,
        humanId: enrolledHuman,
        endpoint: {
          kind: 'user-operated',
          url: RelayUrlSchema.parse('wss://relay.example.test/relay'),
        },
        admission: 'relay-shared-secret-for-tests',
      }),
    ),
    'enabled',
  );
  const { channel } = expectKind(
    await run(
      programs.phones.storePairedPhone({
        humanId: enrolledHuman,
        grant,
        name: PairedPhoneNameSchema.parse('Phone'),
        phoneKey: PairedPhoneKeySchema.parse(`${'B'.repeat(42)}A`),
        deviceTokenHash: PairedPhoneDeviceTokenHashSchema.parse(`${'b'.repeat(42)}A`),
        runtimeToken: Buffer.alloc(32, 7).toString('base64url'),
      }),
    ),
    'paired',
  );
  return channel.channelId;
};

const stopAndLiftBeforeAnyWork = async (db: Database) => {
  await grantEmergency(db, 'stop', globalScope, 'a');
  await grantEmergency(db, 'resume', globalScope, 'b');
  await grantEmergency(db, 'resume', agentScope, 'c');
  expectKind(await stop(db, stopInput(stoppingHuman, globalScope, 'user-stop-1')), 'stopped');
  await lift(db, globalScope, 'user-lift-1');
  expectKind(
    await db.write((context) =>
      configureSelfStop(context, {
        access: db.access,
        humanId: enrolledHuman,
        principalKind: 'agent',
        principalId: 'agent-1',
        enabled: true,
        expectedVersion: 0,
        recordedAt,
        appendAudit: appendNothing,
      }),
    ),
    'set',
  );
  await recordAgentStop(db, 'agent-stop-1');
  await lift(db, agentScope, 'agent-lift-1');
};

export const prepareWorld = (refusals: readonly Refusal[]): Promise<PreparedWorld> =>
  withFinancialDatabase(async (db) => {
    await installTables(db);
    await seedAgentInWorkspace(db, 'agent-1', 'default');
    const agent = agentWith(await issueAgent(db));
    await insertTelegram(db);
    await recordTrustedCheckpoint(db);
    const fence = await startWorker(db);
    return withSession(db, 'first time', async (opened) => {
      const world = { ...opened, agent };
      const changed = await changeTelegramSettings(
        world,
        '1000',
        MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
      );
      if (changed !== 'changed') throw new Error(`expected changed settings, got ${changed}`);
      const phoneId = await pairPhone(world);
      await acceptBudgets(db, 1, { waiting: '1000', approved: '1000' });
      await stopAndLiftBeforeAnyWork(db);
      const grant = await createStandingGrant(db);

      const limits = { kind: 'policy_rule' as const, ref: 'waiting-budget' };
      const used = await endedAction(world, 'used');
      await hold(db, used, { notional: '5', capacity: limits, isUsed: true });
      const reserved = await endedAction(world, 'reserved');
      await hold(db, reserved, { notional: '5', capacity: limits, isUsed: false });
      const items: { readonly name: ItemName; readonly action: ActionRow }[] = [];
      for (const owner of ['damaged', 'healthy'] as const) {
        const executing = await scheduleUnderGrant(world, `${owner}.executing`, grant);
        await beginExecuting(world, fence, executing);
        const approved = await propose(world, `${owner}.approved`, approvedAccount, '11');
        await approve(world, approved);
        items.push(
          { name: `${owner}.executing`, action: executing },
          { name: `${owner}.approved`, action: approved },
          {
            name: `${owner}.granted`,
            action: await scheduleUnderGrant(world, `${owner}.granted`, grant),
          },
          {
            name: `${owner}.waiting`,
            action: await propose(world, `${owner}.waiting`, waitingAccount, '100.5'),
          },
        );
      }
      const sent = await deliver(world);
      db.resource.alter((database) =>
        database.exec('PRAGMA journal_mode = DELETE; PRAGMA page_size = 1024; VACUUM'),
      );
      for (const refusal of refusals) await applyRefusal(world, refusal, used);
      const rowids = new Map(
        (await db.query('SELECT rowid, id FROM stendar_actions_records')).map((row) => [
          row['id'],
          Number(row['rowid']),
        ]),
      );
      const attempts = await db.query('SELECT id, action_id FROM stendar_actions_attempts');
      const triggers = (
        await db.query("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name")
      ).map((row) => ({ name: String(row['name']), sql: String(row['sql']) }));
      db.resource.alter((database) => {
        for (const { name } of triggers) database.exec(`DROP TRIGGER ${name}`);
      });
      return {
        snapshot: db.resource.snapshot(),
        items: items.map(({ name, action: { record } }) => ({
          name,
          actionId: record.id,
          rowid: rowids.get(record.id) ?? 0,
          ids: [
            record.id,
            record.planId,
            ...attempts.flatMap((row) =>
              row['action_id'] === record.id ? [String(row['id'])] : [],
            ),
          ],
        })),
        taps: Object.fromEntries(
          items.flatMap(({ name, action }) => {
            const message = sent[action.record.id];
            return message === undefined ? [] : [[name, message]];
          }),
        ),
        phoneId,
        agent,
        fence,
        triggers: triggers.map(({ sql }) => sql),
      };
    });
  });

export const namesIn = (sql: string): readonly string[] => sql.match(/stendar_\w+/gu) ?? [];

interface TouchedTables {
  readonly read: Set<string>;
  readonly written: Set<string>;
}

const ONLY_ADDS_A_ROW = /^\s*INSERT INTO (stendar_\w+)(?!.*(?:SELECT|CONFLICT|RETURNING))/su;

const noting = (db: Database, { read, written }: TouchedTables): Database => {
  const note = (sql: string) => {
    const [, added] = ONLY_ADDS_A_ROW.exec(sql) ?? [];
    if (added !== undefined) written.add(added);
    else for (const name of namesIn(sql)) read.add(name);
  };
  const { access } = db;
  return {
    ...db,
    access: {
      queryValue: (context, sql, parameters) => {
        note(sql);
        return access.queryValue(context, sql, parameters);
      },
      queryRows: (context, sql, parameters) => {
        note(sql);
        return access.queryRows(context, sql, parameters);
      },
      execute: (context, sql, parameters) => {
        note(sql);
        access.execute(context, sql, parameters);
      },
    },
  };
};

const alsoReadBySqlite = (db: Database, { read, written }: TouchedTables): readonly string[] =>
  db.resource.alter((database) =>
    z
      .array(z.object({ tbl_name: z.string(), sql: z.string() }))
      .parse(database.prepare('SELECT tbl_name, sql FROM sqlite_schema WHERE sql > 0').all())
      .filter(({ tbl_name: table }) => read.has(table) || written.has(table))
      .flatMap(({ tbl_name: table, sql }) => namesIn(sql).filter((name) => name !== table)),
  );

export const tablesReadBy = async (
  prepared: PreparedWorld,
  use: (world: World) => Promise<unknown>,
): Promise<ReadonlySet<string>> =>
  withFinancialDatabase(async (db) => {
    const touched = { read: new Set<string>(), written: new Set<string>() };
    await withSession(noting(db, touched), 'again', (world) => {
      touched.read.clear();
      return use({ ...world, prepared });
    });
    installTriggers(db, prepared);
    return new Set([...touched.read, ...alsoReadBySqlite(db, touched)]);
  }, prepared.snapshot);

const installTriggers = (db: Database, { triggers }: PreparedWorld) =>
  db.resource.alter((database) => {
    for (const sql of triggers) database.exec(sql);
  });

export const openWorld = <A>(
  { prepared, signsIn }: { readonly prepared: PreparedWorld; readonly signsIn: boolean },
  damage: (world: World) => void,
  use: (world: World) => Promise<A>,
): Promise<A> =>
  withFinancialDatabase(
    (db) =>
      withSession(db, signsIn ? 'again' : 'not needed', (opened) => {
        const world = { ...opened, prepared };
        damage(world);
        installTriggers(db, prepared);
        return use(world);
      }),
    prepared.snapshot,
  );
