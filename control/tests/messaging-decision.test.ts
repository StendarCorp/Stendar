import { ownerGrant } from './support/owner-decision.js';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readActionRow, transitionAction, type ActionRow } from '@stendar/control/actions/assembly';
import type { PlanDraft } from '@stendar/control/actions';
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
import { configureSelfStop, recordStopEvent } from '@stendar/control/authority/emergency/assembly';
import { BUILT_IN_POLICY_REVISION } from '@stendar/control/authority/policy';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import {
  commitActualUsage,
  reserveCapacity,
} from '@stendar/control/authority/reservations/assembly';
import {
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
  messagingWeaknessStatementRevision,
  MessagingChannelIdSchema,
  MessagingCredentialHandleSchema,
  MessagingDecisionReferenceSchema,
  MessagingDecisionSettingsSchema,
  PairedPhoneDeviceTokenHashSchema,
  PairedPhoneKeySchema,
  PairedPhoneNameSchema,
  RelayCredentialHandleSchema,
  TelegramCallbackQueryIdSchema,
  TelegramChatIdSchema,
  TelegramMessageIdSchema,
  TelegramUpdateIdSchema,
  TelegramUserIdSchema,
  MessagingReplaceRequestIdSchema,
  messagingDecisionSettingsMaterial,
  type MessagingChannelId,
  type MessagingDecisionSettings,
  type MessagingDecisionSettingsChangeResult,
  type MessagingDecisionSettingsOperation,
  type TelegramMessageId,
} from '@stendar/control/authority/messaging';
import {
  MESSAGING_PERSISTENCE_DEFINITIONS,
  advanceMessagingPollPosition,
  claimMessagingStartCode,
  confirmMessagingChannel,
  createMessagingChannel,
  createPairedPhoneChannel,
  disconnectMessagingChannel,
  readTelegramChannel,
  recordMessagingConflict,
  messagingChannelBot,
  replaceMessagingCredential,
} from '@stendar/control/authority/messaging/assembly';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
  type DecisionMaterialBuilder,
} from '@stendar/control/authority/proposals';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  readProposalDecision,
} from '@stendar/control/authority/proposals/assembly';
import {
  canonicalJsonBytes,
  canonicalJsonStringify,
  DecimalSchema,
  EffectFactsSchema,
} from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  makeMessagingChannelPrograms,
  type MessagingChannelPrograms,
} from '@stendar/control/coordination/messaging-channel';
import type {
  MessagingDecisionResult,
  MessagingTap,
} from '@stendar/control/coordination/messaging-decision';
import {
  makeMessagingDeliveryPrograms,
  type MessagingDeliveryPrograms,
  type MessagingDeliveryWork,
} from '@stendar/control/coordination/messaging-delivery';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  makeProposalDecision,
  type ProposalDecisionPrograms,
} from '@stendar/control/coordination/proposal-decision';
import { humanId } from '@stendar/control/identity';
import { refreshTrustedTimeOnContext } from '@stendar/control/lifecycle/assembly';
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
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  ReadSnapshot,
  Unchanged,
  monotonicEpoch,
  type PassphraseDerivationResource,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  markTrustedTimeBehind,
  recordTrustedCheckpoint,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
  seedAgentInWorkspace,
} from './support/coordination-financial-harness.js';
import {
  agent as stoppingAgent,
  globalScope,
  grantHumanStop,
  human,
  resume,
  selfScope,
  stop,
  stopInput,
} from './support/emergency-stop-fixtures.js';
import { commitEnrolledPassphrase } from './support/enrolled-passphrase.js';
import type { AlterableTestDatabase } from './support/sqlite-test-database.js';
import { matching } from '../../tests/matchers.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const secret = 'abcdefghijklmno';
const runtime = 'runtime-messaging-decision';
const planValidUntil = iso(financialStart + 900_000);
const enrolledChat = TelegramChatIdSchema.parse(4_200_001);
const enrolledUser = TelegramUserIdSchema.parse(4_200_001);
const strangerUser = TelegramUserIdSchema.parse(4_299_999);
const auditTable = 'stendar_audit_records';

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

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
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

const unusedCustody = {
  importBearer: () => Effect.die(new Error('decisions never import a bot token')),
  deleteHandle: () => Effect.die(new Error('decisions never delete a bot token')),
  listHandles: () => Effect.die(new Error('decisions never list bot tokens')),
};

interface SentMessage {
  readonly messageId: TelegramMessageId;
  readonly references: Readonly<Partial<Record<'approve' | 'reject', string>>>;
}

interface Harness {
  readonly financial: FinancialHarness<AlterableTestDatabase>;
  readonly channels: MessagingChannelPrograms;
  readonly deliveries: MessagingDeliveryPrograms;
  readonly cli: ProposalDecisionPrograms;
  readonly sessions: HumanSessionService;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly channelId: MessagingChannelId;
  readonly fits: { current: boolean };
  readonly propose: (key: string, notional?: string) => Promise<ActionRow>;
  readonly nextRequestId: () => string;
  readonly nextMessageId: () => TelegramMessageId;
  readonly nextUpdateId: () => number;
}

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const insertActiveChannel = (financial: FinancialHarness): Promise<MessagingChannelId> =>
  financial.write((context) => {
    const channelId = MessagingChannelIdSchema.parse(`mch_${'a'.repeat(32)}`);
    const recordedAt = iso(financialStart);
    const startCodeHash = sha256('start-a');
    createMessagingChannel(context, {
      access: financial.access,
      channelId,
      humanId: enrolledHuman,
      bot: { botUserId: TelegramUserIdSchema.parse(7_000_001), botUsername: 'stendar_test_bot' },
      credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'a'.repeat(32)}`),
      startCodeHash,
      startCodeExpiresAt: iso(financialStart + 600_000),
      recordedAt,
    });
    claimMessagingStartCode(context, {
      access: financial.access,
      channelId,
      startCodeHash,
      account: { platformUserId: enrolledUser, chatId: enrolledChat, displayName: 'Ada Lovelace' },
      nowMilliseconds: financialStart,
      recordedAt,
    });
    confirmMessagingChannel(context, {
      access: financial.access,
      channelId,
      humanId: enrolledHuman,
      platformUserId: enrolledUser,
      recordedAt,
    });
    advanceMessagingPollPosition(context, {
      access: financial.access,
      channelId,
      lastUpdateId: null,
      polledAt: recordedAt,
    });
    return channelId;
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

const withHarness = <A>(
  test: (harness: Harness) => Promise<A>,
  options: { readonly runtimeInstanceId?: string } = {},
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
        attemptId: 'messaging-decision-route',
      });
    });
    const agent = await issueAgent(financial);
    const channelId = await insertActiveChannel(financial);
    await recordTrustedCheckpoint(financial);
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const admission = yield* acquireAuthenticationAdmissionController();
          const identity = createIdentityOwner({
            resource: financial.resource,
            access: financial.access,
            derivation,
            clock: financial.clock,
            admission,
          });
          yield* commitEnrolledPassphrase({
            resource: financial.resource,
            access: financial.access,
            derivation,
            humanId: enrolledHuman,
            secret,
          });
          const sessions = yield* acquireHumanSessions({
            resource: financial.resource,
            access: financial.access,
            verifyPassphrase: identity.verifyPassphrase,
            clock: financial.clock,
            admissionEpoch: { epoch: 1, instanceId: runtime },
            permittedScopes: ['audit:read'],
            appendAudit: () => {
              throw new Error('this harness never changes the session lifetime');
            },
          });
          const { privateKey, publicKey } = generateKeyPairSync('ed25519');
          const begun = yield* sessions.beginAuthentication({
            humanId: enrolledHuman,
            clientPublicKey: rawPublicKey(publicKey),
          });
          if (begun.kind !== 'challenge') throw new Error(`expected authentication ${begun.kind}`);
          const authenticated = yield* sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature: signBytes(
              authenticationChallengeSigningBytes({
                challengeId: begun.challengeId,
                challenge: begun.challenge,
                humanId: 'human-1',
                admissionEpoch: 1,
                runtimeInstanceId: runtime,
              }),
              privateKey,
            ),
          });
          if (authenticated.kind !== 'authenticated') {
            throw new Error(`expected a session ${authenticated.kind}`);
          }
          const dependencies = {
            resource: financial.resource,
            access: financial.access,
            clock: financial.clock,
          };
          const fits = { current: true };
          let requestNumber = 0;
          let messageNumber = 100;
          let updateNumber = 9_000;
          const propose = async (key: string, notional = '100.5'): Promise<ActionRow> => {
            const stored = await run(
              makePlanStorage(dependencies)(agent, () => ({
                kind: 'plan',
                draft: draft(notional),
              })),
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
                  idempotencyKey: key,
                  callerRequestId: `caller-${key}`,
                  explanation: null,
                  operationContractDigest: 'e'.repeat(64),
                },
              }),
            );
            if (
              accepted.kind !== 'accepted' ||
              accepted.action.record.state !== 'awaiting_approval'
            ) {
              throw new Error('expected a proposal routed for approval');
            }
            return accepted.action;
          };
          return yield* Effect.promise(() =>
            test({
              financial,
              channels: makeMessagingChannelPrograms({
                ...dependencies,
                custody: unusedCustody,
                checkBot: () => Effect.die(new Error('decisions never check the bot')),
                clearButtons: () => Effect.die(new Error('decisions never clear buttons')),
                sessions,
                runtimeInstanceId: options.runtimeInstanceId ?? runtime,
              }),
              deliveries: makeMessagingDeliveryPrograms({
                ...dependencies,
                runtimeInstanceId: options.runtimeInstanceId ?? runtime,
                showsEveryTermsLine: () => fits.current,
              }),
              cli: makeProposalDecision({ ...dependencies, sessions }),
              sessions,
              session: authenticated.session,
              privateKey,
              channelId,
              fits,
              propose,
              nextRequestId: () => {
                requestNumber += 1;
                return `messaging-decision-${String(requestNumber)}`;
              },
              nextMessageId: () => {
                messageNumber += 1;
                return TelegramMessageIdSchema.parse(messageNumber);
              },
              nextUpdateId: () => {
                updateNumber += 1;
                return updateNumber;
              },
            }),
          );
        }),
      ),
    );
  });

const proofFor = (
  harness: Harness,
  operation: string,
  materialVersions: Readonly<Record<string, number>>,
): { readonly proof: SessionProof; readonly payload: Uint8Array } => {
  const payload = canonicalJsonBytes({ materialVersions, operation });
  const fields = {
    runtimeInstanceId: harness.session.runtimeInstanceId,
    sessionId: harness.session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: createHash('sha256').update(payload).digest('hex'),
    requestId: harness.nextRequestId(),
    clientTimestamp: iso(financialStart),
  };
  return {
    proof: {
      ...fields,
      signature: signBytes(sessionProofSigningBytes(fields), harness.privateKey),
    },
    payload,
  };
};

const signedChallenge = async (
  harness: Harness,
  operation: string,
  materialVersions: Readonly<Record<string, number>>,
): Promise<{ readonly challengeId: string; readonly signature: Uint8Array }> => {
  const { proof, payload } = proofFor(harness, operation, materialVersions);
  const begun = await run(
    harness.sessions.beginChallenge({ proof, payload, operation, materialVersions }),
  );
  if (begun.kind !== 'challenge') throw new Error(`expected a challenge ${begun.kind}`);
  return {
    challengeId: begun.challengeId,
    signature: signBytes(
      decisionChallengeSigningBytes({
        challengeId: begun.challengeId,
        challenge: begun.challenge,
        operation,
        materialVersions,
        humanId: harness.session.humanId,
        admissionEpoch: harness.session.admissionEpoch,
        runtimeInstanceId: harness.session.runtimeInstanceId,
      }),
      harness.privateKey,
    ),
  };
};

const settings = (value: unknown): MessagingDecisionSettings =>
  MessagingDecisionSettingsSchema.parse(value);

const approveUpTo = (cap: string) =>
  settings({ kind: 'approve_and_reject', cap: { kind: 'bounded', amount: cap } });

const approveWithoutLimit = settings({ kind: 'approve_and_reject', cap: { kind: 'unbounded' } });

const channelVersion = async (harness: Harness): Promise<number> => {
  const [view] = await run(harness.channels.read({ humanId: enrolledHuman }));
  if (view === undefined) throw new Error('expected the channel');
  return view.version;
};

const changeSettings = async (
  harness: Harness,
  next: MessagingDecisionSettings,
  options: {
    readonly operation?: MessagingDecisionSettingsOperation;
    readonly weaknessRevision?: number;
    readonly expectedVersion?: number;
    readonly signedSettings?: MessagingDecisionSettings;
    readonly channelId?: MessagingChannelId;
    readonly afterSigning?: (harness: Harness) => Promise<void>;
  } = {},
) => {
  const channelId = options.channelId ?? harness.channelId;
  const operation = options.operation ?? MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION;
  const expectedVersion = options.expectedVersion ?? (await channelVersion(harness));
  const weaknessRevision =
    options.weaknessRevision ?? messagingWeaknessStatementRevision('telegram');
  const challenge = await signedChallenge(
    harness,
    operation,
    messagingDecisionSettingsMaterial({
      operation,
      channelId,
      channelVersion: expectedVersion,
      settings: options.signedSettings ?? next,
      weaknessRevision,
    }),
  );
  await options.afterSigning?.(harness);
  return run(
    harness.channels.changeDecisionSettings({
      grant: ownerGrant('human-1', 'fixture.grant'),
      humanId: enrolledHuman,
      sessionId: harness.session.sessionId,
      operation,
      channelId,
      expectedVersion,
      settings: next,
      weaknessRevision,
      challengeId: challenge.challengeId,
      signature: challenge.signature,
    }),
  );
};

const deliverOnce = async (
  harness: Harness,
): Promise<{
  readonly work: readonly MessagingDeliveryWork[];
  readonly sent: ReadonlyMap<string, SentMessage>;
}> => {
  const work = await run(harness.deliveries.deliveryWork());
  const sent = new Map<string, SentMessage>();
  for (const item of work) {
    const record = { channelId: item.target.channelId, subject: item.subject };
    if (item.kind === 'edit') {
      await run(harness.deliveries.recordEdited({ ...record, messageId: item.messageId }));
      continue;
    }
    if (item.kind === 'replaced') {
      await run(harness.deliveries.recordReplacedEdited(record));
      continue;
    }
    const outcomes =
      item.offer.kind === 'none' || item.offer.kind === 'paused'
        ? []
        : item.offer.kind === 'reject'
          ? (['reject'] as const)
          : (['approve', 'reject'] as const);
    const issued =
      outcomes.length === 0
        ? { kind: 'issued' as const, references: [] }
        : await run(harness.deliveries.issueReferences({ ...record, outcomes }));
    if (issued.kind !== 'issued') throw new Error(`expected issued references ${issued.kind}`);
    const messageId = harness.nextMessageId();
    await run(
      harness.deliveries.recordSent({
        ...record,
        messageId,
        referenceIds: issued.references.map((reference) => reference.referenceId),
        replaces: item.replaces,
        paused: item.offer.kind === 'paused',
      }),
    );
    sent.set(item.subject.actionId, {
      messageId,
      references: Object.fromEntries(
        issued.references.map((reference) => [reference.outcome, reference.reference]),
      ),
    });
  }
  return { work, sent };
};

const sentFor = (
  delivered: { readonly sent: ReadonlyMap<string, SentMessage> },
  action: ActionRow,
): SentMessage => {
  const sent = delivered.sent.get(action.record.id);
  if (sent === undefined) throw new Error(`expected a sent message for ${action.record.id}`);
  return sent;
};

const referenceOf = (message: SentMessage, outcome: 'approve' | 'reject'): string => {
  const reference = message.references[outcome];
  if (reference === undefined) throw new Error(`expected a ${outcome} reference`);
  return reference;
};

const tapsOf = async (
  harness: Harness,
  taps: readonly MessagingTap[],
): Promise<readonly MessagingDecisionResult[]> => {
  const committed = await run(
    harness.channels.commitPollBatch({
      channelId: harness.channelId,
      lastUpdateId: TelegramUpdateIdSchema.parse(harness.nextUpdateId()),
      startCodes: [],
      taps,
    }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commit ${committed.kind}`);
  return committed.taps.map((tap) => tap.result);
};

const tap = async (
  harness: Harness,
  input: {
    readonly reference: string;
    readonly messageId: TelegramMessageId;
    readonly platformUserId?: number;
    readonly chatId?: number;
  },
): Promise<MessagingDecisionResult> => {
  const [result] = await tapsOf(harness, [
    {
      kind: 'decision',
      callbackQueryId: TelegramCallbackQueryIdSchema.parse(
        `query-${String(harness.nextUpdateId())}`,
      ),
      platformUserId: TelegramUserIdSchema.parse(input.platformUserId ?? enrolledUser),
      chatId: TelegramChatIdSchema.parse(input.chatId ?? enrolledChat),
      messageId: input.messageId,
      reference: MessagingDecisionReferenceSchema.parse(input.reference),
    },
  ]);
  if (result === undefined) throw new Error('expected a tap result');
  return result;
};

const actionOf = async (harness: Harness, action: ActionRow): Promise<ActionRow> => {
  const row = await harness.financial.write((context) =>
    readActionRow(context, harness.financial.access, action.record.id),
  );
  if (row === null) throw new Error('expected the action');
  return row;
};

const auditRows = (harness: Harness, eventType: string) =>
  harness.financial.query(
    `SELECT event_type, actor_id, evidence_json FROM ${auditTable} WHERE event_type = ? ORDER BY recorded_at`,
    [eventType],
  );

const evidenceOf = (stored: unknown): Readonly<Record<string, unknown>> =>
  z.record(z.string(), z.unknown()).parse(JSON.parse(String(stored)));

const auditCount = async (harness: Harness): Promise<number> =>
  Number((await harness.financial.query(`SELECT COUNT(*) AS count FROM ${auditTable}`))[0]?.count);

const beginCliDecision = async (
  harness: Harness,
  action: ActionRow,
): Promise<(outcome: 'approved_once' | 'rejected') => Promise<string>> => {
  const rows = await harness.financial.query(
    'SELECT material_digest, decision_epoch, human_authority_epoch FROM stendar_authority_proposal_assignments WHERE action_id = ? AND status = ?',
    [action.record.id, 'active'],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('expected the assignment');
  const challengeMaterial = proposalDecisionChallengeMaterial({
    actionId: action.record.id,
    actionVersion: action.record.version,
    planDigest: action.record.planDigest,
    materialDigest: String(row.material_digest),
    assignmentVersion: 1,
    decisionEpoch: Number(row.decision_epoch),
    humanAuthorityEpoch: Number(row.human_authority_epoch),
  });
  const principal = HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: 'human-1',
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: runtime,
    sessionId: harness.session.sessionId,
    authenticatedAt: iso(financialStart),
    authorityEpoch: 1,
    workspaceId: 'default',
    scopes: [],
  });
  const { proof } = proofFor(harness, PROPOSAL_DECISION_DECIDE_OPERATION, challengeMaterial);
  const begun = await run(
    harness.cli.beginProposalDecision({
      principal,
      actionId: action.record.id,
      sessionId: harness.session.sessionId,
      proof,
    }),
  );
  if (begun.kind !== 'begun') throw new Error(`expected a begun decision ${begun.kind}`);
  return async (outcome) => {
    const decided = await run(
      harness.cli.decideProposal({
        principal,
        actionId: action.record.id,
        expectedActionVersion: action.record.version,
        expectedPlanDigest: action.record.planDigest,
        expectedAssignmentVersion: 1,
        outcome,
        pinPolicyRevision: false,
        approvalValidity: null,
        sessionId: harness.session.sessionId,
        challengeId: begun.challengeId,
        challenge: begun.challenge,
        signature: signBytes(
          decisionChallengeSigningBytes({
            challengeId: begun.challengeId,
            challenge: begun.challenge,
            operation: PROPOSAL_DECISION_DECIDE_OPERATION,
            materialVersions: challengeMaterial,
            humanId: harness.session.humanId,
            admissionEpoch: harness.session.admissionEpoch,
            runtimeInstanceId: harness.session.runtimeInstanceId,
          }),
          harness.privateKey,
        ),
      }),
    );
    return decided.kind;
  };
};

const decisionOutcomes = async (harness: Harness, action: ActionRow): Promise<readonly unknown[]> =>
  (
    await harness.financial.query(
      'SELECT outcome FROM stendar_authority_proposal_decisions WHERE action_id = ?',
      [action.record.id],
    )
  ).map((row) => row.outcome);

const recordSelfStop = (harness: Harness) =>
  harness.financial.write((context) =>
    recordStopEvent(context, {
      access: harness.financial.access,
      scope: selfScope('agent-1'),
      actor: { principalKind: 'agent', principalId: 'agent-1' },
      authority: { kind: 'derived_self_stop' },
      idempotency: {
        workspaceId: 'default',
        operationContractDigest: 'f'.repeat(64),
        idempotencyKey: 'self-stop-1',
        callerRequestId: 'caller-self-stop-1',
      },
      recordedAt: iso(financialStart),
    }),
  );

const enableApprovals = async (harness: Harness, cap = '1000') => {
  const changed = await changeSettings(harness, approveUpTo(cap));
  if (changed.kind !== 'changed') throw new Error(`expected changed settings ${changed.kind}`);
};

afterEach(() => {
  removeFinancialDatabases();
});

describe('messaging decision settings changes', () => {
  it('replaces the mode and cap through a fresh signed challenge bound to the exact settings and weakness revision 2, and audits the new mode and cap', async () => {
    const result = await withHarness(async (harness) => {
      const before = await channelVersion(harness);
      const changed = await changeSettings(harness, approveUpTo('1000'));
      return {
        before,
        changed,
        view: await run(harness.channels.read({ humanId: enrolledHuman })),
        audit: await auditRows(harness, 'messaging.channel.decision-settings-changed'),
      };
    });

    expect(result.changed).toEqual({
      kind: 'changed',
      channelId: `mch_${'a'.repeat(32)}`,
      version: result.before + 1,
    });
    expect(result.view[0]?.decisionSettings).toEqual({
      kind: 'approve_and_reject',
      cap: { kind: 'bounded', amount: '1000' },
    });
    expect(result.audit).toHaveLength(1);
    expect(evidenceOf(result.audit[0]?.evidence_json)).toMatchObject({
      channelId: `mch_${'a'.repeat(32)}`,
      channelKind: 'telegram',
      mode: 'approve_and_reject',
      cap: { kind: 'bounded', amount: '1000' },
    });
    expect(result.audit[0]?.actor_id).toBe('human-1');
  });

  it('refuses a settings change whose challenge was signed for other settings and changes nothing', async () => {
    const result = await withHarness(async (harness) => ({
      changed: await changeSettings(harness, approveUpTo('100000'), {
        signedSettings: approveUpTo('1000'),
      }),
      view: await run(harness.channels.read({ humanId: enrolledHuman })),
      audit: await auditRows(harness, 'messaging.channel.decision-settings-changed'),
    }));

    expect(result.changed).toEqual({ kind: 'authentication_required' });
    expect(result.view[0]?.decisionSettings).toEqual({ kind: 'notify' });
    expect(result.audit).toHaveLength(0);
  });

  it.each([
    messagingWeaknessStatementRevision('telegram') - 1,
    messagingWeaknessStatementRevision('telegram') + 1,
  ])(
    'refuses a settings change that carries weakness statement revision %s and changes nothing',
    async (weaknessRevision) => {
      const result = await withHarness(async (harness) => ({
        changed: await changeSettings(harness, settings({ kind: 'reject' }), { weaknessRevision }),
        view: await run(harness.channels.read({ humanId: enrolledHuman })),
      }));

      expect(result.changed).toEqual({ kind: 'weakness_revision_stale' });
      expect(result.view[0]?.decisionSettings).toEqual({ kind: 'notify' });
    },
  );

  it('refuses a settings change against an earlier channel version and changes nothing', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      return {
        changed: await changeSettings(harness, settings({ kind: 'notify' }), {
          expectedVersion: (await channelVersion(harness)) - 1,
        }),
        view: await run(harness.channels.read({ humanId: enrolledHuman })),
      };
    });

    expect(result.changed).toEqual({ kind: 'channel_changed' });
    expect(result.view[0]?.decisionSettings).toEqual({
      kind: 'approve_and_reject',
      cap: { kind: 'bounded', amount: '1000' },
    });
  });

  it('raises a paired phone to approvals under the phone weakness statement, and refuses the revision of the Telegram one', async () => {
    const result = await withHarness(async (harness) => {
      const phoneId = MessagingChannelIdSchema.parse(`mch_${'d'.repeat(32)}`);
      await harness.financial.write((context) => {
        createPairedPhoneChannel(context, {
          access: harness.financial.access,
          channelId: phoneId,
          humanId: enrolledHuman,
          name: PairedPhoneNameSchema.parse('Phone'),
          link: {
            phoneKey: PairedPhoneKeySchema.parse(`${'B'.repeat(42)}A`),
            deviceTokenHash: PairedPhoneDeviceTokenHashSchema.parse(`${'b'.repeat(42)}A`),
            relayCredentialHandle: RelayCredentialHandleSchema.parse(`rcr_${'d'.repeat(32)}`),
          },
          recordedAt: iso(financialStart),
        });
      });
      const onTelegramRevision = await changeSettings(harness, approveUpTo('1000'), {
        channelId: phoneId,
        expectedVersion: 1,
        weaknessRevision: messagingWeaknessStatementRevision('telegram'),
      });
      const changed = await changeSettings(harness, approveUpTo('1000'), {
        channelId: phoneId,
        expectedVersion: 1,
        weaknessRevision: messagingWeaknessStatementRevision('paired-phone'),
      });
      return {
        onTelegramRevision,
        changed,
        view: await run(harness.channels.read({ humanId: enrolledHuman, channelId: phoneId })),
        audit: await auditRows(harness, 'messaging.channel.decision-settings-changed'),
      };
    });

    expect(result.onTelegramRevision).toEqual({ kind: 'weakness_revision_stale' });
    expect(result.changed).toMatchObject({ kind: 'changed' });
    expect(result.view[0]).toMatchObject({
      channelKind: 'paired-phone',
      decisionSettings: { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '1000' } },
    });
    expect(result.audit).toHaveLength(1);
  });

  it('refuses the reduce operation for settings that allow a decision the current settings do not, and changes nothing', async () => {
    const result = await withHarness(async (harness) => ({
      reduced: await changeSettings(harness, settings({ kind: 'reject' }), {
        operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
      }),
      view: await run(harness.channels.read({ humanId: enrolledHuman })),
    }));

    expect(result.reduced).toEqual({ kind: 'not_a_reduction' });
    expect(result.view[0]?.decisionSettings).toEqual({ kind: 'notify' });
  });

  it('lowers the cap and then the mode through the reduce operation, each with its own fresh challenge', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const lowered = await changeSettings(harness, approveUpTo('500'), {
        operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
      });
      const off = await changeSettings(harness, settings({ kind: 'notify' }), {
        operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
      });
      return {
        lowered,
        off,
        view: await run(harness.channels.read({ humanId: enrolledHuman })),
        audit: (await auditRows(harness, 'messaging.channel.decision-settings-changed')).map(
          (row) => evidenceOf(row.evidence_json),
        ),
      };
    });

    expect(result.lowered.kind).toBe('changed');
    expect(result.off.kind).toBe('changed');
    expect(result.view[0]?.decisionSettings).toEqual({ kind: 'notify' });
    expect(result.audit).toEqual([
      matching.objectContaining({
        mode: 'approve_and_reject',
        cap: { kind: 'bounded', amount: '1000' },
      }),
      matching.objectContaining({
        mode: 'approve_and_reject',
        cap: { kind: 'bounded', amount: '500' },
      }),
      matching.objectContaining({
        channelId: `mch_${'a'.repeat(32)}`,
        channelKind: 'telegram',
        mode: 'notify',
        cap: null,
      }),
    ]);
  });

  it('refuses no per-action limit through the reduce operation, grants it through the change operation, and lowers it to a cap through the reduce operation', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const refused = await changeSettings(harness, approveWithoutLimit, {
        operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
      });
      const granted = await changeSettings(harness, approveWithoutLimit);
      const unbounded = await run(harness.channels.read({ humanId: enrolledHuman }));
      const lowered = await changeSettings(harness, approveUpTo('250'), {
        operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
      });
      return {
        refused,
        granted,
        unbounded,
        lowered,
        view: await run(harness.channels.read({ humanId: enrolledHuman })),
        audit: (await auditRows(harness, 'messaging.channel.decision-settings-changed')).map(
          (row) => evidenceOf(row.evidence_json),
        ),
      };
    });

    expect(result.refused).toEqual({ kind: 'not_a_reduction' });
    expect(result.granted.kind).toBe('changed');
    expect(result.unbounded[0]?.decisionSettings).toEqual({
      kind: 'approve_and_reject',
      cap: { kind: 'unbounded' },
    });
    expect(result.lowered.kind).toBe('changed');
    expect(result.view[0]?.decisionSettings).toEqual({
      kind: 'approve_and_reject',
      cap: { kind: 'bounded', amount: '250' },
    });
    expect(result.audit).toEqual([
      matching.objectContaining({ cap: { kind: 'bounded', amount: '1000' } }),
      matching.objectContaining({ mode: 'approve_and_reject', cap: { kind: 'unbounded' } }),
      matching.objectContaining({ cap: { kind: 'bounded', amount: '250' } }),
    ]);
  });

  it('retires only the references whose outcome a cap change and then a mode change remove', async () => {
    const result = await withHarness(async (harness) => {
      const small = await harness.propose('small', '100.5');
      const medium = await harness.propose('medium', '200');
      const large = await harness.propose('large', '900');
      await enableApprovals(harness);
      const delivered = await deliverOnce(harness);
      const tapOn = (action: ActionRow, outcome: 'approve' | 'reject') =>
        tap(harness, {
          reference: referenceOf(sentFor(delivered, action), outcome),
          messageId: sentFor(delivered, action).messageId,
        });
      await changeSettings(harness, approveUpTo('500'), {
        operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
      });
      const afterCapCut = {
        largeApprove: await tapOn(large, 'approve'),
        largeReject: await tapOn(large, 'reject'),
        smallApprove: await tapOn(small, 'approve'),
      };
      await changeSettings(harness, settings({ kind: 'reject' }), {
        operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
      });
      const afterModeChange = {
        mediumApprove: await tapOn(medium, 'approve'),
        mediumReject: await tapOn(medium, 'reject'),
      };
      return { afterCapCut, afterModeChange };
    });

    expect(result.afterCapCut).toEqual({
      largeApprove: { kind: 'reference_retired' },
      largeReject: matching.objectContaining({ kind: 'decided', outcome: 'rejected' }),
      smallApprove: matching.objectContaining({ kind: 'decided', outcome: 'approved_once' }),
    });
    expect(result.afterModeChange).toEqual({
      mediumApprove: { kind: 'reference_retired' },
      mediumReject: matching.objectContaining({ kind: 'decided', outcome: 'rejected' }),
    });
  });
});

describe('messaging decision buttons', () => {
  it('replaces the message without buttons with one that carries Approve and Reject once decisions turn on, and edits the old message once', async () => {
    const result = await withHarness(async (harness) => {
      const action = await harness.propose('turn-on');
      const first = await deliverOnce(harness);
      await enableApprovals(harness);
      const second = await deliverOnce(harness);
      const third = await deliverOnce(harness);
      const fourth = await deliverOnce(harness);
      return { action, first, second, third, fourth };
    });

    const original = sentFor(result.first, result.action).messageId;
    expect(result.first.work).toEqual([
      matching.objectContaining({ kind: 'send', offer: { kind: 'none' }, replaces: null }),
    ]);
    expect(result.second.work).toEqual([
      matching.objectContaining({
        kind: 'send',
        offer: { kind: 'approve_and_reject' },
        replaces: original,
      }),
    ]);
    expect(Object.keys(sentFor(result.second, result.action).references).sort()).toEqual([
      'approve',
      'reject',
    ]);
    expect(result.third.work).toEqual([
      matching.objectContaining({ kind: 'replaced', messageId: original, title: 'Buy 10 VTK-USD' }),
    ]);
    expect(result.fourth.work).toEqual([]);
  });

  it.each([
    ['a cap cut below the plan', approveUpTo('500'), { kind: 'reject', approve: 'above_cap' }],
    ['a lowering to notify', settings({ kind: 'notify' }), { kind: 'none' }],
  ])(
    'replaces a message whose buttons %s retires with one that carries only the allowed buttons, and edits the old message once',
    async (_label, lowered, offer) => {
      const result = await withHarness(async (harness) => {
        const action = await harness.propose('lowered', '900');
        await enableApprovals(harness);
        const first = await deliverOnce(harness);
        await changeSettings(harness, lowered, {
          operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
        });
        const second = await deliverOnce(harness);
        const third = await deliverOnce(harness);
        const fourth = await deliverOnce(harness);
        return { action, first, second, third, fourth };
      });

      const original = sentFor(result.first, result.action).messageId;
      expect(result.second.work).toEqual([
        matching.objectContaining({ kind: 'send', offer, replaces: original }),
      ]);
      expect(result.third.work).toEqual([
        matching.objectContaining({ kind: 'replaced', messageId: original }),
      ]);
      expect(result.fourth.work).toEqual([]);
    },
  );

  it.each([
    ['below the cap', '999.99', { kind: 'approve_and_reject' }],
    ['equal to the cap', '1000', { kind: 'approve_and_reject' }],
    ['above the cap', '1000.01', { kind: 'reject', approve: 'above_cap' }],
  ])('offers a plan %s the outcomes the inclusive cap allows', async (_label, notional, offer) => {
    const work = await withHarness(async (harness) => {
      await enableApprovals(harness);
      await harness.propose('cap-boundary', notional);
      return run(harness.deliveries.deliveryWork());
    });

    expect(work).toEqual([matching.objectContaining({ kind: 'send', offer })]);
  });

  it('offers Reject only for a plan whose notice cannot show every terms line', async () => {
    const work = await withHarness(async (harness) => {
      harness.fits.current = false;
      await enableApprovals(harness);
      await harness.propose('shortened');
      return run(harness.deliveries.deliveryWork());
    });

    expect(work).toEqual([
      matching.objectContaining({
        kind: 'send',
        offer: { kind: 'reject', approve: 'not_offered' },
      }),
    ]);
  });

  it('refuses a reference whose message ID was never recorded, then retires it and sends a new message', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('lost-send');
      const work = await run(harness.deliveries.deliveryWork());
      const item = work[0];
      if (item === undefined) throw new Error('expected a send');
      const issued = await run(
        harness.deliveries.issueReferences({
          channelId: item.target.channelId,
          subject: item.subject,
          outcomes: ['approve', 'reject'],
        }),
      );
      if (issued.kind !== 'issued') throw new Error('expected issued references');
      const approve = issued.references.find((reference) => reference.outcome === 'approve');
      if (approve === undefined) throw new Error('expected an approve reference');
      const unbound = await tap(harness, {
        reference: approve.reference,
        messageId: TelegramMessageIdSchema.parse(1),
      });
      const resent = await deliverOnce(harness);
      const stale = await tap(harness, {
        reference: approve.reference,
        messageId: sentFor(resent, action).messageId,
      });
      return { unbound, resent, stale, action: await actionOf(harness, action) };
    });

    expect(result.unbound).toEqual({ kind: 'refused' });
    expect(result.resent.work).toEqual([
      matching.objectContaining({
        kind: 'send',
        offer: { kind: 'approve_and_reject' },
        replaces: null,
      }),
    ]);
    expect(result.stale).toEqual({ kind: 'refused' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });
});

describe('messaging channel decisions', () => {
  it('approves from an Approve tap with the same approval validity and policy pin as a CLI approval, and audits messaging-activation with the channel kind and ID', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const tapped = await harness.propose('tapped');
      const cli = await harness.propose('cli');
      const delivered = await deliverOnce(harness);
      const auditBefore = await auditCount(harness);
      const decided = await tap(harness, {
        reference: referenceOf(sentFor(delivered, tapped), 'approve'),
        messageId: sentFor(delivered, tapped).messageId,
      });
      const auditAdded = (await auditCount(harness)) - auditBefore;
      const cliDecided = await (await beginCliDecision(harness, cli))('approved_once');
      const read = (action: ActionRow) =>
        harness.financial.write((context) =>
          readProposalDecision(context, {
            access: harness.financial.access,
            actionId: action.record.id,
          }),
        );
      return {
        decided,
        cliDecided,
        tappedAction: await actionOf(harness, tapped),
        tappedDecision: await read(tapped),
        cliDecision: await read(cli),
        auditAdded,
        decisionAudit: (await auditRows(harness, 'authority.proposal-decision.decided')).map(
          (entry) => String(entry.evidence_json),
        ),
        references: Object.values(sentFor(delivered, tapped).references),
      };
    });

    expect(result.decided).toEqual({
      kind: 'decided',
      outcome: 'approved_once',
      actionId: result.tappedAction.record.id,
      assignmentVersion: 1,
      title: 'Buy 10 VTK-USD',
    });
    expect(result.cliDecided).toBe('decided');
    expect(result.tappedAction.record.state).toBe('scheduled');
    expect(result.tappedAction.record.coverage).toEqual({ kind: 'human_approval' });
    const offset = (decision: typeof result.tappedDecision) =>
      decision?.outcome === 'approved_once' && decision.approvalValidUntil !== null
        ? Date.parse(decision.approvalValidUntil) - Date.parse(decision.recordedAt)
        : null;
    expect(offset(result.tappedDecision)).not.toBeNull();
    expect(offset(result.tappedDecision)).toBe(offset(result.cliDecision));
    expect(result.cliDecision).toMatchObject({ pinnedPolicyRevision: null });
    expect(result.tappedDecision).toMatchObject({
      pinnedPolicyRevision: null,
      proof: {
        kind: 'messaging',
        messagingChannelId: `mch_${'a'.repeat(32)}`,
        channelKind: 'telegram',
        methodClass: 'messaging-activation',
      },
    });
    expect(result.auditAdded).toBe(1);
    const tappedEvidence = evidenceOf(result.decisionAudit[0]);
    expect(tappedEvidence).toMatchObject({
      actionId: result.tappedAction.record.id,
      outcome: 'approved_once',
      methodClass: 'messaging-activation',
      channelKind: 'telegram',
      messagingChannelId: `mch_${'a'.repeat(32)}`,
    });
    for (const evidence of result.decisionAudit) {
      for (const reference of result.references) {
        expect(evidence).not.toContain(reference);
        expect(evidence).not.toContain(sha256(reference));
      }
      expect(evidence).not.toContain(String(enrolledUser));
    }
  });

  it('denies the proposal from a Reject tap', async () => {
    const result = await withHarness(async (harness) => {
      await changeSettings(harness, settings({ kind: 'reject' }));
      const action = await harness.propose('reject');
      const delivered = await deliverOnce(harness);
      return {
        decided: await tap(harness, {
          reference: referenceOf(sentFor(delivered, action), 'reject'),
          messageId: sentFor(delivered, action).messageId,
        }),
        action: await actionOf(harness, action),
        offered: Object.keys(sentFor(delivered, action).references),
      };
    });

    expect(result.offered).toEqual(['reject']);
    expect(result.decided).toMatchObject({ kind: 'decided', outcome: 'rejected' });
    expect(result.action.record).toMatchObject({ state: 'denied', terminalCause: 'rejected' });
  });

  it('reports a repeated tap as already decided and changes nothing, and refuses the other button on the same message as retired', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('repeat');
      const delivered = await deliverOnce(harness);
      const message = sentFor(delivered, action);
      await tap(harness, {
        reference: referenceOf(message, 'approve'),
        messageId: message.messageId,
      });
      const decidedAction = await actionOf(harness, action);
      const auditBefore = await auditCount(harness);
      const repeated = await tap(harness, {
        reference: referenceOf(message, 'approve'),
        messageId: message.messageId,
      });
      const other = await tap(harness, {
        reference: referenceOf(message, 'reject'),
        messageId: message.messageId,
      });
      return {
        repeated,
        other,
        decidedAction,
        after: await actionOf(harness, action),
        auditAdded: (await auditCount(harness)) - auditBefore,
      };
    });

    expect(result.repeated).toEqual({ kind: 'already_decided' });
    expect(result.other).toEqual({ kind: 'reference_retired' });
    expect(result.after).toEqual(result.decidedAction);
    expect(result.auditAdded).toBe(0);
  });

  it.each([
    ['from another Telegram user', { platformUserId: 4_299_999 }],
    ['from another chat', { chatId: 4_288_888 }],
    ['that carries the reference on another message', { otherMessage: true }],
    ['that carries an unknown reference', { reference: 'ZZZZZZZZZZZZZZZZZZZZZZ' }],
  ] as const)(
    'refuses a tap %s and leaves the proposal awaiting approval',
    async (_label, change) => {
      const result = await withHarness(async (harness) => {
        await enableApprovals(harness);
        const action = await harness.propose('mismatch');
        const delivered = await deliverOnce(harness);
        const message = sentFor(delivered, action);
        return {
          refused: await tap(harness, {
            reference: 'reference' in change ? change.reference : referenceOf(message, 'approve'),
            messageId:
              'otherMessage' in change ? TelegramMessageIdSchema.parse(999) : message.messageId,
            ...('platformUserId' in change ? { platformUserId: change.platformUserId } : {}),
            ...('chatId' in change ? { chatId: change.chatId } : {}),
          }),
          action: await actionOf(harness, action),
          decision: await harness.financial.write((context) =>
            readProposalDecision(context, {
              access: harness.financial.access,
              actionId: action.record.id,
            }),
          ),
        };
      });

      expect(result.refused).toEqual({ kind: 'refused' });
      expect(result.action.record.state).toBe('awaiting_approval');
      expect(result.decision).toBeNull();
    },
  );

  it.each([
    ['from the enrolled user', enrolledUser],
    ['from another Telegram user', strangerUser],
  ])('refuses an unusable tap %s', async (_label, platformUserId) => {
    const results = await withHarness((harness) =>
      tapsOf(harness, [
        {
          kind: 'unusable',
          callbackQueryId: TelegramCallbackQueryIdSchema.parse('query-unusable'),
          platformUserId,
        },
      ]),
    );

    expect(results).toEqual([{ kind: 'refused' }]);
  });

  it('refuses a tap on a channel that has no enrolled user yet with the one fixed answer, as it refuses a stranger', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('not-enrolled');
      const delivered = await deliverOnce(harness);
      const pendingChannel = await harness.financial.write((context) => {
        const channelId = MessagingChannelIdSchema.parse(`mch_${'b'.repeat(32)}`);
        createMessagingChannel(context, {
          access: harness.financial.access,
          channelId,
          humanId: humanId('human-2'),
          bot: { botUserId: TelegramUserIdSchema.parse(7_000_002), botUsername: 'other_bot' },
          credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'b'.repeat(32)}`),
          startCodeHash: sha256('start-b'),
          startCodeExpiresAt: iso(financialStart + 600_000),
          recordedAt: iso(financialStart),
        });
        return channelId;
      });
      const committed = await run(
        harness.channels.commitPollBatch({
          channelId: pendingChannel,
          lastUpdateId: null,
          startCodes: [],
          taps: [
            {
              kind: 'decision',
              callbackQueryId: TelegramCallbackQueryIdSchema.parse('query-not-enrolled'),
              platformUserId: strangerUser,
              chatId: TelegramChatIdSchema.parse(strangerUser),
              messageId: sentFor(delivered, action).messageId,
              reference: MessagingDecisionReferenceSchema.parse(
                referenceOf(sentFor(delivered, action), 'approve'),
              ),
            },
          ],
        }),
      );
      return { committed, action: await actionOf(harness, action) };
    });

    expect(result.committed).toMatchObject({
      kind: 'committed',
      taps: [{ callbackQueryId: 'query-not-enrolled', result: { kind: 'refused' } }],
    });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('leaves a proposal decided once by an Approve tap when a CLI rejection follows it', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('tap-first');
      const delivered = await deliverOnce(harness);
      const message = sentFor(delivered, action);
      const decideInCli = await beginCliDecision(harness, action);
      const tapped = await tap(harness, {
        reference: referenceOf(message, 'approve'),
        messageId: message.messageId,
      });
      const cli = await decideInCli('rejected');
      return {
        tapped,
        cli,
        decisions: await decisionOutcomes(harness, action),
        action: await actionOf(harness, action),
      };
    });

    expect(result.tapped).toMatchObject({ kind: 'decided', outcome: 'approved_once' });
    expect(result.cli).toBe('action_stale');
    expect(result.decisions).toEqual(['approved_once']);
    expect(result.action.record.state).toBe('scheduled');
  });

  it('reports an Approve tap on a still-pending reference as already decided once a CLI rejection committed first, and changes nothing', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('cli-first');
      const delivered = await deliverOnce(harness);
      const message = sentFor(delivered, action);
      const cli = await (await beginCliDecision(harness, action))('rejected');
      const rejected = await actionOf(harness, action);
      const decisionAuditBefore = await auditRows(harness, 'authority.proposal-decision.decided');
      const tapped = await tap(harness, {
        reference: referenceOf(message, 'approve'),
        messageId: message.messageId,
      });
      return {
        cli,
        tapped,
        rejected,
        after: await actionOf(harness, action),
        decisions: await decisionOutcomes(harness, action),
        decisionAuditAdded:
          (await auditRows(harness, 'authority.proposal-decision.decided')).length -
          decisionAuditBefore.length,
      };
    });

    expect(result.cli).toBe('decided');
    expect(result.tapped).toEqual({ kind: 'already_decided' });
    expect(result.decisions).toEqual(['rejected']);
    expect(result.after).toEqual(result.rejected);
    expect(result.decisionAuditAdded).toBe(0);
  });

  it.each([
    [
      'its action version',
      (harness: Harness, action: ActionRow) =>
        harness.financial.write((context) => {
          transitionAction(context, {
            access: harness.financial.access,
            actionId: action.record.id,
            expectedVersion: action.record.version,
            next: { state: 'awaiting_approval', terminalCause: null, pendingReason: null },
            recordedAt: iso(financialStart),
          });
        }),
    ],
    [
      'its assigned human',
      (harness: Harness, action: ActionRow) =>
        harness.financial.execute(
          "UPDATE stendar_authority_proposal_assignments SET assigned_human_id = 'human-2' WHERE action_id = ? AND status = 'active'",
          [action.record.id],
        ),
    ],
    [
      'its assignment version and decision epoch',
      (harness: Harness, action: ActionRow) =>
        harness.financial.execute(
          "UPDATE stendar_authority_proposal_assignments SET assignment_version = 2, decision_epoch = 2 WHERE action_id = ? AND status = 'active'",
          [action.record.id],
        ),
    ],
    [
      'its material digest',
      (harness: Harness, action: ActionRow) =>
        harness.financial.execute(
          "UPDATE stendar_authority_proposal_assignments SET material_digest = ? WHERE action_id = ? AND status = 'active'",
          ['f'.repeat(64), action.record.id],
        ),
    ],
    [
      'the authority epoch its assignment carries',
      (harness: Harness, action: ActionRow) =>
        harness.financial.execute(
          "UPDATE stendar_authority_proposal_assignments SET human_authority_epoch = human_authority_epoch + 1 WHERE action_id = ? AND status = 'active'",
          [action.record.id],
        ),
    ],
    [
      "the assigned human's current authority epoch",
      (harness: Harness) =>
        harness.financial.execute(
          'UPDATE stendar_identity_humans SET authority_epoch = authority_epoch + 1 WHERE id = ?',
          [enrolledHuman],
        ),
    ],
  ] as const)(
    'refuses an Approve tap after %s changed since its reference was issued, counts it as a binding mismatch, records no decision, and leaves the proposal awaiting approval',
    async (_label, change) => {
      const result = await withHarness(async (harness) => {
        await enableApprovals(harness);
        const action = await harness.propose('binding');
        const delivered = await deliverOnce(harness);
        const message = sentFor(delivered, action);
        await change(harness, action);
        const tapped = await tap(harness, {
          reference: referenceOf(message, 'approve'),
          messageId: message.messageId,
        });
        const decisions = await decisionOutcomes(harness, action);
        const waiting = await actionOf(harness, action);
        harness.financial.readings.wallClockMilliseconds += 60_000;
        harness.financial.readings.monotonicMilliseconds += 60_000;
        await tapsOf(harness, []);
        await tapsOf(harness, []);
        return {
          tapped,
          decisions,
          action: waiting,
          refusals: (await auditRows(harness, 'messaging.tap.refused')).map((row) =>
            evidenceOf(row.evidence_json),
          ),
        };
      });

      expect(result.tapped).toEqual({ kind: 'refused' });
      expect(result.refusals).toEqual([
        matching.objectContaining({ reason: 'binding_mismatch', count: 1 }),
      ]);
      expect(result.decisions).toEqual([]);
      expect(result.action.record.state).toBe('awaiting_approval');
    },
  );

  it('reports not allowed for an Approve tap when a cap cut below the plan commits after the read pass offered Approve and before the tap, and leaves the proposal waiting', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('cap-cut', '900');
      const [item] = await run(harness.deliveries.deliveryWork());
      if (item?.kind !== 'send') throw new Error('expected a send');
      await changeSettings(harness, approveUpTo('500'), {
        operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
      });
      const record = { channelId: item.target.channelId, subject: item.subject };
      const issued = await run(
        harness.deliveries.issueReferences({ ...record, outcomes: ['approve', 'reject'] }),
      );
      if (issued.kind !== 'issued') throw new Error(`expected issued references ${issued.kind}`);
      const messageId = harness.nextMessageId();
      await run(
        harness.deliveries.recordSent({
          ...record,
          messageId,
          referenceIds: issued.references.map((reference) => reference.referenceId),
          replaces: null,
          paused: false,
        }),
      );
      const approve = issued.references.find((reference) => reference.outcome === 'approve');
      if (approve === undefined) throw new Error('expected an approve reference');
      return {
        offered: item.offer,
        tapped: await tap(harness, { reference: approve.reference, messageId }),
        decisions: await decisionOutcomes(harness, action),
        action: await actionOf(harness, action),
      };
    });

    expect(result.offered).toEqual({ kind: 'approve_and_reject' });
    expect(result.tapped).toEqual({ kind: 'not_allowed' });
    expect(result.decisions).toEqual([]);
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('applies a due plan expiry before a tap and reports the approval as expired', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('expired');
      const delivered = await deliverOnce(harness);
      for (let elapsed = 0; elapsed < 900_000; elapsed += 60_000) {
        await advanceClock(harness, 60_000);
        await tapsOf(harness, []);
      }
      return {
        expired: await tap(harness, {
          reference: referenceOf(sentFor(delivered, action), 'approve'),
          messageId: sentFor(delivered, action).messageId,
        }),
        action: await actionOf(harness, action),
      };
    });

    expect(result.expired).toEqual({ kind: 'approval_expired' });
    expect(result.action.record).toMatchObject({
      state: 'plan_stale',
      terminalCause: 'plan_expired',
    });
  });

  it.each([
    ['while an emergency stop covers the plan', false],
    ['after the emergency stop that covered the plan was lifted', true],
  ])(
    'refuses an Approve tap %s, as a CLI approval is refused, names the stop as the reason, and leaves the proposal waiting',
    async (_when, isLifted) => {
      const result = await withHarness(async (harness) => {
        await enableApprovals(harness);
        const action = await harness.propose('stopped');
        const delivered = await deliverOnce(harness);
        await recordSelfStop(harness);
        if (isLifted) {
          await seedAgentInWorkspace(harness.financial, 'agent-1', 'default');
          await resume(harness.financial, selfScope('agent-1'), 'lift');
        }
        return {
          stopped: await tap(harness, {
            reference: referenceOf(sentFor(delivered, action), 'approve'),
            messageId: sentFor(delivered, action).messageId,
          }),
          action: await actionOf(harness, action),
        };
      });

      expect(result.stopped).toEqual({ kind: 'emergency_stop' });
      expect(result.action.record.state).toBe('awaiting_approval');
    },
  );

  it.each([
    ['an Approve tap while the stop is in force', 'approve', false, false],
    ['an Approve tap after the stop is lifted', 'approve', true, false],
    ['a Reject tap', 'reject', false, false],
    ['an Approve tap on a button that Stendar already retired', 'approve', false, true],
    ['a Reject tap on a button that Stendar already retired', 'reject', true, true],
  ] as const)(
    'names the stop that cancelled the action to %s',
    async (_tap, outcome, isResumed, isRetired) => {
      const result = await withHarness(async (harness) => {
        await enableApprovals(harness);
        const action = await harness.propose('stopped');
        const delivered = await deliverOnce(harness);
        await seedAgentInWorkspace(harness.financial, 'agent-1', 'default');
        const scope = selfScope('agent-1');
        await stop(harness.financial, stopInput(stoppingAgent, scope, 'self-stop-1'));
        if (isResumed) await resume(harness.financial, scope, 'lift');
        if (isRetired) await run(harness.deliveries.deliveryWork());
        return {
          answered: await tap(harness, {
            reference: referenceOf(sentFor(delivered, action), outcome),
            messageId: sentFor(delivered, action).messageId,
          }),
          action: await actionOf(harness, action),
        };
      });

      expect(result.answered).toEqual({ kind: 'emergency_stop' });
      expect(result.action.record.state).toBe('cancelled');
    },
  );

  it('names the stop to another tap on an approval that the stop cancelled before it started', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('approved');
      const delivered = await deliverOnce(harness);
      const approve = {
        reference: referenceOf(sentFor(delivered, action), 'approve'),
        messageId: sentFor(delivered, action).messageId,
      };
      const first = await tap(harness, approve);
      await seedAgentInWorkspace(harness.financial, 'agent-1', 'default');
      await stop(harness.financial, stopInput(stoppingAgent, selfScope('agent-1'), 'self-stop-1'));
      return {
        first,
        second: await tap(harness, approve),
        action: await actionOf(harness, action),
      };
    });

    expect(result.first).toMatchObject({ kind: 'decided', outcome: 'approved_once' });
    expect(result.second).toEqual({ kind: 'emergency_stop' });
    expect(result.action.record.state).toBe('cancelled');
  });

  it('names the stop that holds the action to an Approve tap on a button that a settings change retired', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('held');
      const delivered = await deliverOnce(harness);
      await recordSelfStop(harness);
      await enableApprovals(harness, '1');
      const { messageId } = sentFor(delivered, action);
      const tapped = (outcome: 'approve' | 'reject') =>
        tap(harness, { reference: referenceOf(sentFor(delivered, action), outcome), messageId });
      return {
        approve: await tapped('approve'),
        reject: await tapped('reject'),
      };
    });

    expect(result.approve).toEqual({ kind: 'emergency_stop' });
    expect(result.reject).toMatchObject({ kind: 'decided', outcome: 'rejected' });
  });

  it.each([
    [
      'whether a stop holds the action',
      'DROP TRIGGER stendar_authority_emergency_standings_follows_records',
      "UPDATE stendar_authority_emergency_standings SET stop_number = 'none'",
    ],
    [
      'who was asked to decide',
      'PRAGMA foreign_keys = OFF',
      "UPDATE stendar_authority_proposal_assignments SET material_digest = 'damaged'",
    ],
  ])('keeps the answer of a retired button when it cannot be read %s', async (_fact, ...damage) => {
    const answered = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('unreadable');
      const delivered = await deliverOnce(harness);
      await recordSelfStop(harness);
      await enableApprovals(harness, '1');
      await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
      for (const statement of damage) await harness.financial.execute(statement);
      return tap(harness, {
        reference: referenceOf(sentFor(delivered, action), 'approve'),
        messageId: sentFor(delivered, action).messageId,
      });
    });

    expect(answered).toEqual({ kind: 'reference_retired' });
  });

  const damagedAssignment = [
    "UPDATE stendar_authority_proposal_assignments SET material_digest = 'damaged' WHERE action_id = ?",
  ];

  it.each([
    {
      fact: 'who was asked about a proposal that a stop ended',
      stopped: 'ended',
      damage: damagedAssignment,
      answer: 'unreadable',
    },
    {
      fact: 'who was asked about a waiting proposal',
      stopped: 'held',
      damage: damagedAssignment,
      answer: 'unreadable',
    },
    {
      fact: 'the plan of a waiting proposal',
      stopped: 'held',
      damage: [
        "UPDATE stendar_actions_plans SET effect_facts_json = json_remove(effect_facts_json, '$.bindingId') WHERE id = (SELECT plan_id FROM stendar_actions_records WHERE id = ?)",
      ],
      answer: 'unreadable',
    },
    {
      fact: 'whether a stop holds a waiting proposal',
      stopped: 'held',
      damage: [
        'DROP TRIGGER stendar_authority_emergency_standings_follows_records',
        "UPDATE stendar_authority_emergency_standings SET stop_number = 'none' WHERE ? <> ''",
      ],
      answer: 'unreadable',
    },
    {
      fact: 'whether a waiting proposal came before a stop that was lifted',
      stopped: 'held',
      damage: [
        'DROP TRIGGER stendar_authority_emergency_standings_follows_records',
        "UPDATE stendar_authority_emergency_standings SET lifted_by = stop_id, lifted_number = stop_number + 1 WHERE ? <> ''",
        'DROP TRIGGER stendar_authority_emergency_action_numbers_kept_update',
        "UPDATE stendar_authority_emergency_action_numbers SET accepted_after = 'damaged' WHERE action_id = ?",
      ],
      answer: 'unreadable',
    },
    {
      fact: 'the policy that a waiting proposal has to meet',
      stopped: 'no',
      damage: [
        "INSERT INTO stendar_authority_policy_revisions (revision, document_json, document_digest, accepted_request_id, accepted_by_human_id, recorded_at) SELECT 2, 'damaged', 'damaged', ?, '', ''",
        'INSERT OR REPLACE INTO stendar_authority_active_policy (singleton, revision) VALUES (1, 2)',
      ],
      answer: 'unreadable',
    },
    {
      fact: 'how long an approval holds',
      stopped: 'no',
      damage: [
        "INSERT INTO stendar_authority_approval_settings (setting_key, validity_kind, milliseconds, version, set_by_human_id, recorded_at) SELECT 'global', 'milliseconds', 'damaged', 1, 'human-1', ? || ''",
      ],
      answer: 'unreadable',
    },
    {
      fact: 'the button that was tapped',
      stopped: 'no',
      damage: [
        "UPDATE stendar_authority_messaging_references SET assignment_version = 'damaged' WHERE action_id = ? AND outcome = 'approve'",
      ],
      answer: 'unreadable',
    },
    {
      fact: 'whose button was tapped',
      stopped: 'no',
      damage: [
        "UPDATE stendar_authority_messaging_references SET human_id = 'gar\u0001bage' WHERE action_id = ? AND outcome = 'approve'",
      ],
      answer: 'unreadable',
    },
    {
      fact: 'the title of a waiting proposal',
      stopped: 'no',
      damage: [
        "UPDATE stendar_authority_proposal_assignments SET material_json = '{}' WHERE action_id = ?",
      ],
      answer: 'unreadable',
    },
    {
      fact: 'who works on a proposal whose plan just expired',
      stopped: 'no',
      damage: [
        "UPDATE stendar_actions_plans SET valid_until = '2026-01-01T00:00:00.000Z' WHERE id = (SELECT plan_id FROM stendar_actions_records WHERE id = ?)",
        "INSERT INTO stendar_actions_claims (action_id, admission_epoch, execution_generation, instance_id, claimed_at, status) VALUES (?, 'damaged', 1, 'worker', '', 'active')",
      ],
      answer: 'action_stale',
    },
    {
      fact: 'what a person decided in the terminal',
      stopped: 'no',
      rejected: true,
      damage: [
        "UPDATE stendar_authority_proposal_decisions SET material_digest = 'damaged' WHERE action_id = ?",
      ],
      answer: 'unreadable',
    },
  ])(
    'answers an Approve tap when it cannot read $fact, and still decides the other tap that came with it',
    async ({ stopped, rejected = false, damage, answer }) => {
      const result = await withHarness(async (harness) => {
        await enableApprovals(harness);
        const damaged = await harness.propose('damaged');
        const other = await harness.propose('other');
        const delivered = await deliverOnce(harness);
        if (stopped !== 'no') await recordSelfStop(harness);
        if (stopped === 'ended') {
          await harness.financial.write((context) =>
            transitionAction(context, {
              access: harness.financial.access,
              actionId: damaged.record.id,
              expectedVersion: damaged.record.version,
              next: { state: 'cancelled', terminalCause: 'emergency_stop', pendingReason: null },
              recordedAt: iso(financialStart),
            }),
          );
        }
        if (rejected) await (await beginCliDecision(harness, damaged))('rejected');
        await harness.financial.execute('PRAGMA foreign_keys = OFF');
        await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
        for (const statement of damage) {
          await harness.financial.execute(
            statement,
            statement.includes('?') ? [damaged.record.id] : [],
          );
        }
        const tapOn = (action: ActionRow, outcome: 'approve' | 'reject'): MessagingTap => ({
          kind: 'decision',
          callbackQueryId: TelegramCallbackQueryIdSchema.parse(`query-${outcome}`),
          platformUserId: enrolledUser,
          chatId: enrolledChat,
          messageId: sentFor(delivered, action).messageId,
          reference: MessagingDecisionReferenceSchema.parse(
            referenceOf(sentFor(delivered, action), outcome),
          ),
        });
        const taps = await tapsOf(harness, [tapOn(damaged, 'approve'), tapOn(other, 'reject')]);
        const rows = await harness.financial.query(
          'SELECT state FROM stendar_actions_records WHERE id = ?',
          [damaged.record.id],
        );
        return { taps, state: rows[0]?.['state'] };
      });

      expect(result.taps).toMatchObject([
        { kind: answer },
        { kind: 'decided', outcome: 'rejected' },
      ]);
      expect(result.state).toBe(
        rejected ? 'denied' : stopped === 'ended' ? 'cancelled' : 'awaiting_approval',
      );
    },
  );

  it('decides no tap of a batch when the storage fails under one of them, and decides them all once it works again', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const first = await harness.propose('first');
      const second = await harness.propose('second');
      const delivered = await deliverOnce(harness);
      const taps = () =>
        tapsOf(
          harness,
          [second, first].map((action) => ({
            kind: 'decision' as const,
            callbackQueryId: TelegramCallbackQueryIdSchema.parse(`query-${action.record.id}`),
            platformUserId: enrolledUser,
            chatId: enrolledChat,
            messageId: sentFor(delivered, action).messageId,
            reference: MessagingDecisionReferenceSchema.parse(
              referenceOf(sentFor(delivered, action), 'reject'),
            ),
          })),
        );
      const movePlans = (from: string, to: string) =>
        harness.financial.execute(`ALTER TABLE ${from} RENAME TO ${to}`);
      await harness.financial.execute('PRAGMA legacy_alter_table = ON');
      await movePlans('stendar_actions_plans', 'elsewhere');
      const failed = await taps().then(
        () => 'decided',
        () => 'failed',
      );
      await movePlans('elsewhere', 'stendar_actions_plans');
      const states = await harness.financial.query(
        'SELECT DISTINCT state FROM stendar_actions_records',
      );
      return { failed, states, again: await taps() };
    });

    expect(result.failed).toBe('failed');
    expect(result.states).toEqual([{ state: 'awaiting_approval' }]);
    expect(result.again).toMatchObject([
      { kind: 'decided', outcome: 'rejected' },
      { kind: 'decided', outcome: 'rejected' },
    ]);
  });

  it('names no stop for an action that another person was asked to decide since', async () => {
    const answered = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('reassigned');
      const delivered = await deliverOnce(harness);
      await seedAgentInWorkspace(harness.financial, 'agent-1', 'default');
      await stop(harness.financial, stopInput(stoppingAgent, selfScope('agent-1'), 'self-stop-1'));
      await harness.financial.execute('PRAGMA foreign_keys = OFF');
      await harness.financial.execute(
        "UPDATE stendar_authority_proposal_assignments SET assigned_human_id = 'human-2' WHERE action_id = ?",
        [action.record.id],
      );
      return tap(harness, {
        reference: referenceOf(sentFor(delivered, action), 'approve'),
        messageId: sentFor(delivered, action).messageId,
      });
    });

    expect(answered).toEqual({ kind: 'action_stale' });
  });

  it('retires a reference that an earlier runtime instance issued', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('restart');
      const delivered = await deliverOnce(harness);
      const restarted = makeMessagingChannelPrograms({
        resource: harness.financial.resource,
        access: harness.financial.access,
        clock: harness.financial.clock,
        custody: unusedCustody,
        checkBot: () => Effect.die(new Error('decisions never check the bot')),
        clearButtons: () => Effect.die(new Error('decisions never clear buttons')),
        sessions: harness.sessions,
        runtimeInstanceId: 'runtime-after-restart',
      });
      const committed = await run(
        restarted.commitPollBatch({
          channelId: harness.channelId,
          lastUpdateId: null,
          startCodes: [],
          taps: [
            {
              kind: 'decision',
              callbackQueryId: TelegramCallbackQueryIdSchema.parse('query-restart'),
              platformUserId: enrolledUser,
              chatId: enrolledChat,
              messageId: sentFor(delivered, action).messageId,
              reference: MessagingDecisionReferenceSchema.parse(
                referenceOf(sentFor(delivered, action), 'approve'),
              ),
            },
          ],
        }),
      );
      return { committed, action: await actionOf(harness, action) };
    });

    expect(result.committed).toMatchObject({
      kind: 'committed',
      taps: [{ callbackQueryId: 'query-restart', result: { kind: 'reference_retired' } }],
    });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('commits nothing and reports clock uncertainty for a batch of taps while trusted time is uncertain', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('uncertain');
      const delivered = await deliverOnce(harness);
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
      const committed = await run(
        harness.channels.commitPollBatch({
          channelId: harness.channelId,
          lastUpdateId: null,
          startCodes: [],
          taps: [
            {
              kind: 'decision',
              callbackQueryId: TelegramCallbackQueryIdSchema.parse('query-uncertain'),
              platformUserId: enrolledUser,
              chatId: enrolledChat,
              messageId: sentFor(delivered, action).messageId,
              reference: MessagingDecisionReferenceSchema.parse(
                referenceOf(sentFor(delivered, action), 'approve'),
              ),
            },
          ],
        }),
      );
      return { committed, action: await actionOf(harness, action) };
    });

    expect(result.committed.kind).toBe('clock_uncertain');
    expect(result.action.record.state).toBe('awaiting_approval');
  });
});

const channelOf = (harness: Harness) =>
  harness.financial.write((context) => {
    const channel = readTelegramChannel(context, {
      access: harness.financial.access,
      channelId: harness.channelId,
    });
    if (channel === null) throw new Error('expected the channel');
    return channel;
  });

describe('messaging decisions while a token conflict holds', () => {
  it('refuses a still-pending reference with not_allowed while a conflict holds, keeps the proposal waiting, and keeps the decision settings as set', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('conflict-pending');
      const delivered = await deliverOnce(harness);
      await harness.financial.write((context) =>
        recordMessagingConflict(context, {
          access: harness.financial.access,
          channelId: harness.channelId,
          reason: 'webhook_set',
          recordedAt: iso(financialStart),
        }),
      );
      return {
        tapped: await tap(harness, {
          reference: referenceOf(sentFor(delivered, action), 'approve'),
          messageId: sentFor(delivered, action).messageId,
        }),
        action: await actionOf(harness, action),
        channel: await channelOf(harness),
      };
    });

    expect(result.tapped).toEqual({ kind: 'not_allowed' });
    expect(result.action.record.state).toBe('awaiting_approval');
    expect(result.channel.status).toMatchObject({
      state: 'active',
      settings: { kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '1000' } },
      conflict: { kind: 'detected', reason: 'webhook_set' },
    });
  });

  it('retires every reference when the conflict is recorded, so a tap decides nothing, and decides again on a fresh message once a token replace clears the conflict', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('conflict-cleared');
      const before = await deliverOnce(harness);
      await run(
        harness.channels.recordConflict({ channelId: harness.channelId, reason: 'second_poller' }),
      );
      const duringConflict = await tap(harness, {
        reference: referenceOf(sentFor(before, action), 'approve'),
        messageId: sentFor(before, action).messageId,
      });
      const pausedWork = await deliverOnce(harness);
      await harness.financial.write((context) => {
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
      await deliverOnce(harness);
      const after = await deliverOnce(harness);
      const decided = await tap(harness, {
        reference: referenceOf(sentFor(after, action), 'approve'),
        messageId: sentFor(after, action).messageId,
      });
      return {
        duringConflict,
        pausedOffers: pausedWork.work.flatMap((item) =>
          item.kind === 'send' ? [item.offer.kind] : [],
        ),
        decided,
        action: await actionOf(harness, action),
      };
    });

    expect(result.duringConflict).toEqual({ kind: 'reference_retired' });
    expect(result.pausedOffers).toEqual(['paused']);
    expect(result.decided).toMatchObject({ kind: 'decided', outcome: 'approved_once' });
    expect(result.action.record.state).toBe('scheduled');
  });
});

describe('refused tap audit', () => {
  it('writes one bounded audit record per messaging channel, reason, and minute with a count, after the minute ends, and never a reference, hash, user ID, or chat ID', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('probe');
      const delivered = await deliverOnce(harness);
      const message = sentFor(delivered, action);
      const reference = referenceOf(message, 'approve');
      const stranger = (index: number): MessagingTap => ({
        kind: 'decision',
        callbackQueryId: TelegramCallbackQueryIdSchema.parse(`query-stranger-${String(index)}`),
        platformUserId: strangerUser,
        chatId: TelegramChatIdSchema.parse(strangerUser),
        messageId: message.messageId,
        reference: MessagingDecisionReferenceSchema.parse(reference),
      });
      await tapsOf(harness, [stranger(1), stranger(2), stranger(3)]);
      await tapsOf(harness, [
        stranger(4),
        {
          kind: 'decision',
          callbackQueryId: TelegramCallbackQueryIdSchema.parse('query-wrong-message'),
          platformUserId: enrolledUser,
          chatId: enrolledChat,
          messageId: TelegramMessageIdSchema.parse(999),
          reference: MessagingDecisionReferenceSchema.parse(reference),
        },
      ]);
      const withinMinute = await auditRows(harness, 'messaging.tap.refused');
      harness.financial.readings.wallClockMilliseconds += 60_000;
      harness.financial.readings.monotonicMilliseconds += 60_000;
      await tapsOf(harness, []);
      await tapsOf(harness, []);
      return {
        withinMinute,
        flushed: await auditRows(harness, 'messaging.tap.refused'),
        reference,
      };
    });

    expect(result.withinMinute).toHaveLength(0);
    const evidence = result.flushed.map((row) => evidenceOf(row.evidence_json));
    expect(evidence).toHaveLength(2);
    expect(evidence).toEqual(
      matching.arrayContaining([
        matching.objectContaining({
          channelId: `mch_${'a'.repeat(32)}`,
          channelKind: 'telegram',
          reason: 'not_enrolled_user',
          count: 4,
          minuteStartedAt: iso(Math.floor(financialStart / 60_000) * 60_000),
        }),
        matching.objectContaining({ reason: 'binding_mismatch', count: 1 }),
      ]),
    );
    for (const row of result.flushed) {
      const text = String(row.evidence_json);
      expect(text).not.toContain(result.reference);
      expect(text).not.toContain(sha256(result.reference));
      expect(text).not.toContain(String(strangerUser));
      expect(text).not.toContain(String(enrolledChat));
    }
  });
});

const referenceStates = (harness: Harness) =>
  harness.financial.query(
    'SELECT message_id, outcome, state FROM stendar_authority_messaging_references WHERE channel_id = ? ORDER BY message_id, outcome',
    [harness.channelId],
  );

const advanceClocksApartWithoutTicks = (
  harness: Harness,
  progress: { readonly monotonic: number; readonly wall: number },
): void => {
  harness.financial.readings.monotonicMilliseconds += progress.monotonic;
  harness.financial.readings.wallClockMilliseconds += progress.wall;
};

const advanceClockWithoutTicks = (harness: Harness, milliseconds: number): void => {
  advanceClocksApartWithoutTicks(harness, { monotonic: milliseconds, wall: milliseconds });
};

const advanceClock = (harness: Harness, milliseconds: number): Promise<void> => {
  advanceClockWithoutTicks(harness, milliseconds);
  return recordTrustedCheckpoint(harness.financial);
};

describe('messaging decision references after a polling gap', () => {
  it('retires every earlier reference and answers the tap as retired when its batch is the first to commit more than 120 seconds after the last successful poll', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('gap-tap');
      const delivered = await deliverOnce(harness);
      const message = sentFor(delivered, action);
      await advanceClock(harness, 120_001);
      const tapped = await tap(harness, {
        reference: referenceOf(message, 'approve'),
        messageId: message.messageId,
      });
      return {
        tapped,
        states: await referenceStates(harness),
        action: await actionOf(harness, action),
        decisions: await decisionOutcomes(harness, action),
      };
    });

    expect(result.tapped).toEqual({ kind: 'reference_retired' });
    expect(result.states).toEqual([
      { message_id: 101, outcome: 'approve', state: 'retired' },
      { message_id: 101, outcome: 'reject', state: 'retired' },
    ]);
    expect(result.action.record.state).toBe('awaiting_approval');
    expect(result.decisions).toEqual([]);
  });

  it('retires every earlier reference when a batch without taps is the first to commit after a polling gap, so a later tap on the old message decides nothing', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('gap-empty-batch');
      const delivered = await deliverOnce(harness);
      const message = sentFor(delivered, action);
      await advanceClock(harness, 120_001);
      await tapsOf(harness, []);
      const statesAfterEmptyBatch = await referenceStates(harness);
      const tapped = await tap(harness, {
        reference: referenceOf(message, 'reject'),
        messageId: message.messageId,
      });
      return { statesAfterEmptyBatch, tapped, action: await actionOf(harness, action) };
    });

    expect(result.statesAfterEmptyBatch).toEqual([
      { message_id: 101, outcome: 'approve', state: 'retired' },
      { message_id: 101, outcome: 'reject', state: 'retired' },
    ]);
    expect(result.tapped).toEqual({ kind: 'reference_retired' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('decides a tap whose batch commits exactly 120 seconds after the last successful poll', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('gap-boundary');
      const delivered = await deliverOnce(harness);
      const message = sentFor(delivered, action);
      await advanceClock(harness, 120_000);
      return tap(harness, {
        reference: referenceOf(message, 'reject'),
        messageId: message.messageId,
      });
    });

    expect(result).toMatchObject({ kind: 'decided', outcome: 'rejected' });
  });
});

describe('messaging decision references that cannot be read', () => {
  const damaged = "UPDATE stendar_authority_messaging_references SET human_id = 'gar\u0001bage'";
  const damage = async (harness: Harness, statement: string, action: ActionRow) => {
    await harness.financial.execute('PRAGMA ignore_check_constraints = ON');
    await harness.financial.execute(statement, [action.record.id]);
  };
  const delivered = async (harness: Harness) => {
    await enableApprovals(harness);
    const first = await harness.propose('first');
    const second = await harness.propose('second');
    const messages = await deliverOnce(harness);
    const stateOf = async (action: ActionRow) => {
      const { messageId } = sentFor(messages, action);
      return Object.fromEntries<unknown>(
        (await referenceStates(harness))
          .filter((row) => row['message_id'] === messageId)
          .map((row) => [String(row['outcome']), row['state']]),
      );
    };
    const tapOn = (action: ActionRow, outcome: 'approve' | 'reject') => ({
      reference: referenceOf(sentFor(messages, action), outcome),
      messageId: sentFor(messages, action).messageId,
    });
    return { first, second, stateOf, tapOn };
  };

  it.each([
    ['its button', `${damaged} WHERE action_id = ? AND outcome = 'reject'`],
    [
      'the plan behind its button',
      "UPDATE stendar_actions_plans SET effect_facts_json = '{}' WHERE id = (SELECT plan_id FROM stendar_actions_records WHERE id = ?)",
    ],
  ])(
    'lets a user lower what a chat may approve when %s cannot be read, retires that button, and keeps the ones that are still allowed',
    async (_what, statement) => {
      await withHarness(async (harness) => {
        const { first, second, stateOf } = await delivered(harness);
        await damage(harness, statement, first);

        const changed = await changeSettings(harness, settings({ kind: 'reject' }), {
          operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
        });

        expect(changed.kind).toBe('changed');
        const [view] = await run(harness.channels.read({ humanId: enrolledHuman }));
        expect(view?.decisionSettings).toEqual({ kind: 'reject' });
        expect(await stateOf(first)).toEqual({ approve: 'retired', reject: 'retired' });
        expect(await stateOf(second)).toEqual({ approve: 'retired', reject: 'pending' });
      });
    },
  );

  it('retires every button after a polling gap when one cannot be read, and answers the tap on another', async () => {
    await withHarness(async (harness) => {
      const { first, second, stateOf, tapOn } = await delivered(harness);
      await damage(harness, `${damaged} WHERE action_id = ?`, first);
      await advanceClock(harness, 120_001);

      expect(await tap(harness, tapOn(second, 'approve'))).toEqual({ kind: 'reference_retired' });
      expect(await stateOf(first)).toEqual({ approve: 'retired', reject: 'retired' });
      expect(await stateOf(second)).toEqual({ approve: 'retired', reject: 'retired' });
    });
  });

  it('retires every button of the chat, and no other, when a batch without taps is the first after a polling gap and one button cannot be read', async () => {
    await withHarness(async (harness) => {
      const { first, second, stateOf } = await delivered(harness);
      const elsewhere = await harness.propose('elsewhere');
      const messages = await deliverOnce(harness);
      harness.financial.resource.alter((database) => {
        database.pragma('foreign_keys = OFF');
        database
          .prepare(
            'UPDATE stendar_authority_messaging_references SET channel_id = ? WHERE action_id = ?',
          )
          .run(`mch_${'e'.repeat(32)}`, elsewhere.record.id);
      });
      await damage(harness, `${damaged} WHERE action_id = ?`, first);
      await advanceClock(harness, 120_001);

      await tapsOf(harness, []);

      expect(sentFor(messages, elsewhere).messageId).toBeGreaterThan(0);
      expect(await stateOf(first)).toEqual({ approve: 'retired', reject: 'retired' });
      expect(await stateOf(second)).toEqual({ approve: 'retired', reject: 'retired' });
      expect(
        await harness.financial.query(
          'SELECT state FROM stendar_authority_messaging_references WHERE action_id = ?',
          [elsewhere.record.id],
        ),
      ).toEqual([{ state: 'pending' }, { state: 'pending' }]);
    });
  });

  it('records a newer message when a button of the older one cannot be read, and retires the buttons of the older one alone', async () => {
    await withHarness(async (harness) => {
      const { first, second, stateOf, tapOn } = await delivered(harness);
      await damage(harness, `${damaged} WHERE action_id = ? AND outcome = 'reject'`, first);

      await run(
        harness.deliveries.recordSent({
          channelId: harness.channelId,
          subject: { actionId: first.record.id, assignmentVersion: 1 },
          messageId: harness.nextMessageId(),
          referenceIds: [],
          replaces: tapOn(first, 'approve').messageId,
          paused: false,
        }),
      );

      expect(await stateOf(first)).toEqual({ approve: 'retired', reject: 'retired' });
      expect(await stateOf(second)).toEqual({ approve: 'pending', reject: 'pending' });
    });
  });

  it('retires a button that cannot be read when the clock is checked for a jump, and keeps the others', async () => {
    await withHarness(async (harness) => {
      const { first, second, stateOf } = await delivered(harness);
      await damage(harness, `${damaged} WHERE action_id = ? AND outcome = 'reject'`, first);

      await run(harness.deliveries.retireAfterDiscontinuity());

      expect(await stateOf(first)).toEqual({ approve: 'pending', reject: 'retired' });
      expect(await stateOf(second)).toEqual({ approve: 'pending', reject: 'pending' });
    });
  });

  it('decides a tap when the other button of its message cannot be read, and retires that button', async () => {
    await withHarness(async (harness) => {
      const { first, second, stateOf, tapOn } = await delivered(harness);
      await damage(harness, `${damaged} WHERE action_id = ? AND outcome = 'reject'`, first);

      expect(await tap(harness, tapOn(first, 'approve'))).toMatchObject({
        kind: 'decided',
        outcome: 'approved_once',
      });
      expect(await stateOf(first)).toEqual({ approve: 'consumed', reject: 'retired' });
      expect(await stateOf(second)).toEqual({ approve: 'pending', reject: 'pending' });
    });
  });

  it('records that another program polls the chat when a button cannot be read, and retires every button', async () => {
    await withHarness(async (harness) => {
      const { first, second, stateOf } = await delivered(harness);
      await damage(harness, `${damaged} WHERE action_id = ?`, first);

      await run(
        harness.channels.recordConflict({ channelId: harness.channelId, reason: 'second_poller' }),
      );

      expect(await stateOf(first)).toEqual({ approve: 'retired', reject: 'retired' });
      expect(await stateOf(second)).toEqual({ approve: 'retired', reject: 'retired' });
    });
  });
});

describe('messaging decision references after a trusted-time discontinuity', () => {
  it('retires every earlier reference and answers the tap as retired when trusted time shows a host resume that the trusted-time tick has not recorded yet', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('host-resumed');
      const delivered = await deliverOnce(harness);
      const message = sentFor(delivered, action);
      advanceClockWithoutTicks(harness, 60_001);
      const tapped = await tap(harness, {
        reference: referenceOf(message, 'approve'),
        messageId: message.messageId,
      });
      return {
        tapped,
        states: await referenceStates(harness),
        action: await actionOf(harness, action),
      };
    });

    expect(result.tapped).toEqual({ kind: 'reference_retired' });
    expect(result.states).toEqual([
      { message_id: 101, outcome: 'approve', state: 'retired' },
      { message_id: 101, outcome: 'reject', state: 'retired' },
    ]);
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('retires every earlier reference and answers the tap as retired when no trusted clock checkpoint is stored', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('missing-checkpoint');
      const delivered = await deliverOnce(harness);
      const message = sentFor(delivered, action);
      await harness.financial.execute('DELETE FROM stendar_lifecycle_trusted_time_checkpoints');
      const tapped = await tap(harness, {
        reference: referenceOf(message, 'approve'),
        messageId: message.messageId,
      });
      return {
        tapped,
        states: await referenceStates(harness),
        action: await actionOf(harness, action),
      };
    });

    expect(result.tapped).toEqual({ kind: 'reference_retired' });
    expect(result.states).toEqual([
      { message_id: 101, outcome: 'approve', state: 'retired' },
      { message_id: 101, outcome: 'reject', state: 'retired' },
    ]);
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('decides a tap when trusted time is exactly 60 seconds past the recorded trusted clock checkpoint', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('host-resumed-boundary');
      const delivered = await deliverOnce(harness);
      const message = sentFor(delivered, action);
      advanceClockWithoutTicks(harness, 60_000);
      return tap(harness, {
        reference: referenceOf(message, 'reject'),
        messageId: message.messageId,
      });
    });

    expect(result).toMatchObject({ kind: 'decided', outcome: 'rejected' });
  });

  it.each([
    { monotonic: 60_001, wall: 59_001 },
    { monotonic: 60_001, wall: 60_000 },
    { monotonic: 61_000, wall: 60_000 },
    { monotonic: 61_000, wall: 60_001 },
  ])(
    'retires every earlier reference, answers the tap as retired and records no decision when trusted time shows a host resume of $monotonic ms monotonic progress with $wall ms wall progress that the trusted-time tick has not recorded yet',
    async (progress) => {
      const result = await withHarness(async (harness) => {
        await enableApprovals(harness);
        const action = await harness.propose('host-resumed-band');
        const message = sentFor(await deliverOnce(harness), action);
        advanceClocksApartWithoutTicks(harness, progress);
        const tapped = await tap(harness, {
          reference: referenceOf(message, 'approve'),
          messageId: message.messageId,
        });
        return {
          tapped,
          states: await referenceStates(harness),
          action: await actionOf(harness, action),
          decisions: await decisionOutcomes(harness, action),
        };
      });

      expect(result.tapped).toEqual({ kind: 'reference_retired' });
      expect(result.states).toEqual([
        { message_id: 101, outcome: 'approve', state: 'retired' },
        { message_id: 101, outcome: 'reject', state: 'retired' },
      ]);
      expect(result.action.record.state).toBe('awaiting_approval');
      expect(result.decisions).toEqual([]);
    },
  );

  it('decides a tap when trusted time shows exactly 60 seconds of monotonic progress, which is no host resume, with 59 seconds of wall progress past the recorded trusted clock checkpoint', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('host-resumed-band-below');
      const message = sentFor(await deliverOnce(harness), action);
      advanceClocksApartWithoutTicks(harness, { monotonic: 60_000, wall: 59_000 });
      return tap(harness, {
        reference: referenceOf(message, 'reject'),
        messageId: message.messageId,
      });
    });

    expect(result).toMatchObject({ kind: 'decided', outcome: 'rejected' });
  });
});

const recordObservedCheckpoint = (
  harness: Harness,
  epoch: string = financialEpoch,
): Promise<void> =>
  run(
    harness.financial.resource.write((context) => {
      const { access, readings } = harness.financial;
      return Effect.asVoid(
        refreshTrustedTimeOnContext(context, {
          access,
          clock: {
            wallClockNow: () => Effect.sync(() => readings.wallClockMilliseconds),
            monotonicNow: () => Effect.sync(() => readings.monotonicMilliseconds),
            monotonicEpoch: () => Effect.succeed(monotonicEpoch(epoch)),
          },
        }),
      );
    }),
  );

const failReferenceRetirement = (
  harness: Harness,
  onlyOutcome: 'approve' | null = null,
): Promise<void> =>
  harness.financial.execute(
    `CREATE TRIGGER fail_reference_retirement BEFORE UPDATE ON stendar_authority_messaging_references WHEN NEW.state = 'retired'${onlyOutcome === null ? '' : ` AND OLD.outcome = '${onlyOutcome}'`} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
  );

const restartedChannels = (harness: Harness, epoch: string): MessagingChannelPrograms => {
  const clock: TrustedClockResource = {
    ...harness.financial.clock,
    monotonicEpoch: () => Effect.succeed(monotonicEpoch(epoch)),
  };
  return makeMessagingChannelPrograms({
    resource: harness.financial.resource,
    access: harness.financial.access,
    clock,
    custody: unusedCustody,
    checkBot: () => Effect.die(new Error('decisions never check the bot')),
    clearButtons: () => Effect.die(new Error('decisions never clear buttons')),
    sessions: harness.sessions,
    runtimeInstanceId: runtime,
  });
};

describe('messaging decision references bound to the trusted-time discontinuity count', () => {
  it('answers a tap on a reference issued before a recorded host resume as retired and keeps the proposal awaiting approval when the retirement that resume owes never ran', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('recorded-resume');
      const message = sentFor(await deliverOnce(harness), action);
      advanceClockWithoutTicks(harness, 61_000);
      await recordObservedCheckpoint(harness);
      const tapped = await tap(harness, {
        reference: referenceOf(message, 'approve'),
        messageId: message.messageId,
      });
      return {
        tapped,
        action: await actionOf(harness, action),
        decisions: await decisionOutcomes(harness, action),
      };
    });

    expect(result.tapped).toEqual({ kind: 'reference_retired' });
    expect(result.action.record.state).toBe('awaiting_approval');
    expect(result.decisions).toEqual([]);
  });

  it('decides a tap on a reference issued after a recorded host resume', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('after-resume');
      advanceClockWithoutTicks(harness, 61_000);
      await recordObservedCheckpoint(harness);
      const message = sentFor(await deliverOnce(harness), action);
      return tap(harness, {
        reference: referenceOf(message, 'reject'),
        messageId: message.messageId,
      });
    });

    expect(result).toMatchObject({ kind: 'decided', outcome: 'rejected' });
  });

  it('answers a pre-restart tap as retired after a restart that keeps the runtime instance, once trusted time is stable on the new monotonic epoch', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('restart-same-instance');
      const message = sentFor(await deliverOnce(harness), action);
      advanceClockWithoutTicks(harness, 1_000);
      await recordObservedCheckpoint(harness, 'epoch-after-restart');
      advanceClockWithoutTicks(harness, 60_000);
      await recordObservedCheckpoint(harness, 'epoch-after-restart');
      const committed = await run(
        restartedChannels(harness, 'epoch-after-restart').commitPollBatch({
          channelId: harness.channelId,
          lastUpdateId: null,
          startCodes: [],
          taps: [
            {
              kind: 'decision',
              callbackQueryId: TelegramCallbackQueryIdSchema.parse('query-restart-same-instance'),
              platformUserId: enrolledUser,
              chatId: enrolledChat,
              messageId: message.messageId,
              reference: MessagingDecisionReferenceSchema.parse(referenceOf(message, 'approve')),
            },
          ],
        }),
      );
      return { committed, action: await actionOf(harness, action) };
    });

    expect(result.committed).toMatchObject({
      kind: 'committed',
      taps: [
        { callbackQueryId: 'query-restart-same-instance', result: { kind: 'reference_retired' } },
      ],
    });
    expect(result.action.record.state).toBe('awaiting_approval');
  });

  it('answers a pre-resume tap and its replay as retired in committed batches and keeps the proposal awaiting approval while a storage fault blocks every reference retirement', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('resume-fault');
      const message = sentFor(await deliverOnce(harness), action);
      advanceClockWithoutTicks(harness, 61_000);
      await recordObservedCheckpoint(harness);
      await failReferenceRetirement(harness);
      const pressed = { reference: referenceOf(message, 'approve'), messageId: message.messageId };
      const first = await tap(harness, pressed);
      const replayed = await tap(harness, pressed);
      return {
        first,
        replayed,
        action: await actionOf(harness, action),
        decisions: await decisionOutcomes(harness, action),
      };
    });

    expect(result.first).toEqual({ kind: 'reference_retired' });
    expect(result.replayed).toEqual({ kind: 'reference_retired' });
    expect(result.action.record.state).toBe('awaiting_approval');
    expect(result.decisions).toEqual([]);
  });

  it('rolls back a batch whose tap in the unrecorded host-resume band owes a retirement that a storage fault on the tapped reference blocks, records no decision, and answers its replay as retired once the resume is recorded', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('host-resumed-band-fault');
      const message = sentFor(await deliverOnce(harness), action);
      advanceClocksApartWithoutTicks(harness, { monotonic: 60_001, wall: 60_000 });
      await failReferenceRetirement(harness, 'approve');
      const pressed = { reference: referenceOf(message, 'approve'), messageId: message.messageId };
      const failure = await run(
        Effect.flip(
          harness.channels.commitPollBatch({
            channelId: harness.channelId,
            lastUpdateId: TelegramUpdateIdSchema.parse(harness.nextUpdateId()),
            startCodes: [],
            taps: [
              {
                kind: 'decision',
                callbackQueryId: TelegramCallbackQueryIdSchema.parse('query-band-fault'),
                platformUserId: enrolledUser,
                chatId: enrolledChat,
                messageId: message.messageId,
                reference: MessagingDecisionReferenceSchema.parse(pressed.reference),
              },
            ],
          }),
        ),
      );
      const afterFailure = {
        states: await referenceStates(harness),
        action: await actionOf(harness, action),
        decisions: await decisionOutcomes(harness, action),
      };
      await recordObservedCheckpoint(harness);
      const replayed = await tap(harness, pressed);
      return {
        failure,
        afterFailure,
        replayed,
        action: await actionOf(harness, action),
        decisions: await decisionOutcomes(harness, action),
      };
    });

    expect(result.failure).toMatchObject({ _tag: 'StorageTransactionError' });
    expect(result.afterFailure.states).toEqual([
      { message_id: 101, outcome: 'approve', state: 'pending' },
      { message_id: 101, outcome: 'reject', state: 'pending' },
    ]);
    expect(result.afterFailure.action.record.state).toBe('awaiting_approval');
    expect(result.afterFailure.decisions).toEqual([]);
    expect(result.replayed).toEqual({ kind: 'reference_retired' });
    expect(result.action.record.state).toBe('awaiting_approval');
    expect(result.decisions).toEqual([]);
  });

  it('refuses a reference whose stored discontinuity count is ahead of the lifecycle count', async () => {
    const result = await withHarness(async (harness) => {
      await enableApprovals(harness);
      const action = await harness.propose('count-ahead');
      advanceClockWithoutTicks(harness, 61_000);
      await recordObservedCheckpoint(harness);
      const message = sentFor(await deliverOnce(harness), action);
      await harness.financial.execute(
        'UPDATE stendar_lifecycle_trusted_time_checkpoints SET discontinuity_count = 0',
      );
      return {
        tapped: await tap(harness, {
          reference: referenceOf(message, 'approve'),
          messageId: message.messageId,
        }),
        action: await actionOf(harness, action),
      };
    });

    expect(result.tapped).toEqual({ kind: 'reference_retired' });
    expect(result.action.record.state).toBe('awaiting_approval');
  });
});

type RefusedSettingsChange = Exclude<MessagingDecisionSettingsChangeResult['kind'], 'changed'>;

interface SettingsChangeRefusal {
  readonly change: (harness: Harness) => Promise<MessagingDecisionSettingsChangeResult>;
  readonly openAfter: 0 | 1;
  readonly because: string;
}

const spendsIt = 'the daemon spends the challenge of a refused settings change';

const disconnectChannel = async (harness: Harness): Promise<void> => {
  const ended = await harness.financial.write((context) =>
    disconnectMessagingChannel(context, {
      access: harness.financial.access,
      channelId: harness.channelId,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
    }),
  );
  if (ended.kind !== 'disconnected')
    throw new Error(`expected a disconnected channel ${ended.kind}`);
};

const settingsChangeRefusals: Readonly<Record<RefusedSettingsChange, SettingsChangeRefusal>> = {
  unknown: {
    change: (harness) =>
      changeSettings(harness, approveUpTo('1000'), {
        channelId: MessagingChannelIdSchema.parse(`mch_${'c'.repeat(32)}`),
        expectedVersion: 1,
      }),
    openAfter: 0,
    because: spendsIt,
  },
  not_active: {
    change: async (harness) => {
      const expectedVersion = await channelVersion(harness);
      await disconnectChannel(harness);
      return changeSettings(harness, approveUpTo('1000'), { expectedVersion });
    },
    openAfter: 0,
    because: spendsIt,
  },
  channel_changed: {
    change: async (harness) => {
      await enableApprovals(harness);
      return changeSettings(harness, settings({ kind: 'notify' }), {
        expectedVersion: (await channelVersion(harness)) - 1,
      });
    },
    openAfter: 0,
    because: spendsIt,
  },
  weakness_revision_stale: {
    change: (harness) =>
      changeSettings(harness, settings({ kind: 'reject' }), {
        weaknessRevision: messagingWeaknessStatementRevision('telegram') + 1,
      }),
    openAfter: 0,
    because: spendsIt,
  },
  not_a_reduction: {
    change: (harness) =>
      changeSettings(harness, settings({ kind: 'reject' }), {
        operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
      }),
    openAfter: 0,
    because: spendsIt,
  },
  authentication_required: {
    change: (harness) =>
      changeSettings(harness, approveUpTo('100000'), { signedSettings: approveUpTo('1000') }),
    openAfter: 0,
    because: spendsIt,
  },
  clock_uncertain: {
    change: (harness) =>
      changeSettings(harness, approveUpTo('1000'), {
        afterSigning: (signing) => markTrustedTimeBehind(signing.financial),
      }),
    openAfter: 1,
    because: 'the daemon refuses on its own clock before it reads the challenge',
  },
};

const ephemeralCounts = async (
  harness: Harness,
): Promise<{ readonly sessions: number; readonly challenges: number }> => {
  const ephemeral = await run(harness.sessions.readEphemeralState());
  if (ephemeral.kind !== 'ephemeral') throw new Error(`expected ephemeral state ${ephemeral.kind}`);
  return { sessions: ephemeral.sessionCount, challenges: ephemeral.challengeCount };
};

describe('messaging decision settings challenge accounting', () => {
  it.each(Object.entries(settingsChangeRefusals).map(([kind, refusal]) => ({ kind, ...refusal })))(
    'leaves $openAfter decision challenges open after a settings change refused with $kind, because $because',
    async ({ kind, change, openAfter }) => {
      const result = await withHarness(async (harness) => {
        const sessionsBefore = (await ephemeralCounts(harness)).sessions;
        const refused = await change(harness);
        return { refused, sessionsBefore, after: await ephemeralCounts(harness) };
      });

      expect(result.refused.kind).toBe(kind);
      expect(result.after).toStrictEqual({
        sessions: result.sessionsBefore,
        challenges: openAfter,
      });
    },
  );
});

const budget = {
  kind: 'rolling_budget',
  name: 'venue-budget',
  match: {
    effectTypes: { kind: 'any' },
    accounts: { kind: 'list', values: ['venue-account-1'] },
    instruments: { kind: 'any' },
    sides: { kind: 'any' },
    executionPostures: { kind: 'any' },
  },
  windowMilliseconds: day,
  maximumNotional: '1000',
  onExceed: 'approval_required',
};

const acceptBudget = ({ financial }: Harness) =>
  financial.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_policy',
      expectedRevision: 1,
      document: {
        ...BUILT_IN_POLICY_REVISION.document,
        rules: [...BUILT_IN_POLICY_REVISION.document.rules, budget],
      },
    });
    if (proposal.kind !== 'change_policy') throw new Error('expected a policy change proposal');
    applyAcceptedPolicyChange(context, {
      appendAudit: () => undefined,
      access: financial.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${'c'.repeat(32)}`),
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

const storeSettingsAndReservations = async (harness: Harness): Promise<void> => {
  const { financial, propose } = harness;
  const { access } = financial;
  const recordedAt = iso(financialStart);
  const used = await propose('used');
  const reserved = await propose('reserved');
  const principalId = String(
    (await financial.query('SELECT id FROM stendar_identity_non_human_principals'))[0]?.['id'],
  );
  await financial.write((context) => {
    setApprovalSetting(context, {
      access,
      humanId: enrolledHuman,
      settingKey: 'global',
      value: { kind: 'milliseconds', milliseconds: 600_000 },
      expectedVersion: 0,
      recordedAt,
      appendAudit: () => undefined,
    });
    const selfStop = configureSelfStop(context, {
      access,
      humanId: enrolledHuman,
      principalKind: 'agent',
      principalId,
      enabled: true,
      expectedVersion: 0,
      recordedAt,
      appendAudit: () => undefined,
    });
    if (selfStop.kind !== 'set') throw new Error(`expected a setting ${selfStop.kind}`);
    for (const { record } of [used, reserved]) {
      const held = reserveCapacity(context, {
        access,
        actionId: record.id,
        requests: [
          {
            capacity: { kind: 'policy_rule', ref: budget.name },
            notional: DecimalSchema.parse('5'),
            count: 1,
          },
        ],
        now: financialStart,
        recordedAt,
      });
      if (held.kind !== 'reserved') throw new Error(`expected a reservation ${held.kind}`);
      if (record.id !== used.record.id) continue;
      commitActualUsage(context, {
        access,
        actionId: record.id,
        actual: { notional: DecimalSchema.parse('5'), count: 1 },
        recordedAt,
      });
    }
  });
};

const liftedStop = async ({ financial }: Harness): Promise<void> => {
  await grantHumanStop(financial, globalScope);
  await stop(financial, stopInput(human, globalScope, 'lifted-stop'));
  await resume(financial, globalScope, 'lift');
};

describe('one damaged stored value', () => {
  const sharedByEveryTap = [
    'stendar_audit_chain_state',
    'stendar_authority_messaging_channels',
    'stendar_authority_messaging_poll_positions',
    'stendar_lifecycle_trusted_time_checkpoints',
  ];
  const neededToApprove = [
    'stendar_authority_approval_settings',
    'stendar_authority_emergency_standings',
    'stendar_authority_messaging_poll_positions',
    'stendar_authority_policy_revisions',
    'stendar_authority_reservations',
    'stendar_authority_usage',
    'stendar_identity_credentials',
    'stendar_identity_humans',
  ];
  const sharedByEveryChange = [
    'stendar_audit_chain_state',
    'stendar_authority_messaging_channels',
    'stendar_authority_messaging_poll_positions',
    'stendar_identity_humans',
    'stendar_identity_passphrase_authenticators',
    'stendar_lifecycle_trusted_time_checkpoints',
  ];

  const prepared = async (harness: Harness) => {
    await enableApprovals(harness);
    await liftedStop(harness);
    await acceptBudget(harness);
    await storeSettingsAndReservations(harness);
    const damaged = await harness.propose('damaged');
    const healthy = await harness.propose('healthy');
    const waiting = await harness.propose('waiting');
    const messages = await deliverOnce(harness);
    const tapOn = (action: ActionRow): MessagingTap => ({
      kind: 'decision',
      callbackQueryId: TelegramCallbackQueryIdSchema.parse(`query-${action.record.id}`),
      platformUserId: enrolledUser,
      chatId: enrolledChat,
      messageId: sentFor(messages, action).messageId,
      reference: MessagingDecisionReferenceSchema.parse(
        referenceOf(sentFor(messages, action), 'approve'),
      ),
    });
    return { damaged, healthy, waiting, tapOn };
  };

  const placesIn = async ({ financial }: Harness, { record }: ActionRow) => {
    const tables = await financial.query(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE 'stendar_%' ORDER BY name",
    );
    const places = await Promise.all(
      tables.map(async ({ name }) => {
        const table = String(name);
        const columns = (
          await financial.query(
            "SELECT name FROM pragma_table_info(?) WHERE pk = 0 OR type <> 'INTEGER' OR (SELECT SUM(pk > 0) FROM pragma_table_info(?)) > 1",
            [table, table],
          )
        ).map((column) => String(column['name']));
        const key = columns.includes('action_id') ? 'action_id' : 'id';
        const ofAction = columns.includes(key)
          ? (
              await financial.query(`SELECT 1 FROM ${table} WHERE ${key} IN (?, ?)`, [
                record.id,
                record.planId,
              ])
            ).length > 0
          : false;
        const isEmpty = (await financial.query(`SELECT 1 FROM ${table} LIMIT 1`)).length === 0;
        return isEmpty ? [] : columns.map((column) => ({ table, column, key, ofAction }));
      }),
    );
    return places.flat();
  };

  it('stops no other tap, no lower limit and no emergency stop, apart from the records that every one of them needs', async () => {
    const places = await withHarness(async (harness) =>
      placesIn(harness, (await prepared(harness)).damaged),
    );
    const failed = { taps: new Set<string>(), limit: new Set<string>(), stop: new Set<string>() };
    const refused = new Set<string>();
    const undecided = new Set<string>();
    const wrong: string[] = [];

    for (const { table, column, key, ofAction } of places) {
      await withHarness(async (harness) => {
        const { damaged, healthy, waiting, tapOn } = await prepared(harness);
        const { financial } = harness;
        const triggers = await financial.query(
          "SELECT name FROM sqlite_schema WHERE type = 'trigger'",
        );
        financial.resource.alter((database) => {
          database.pragma('ignore_check_constraints = ON');
          database.pragma('foreign_keys = OFF');
          for (const { name } of triggers) database.exec(`DROP TRIGGER ${String(name)}`);
          const damage = database.prepare(
            `UPDATE OR IGNORE ${table} SET ${column} = 'gar\u0001bage' WHERE ${ofAction ? `${key} IN (?, ?)` : '1'}`,
          );
          const { changes } = damage.run(
            ...(ofAction ? [damaged.record.id, damaged.record.planId] : []),
          );
          if (changes === 0) wrong.push(`${table}.${column}: nothing was damaged`);
        });
        const attempt = async <A>(what: keyof typeof failed, step: () => Promise<A>) =>
          step().catch(() => {
            failed[what].add(table);
            return null;
          });

        const taps = await attempt('taps', () => tapsOf(harness, [tapOn(damaged), tapOn(healthy)]));
        if (ofAction && taps !== null && taps[1]?.kind !== 'decided') {
          wrong.push(`${table}.${column}: the tap beside it was not decided`);
        }
        if (!ofAction && taps !== null && taps[1]?.kind !== 'decided') undecided.add(table);
        const changed = await attempt('limit', () =>
          changeSettings(harness, approveUpTo('500'), {
            operation: MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
          }),
        );
        if (changed?.kind !== 'changed') failed.limit.add(table);
        const stopped = await attempt('stop', () =>
          stop(financial, stopInput(human, globalScope, 'next-stop')),
        );
        if (stopped !== null && stopped.kind !== 'stopped') refused.add(table);
        if (stopped?.kind !== 'stopped') return;
        const [after] = await tapsOf(harness, [tapOn(waiting)]).catch(() => []);
        if (after?.kind === 'decided')
          wrong.push(`${table}.${column}: a stopped action was decided`);
      });
    }

    expect(places.length).toBeGreaterThan(250);
    expect(wrong).toEqual([]);
    expect([...undecided].toSorted()).toEqual(neededToApprove);
    expect([...failed.taps].toSorted()).toEqual(sharedByEveryTap);
    expect([...failed.limit].toSorted()).toEqual(sharedByEveryChange);
    expect([...failed.stop]).toEqual(['stendar_audit_chain_state']);
    expect([...refused]).toEqual(['stendar_authority_emergency_grants']);
  }, 300_000);
});
