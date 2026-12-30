import { Buffer } from 'node:buffer';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { Effect } from 'effect';
import { readActionRow, readStoredPlan, type ActionRow } from '../actions/assembly.js';
import { stopHolding } from '../authority/emergency/assembly.js';
import {
  consumePairedPhoneChallenge,
  dropStalePairedPhoneChallenges,
  readPairedPhoneChallenge,
  readPairedPhoneChannel,
  readRelaySettings,
  recordPairedPhonePasskey,
  recordPairedPhonePasskeyUse,
  recordPairedPhoneChallenge,
  MESSAGING_AUDIT_EVENTS,
  type PairedPhoneChallengeBinding,
  type PairedPhoneChallengeRecord,
} from '../authority/messaging/assembly.js';
import {
  messagingSettingsAllowOutcome,
  type MessagingChannelId,
  type MessagingDecisionOutcome,
  type PairedPhoneChannel,
  type PairedPhonePasskey,
  type RelaySettings,
} from '../authority/messaging/index.js';
import {
  readActiveProposalAssignment,
  type ProposalAssignmentRecord,
} from '../authority/proposals/assembly.js';
import { DecisionMaterialSchema } from '../authority/proposals/index.js';
import {
  PAIRED_PHONE_CHALLENGE_BYTES,
  PAIRED_PHONE_CHALLENGE_LIFETIME_MILLISECONDS,
  PairedPhoneChallengeIdSchema,
  WEBAUTHN_ES256_ALGORITHM,
  type DecisionChallenge,
  type PairedPhoneChallengeId,
  type PasskeyAssertion,
  type PhoneStopId,
  type PasskeyRegistration,
  type RegistrationChallenge,
} from '../contracts/paired-phone.js';
import { canonicalJsonSha256 } from '../contracts/canonical-json.js';
import { relayPageUrl } from '../contracts/relay-wire.js';
import {
  encodeBase64url,
  relyingPartyIdOfOrigin,
  verifyWebAuthnAssertion,
  verifyWebAuthnRegistration,
  type WebAuthnRejection,
} from '../contracts/webauthn.js';
import { DEFAULT_WORKSPACE_ID } from '../identity/index.js';
import {
  defectOnRejection,
  type StorageTransactionError,
  type TransactionContext,
} from '../resources/index.js';
import {
  answeringNothingRecorded,
  PAIRED_PHONE_STOP_CONTRACT,
  PAIRED_PHONE_STOP_SCOPE,
  type EmergencyStop,
} from './emergency-stop.js';
import { expireActionWhenDue } from './expiry.js';
import {
  financialAuditAppender,
  financialNow,
  type FinancialCoordinationDependencies,
  type FinancialNow,
} from './financial-support.js';
import { commitProposalDecision, deviceDecisionPreconditions } from './proposal-decision.js';

export interface PairedPhoneDecisionDependencies extends FinancialCoordinationDependencies {
  readonly stop: EmergencyStop;
  readonly randomBytes?: (size: number) => Uint8Array;
}

export type PhoneSurfaceRefusal = 'relay_disabled' | 'not_found';

export type PhoneStopRefusal = PhoneSurfaceRefusal | 'stale' | 'nothing_recorded';

export type PhoneProposalRefusal = PhoneSurfaceRefusal | 'not_allowed' | 'stale';

export type PhoneRegistrationRefusal = PhoneSurfaceRefusal | 'passkey_already_registered';

export type PhonePasskeyRefusal = PhoneRegistrationRefusal | 'challenge_rejected';

export type PhoneDecisionRefusal =
  | PhoneProposalRefusal
  | 'passkey_missing'
  | 'clock_uncertain'
  | 'emergency_stop';

export type PhoneDecideRefusal = PhoneDecisionRefusal | 'challenge_rejected';

export type PhoneRefusal = PhoneDecideRefusal | 'passkey_already_registered';

export type PhoneRegistrationBegin =
  | { readonly kind: 'begun'; readonly challenge: RegistrationChallenge }
  | { readonly kind: PhoneRegistrationRefusal };

export type PhonePasskeyRegistered =
  | { readonly kind: 'registered'; readonly credentialId: string }
  | { readonly kind: PhonePasskeyRefusal }
  | { readonly kind: 'assertion_rejected'; readonly reason: WebAuthnRejection };

export type PhoneDecisionBegun =
  | { readonly kind: 'begun'; readonly challenge: DecisionChallenge }
  | { readonly kind: PhoneDecisionRefusal };

export type PhoneDecided =
  | {
      readonly kind: 'decided';
      readonly actionId: string;
      readonly outcome: 'approved_once' | 'rejected';
      readonly title: string;
    }
  | { readonly kind: PhoneDecideRefusal }
  | { readonly kind: 'assertion_rejected'; readonly reason: WebAuthnRejection };

export type PhoneStopped =
  | {
      readonly kind: 'stopped';
      readonly cancelledActionIds: readonly string[];
      readonly coversUnlistedActions: boolean;
    }
  | { readonly kind: 'already_stopped' }
  | { readonly kind: PhoneStopRefusal };

export interface PairedPhoneDecisionPrograms {
  readonly beginPasskeyRegistration: (input: {
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<PhoneRegistrationBegin, StorageTransactionError>;
  readonly registerPasskey: (input: {
    readonly channelId: MessagingChannelId;
    readonly challengeId: string;
    readonly registration: PasskeyRegistration;
  }) => Effect.Effect<PhonePasskeyRegistered, StorageTransactionError>;
  readonly beginDecision: (input: {
    readonly channelId: MessagingChannelId;
    readonly actionId: string;
    readonly outcome: MessagingDecisionOutcome;
  }) => Effect.Effect<PhoneDecisionBegun, StorageTransactionError>;
  readonly decide: (input: {
    readonly channelId: MessagingChannelId;
    readonly challengeId: string;
    readonly assertion?: PasskeyAssertion;
  }) => Effect.Effect<PhoneDecided, StorageTransactionError>;
  readonly stopFromPhone: (input: {
    readonly channelId: MessagingChannelId;
    readonly stopId: PhoneStopId;
  }) => Effect.Effect<PhoneStopped, StorageTransactionError>;
}

type ActivePhone = PairedPhoneChannel & {
  readonly status: Extract<PairedPhoneChannel['status'], { readonly state: 'active' }>;
};

type PhoneSurface =
  | {
      readonly kind: 'serving';
      readonly phone: ActivePhone;
      readonly pageOrigin: string;
      readonly relyingPartyId: string;
    }
  | { readonly kind: PhoneSurfaceRefusal };

type DecisionProposal = {
  readonly action: ActionRow;
  readonly assignment: ProposalAssignmentRecord;
};

const refusal = <Kind extends PhoneRefusal>(kind: Kind): { readonly kind: Kind } => ({ kind });

const refusedStop = (kind: PhoneStopRefusal): PhoneStopped => ({ kind });

const enabledSettings = (
  settings: RelaySettings,
): Extract<RelaySettings, { readonly state: 'enabled' }> | null =>
  settings.state === 'enabled' ? settings : null;

const activePhoneOf = (channel: PairedPhoneChannel | null): ActivePhone | null => {
  if (channel === null) return null;
  const { status } = channel;
  return status.state === 'active' ? { ...channel, status } : null;
};

const bindingOf = (
  proposal: DecisionProposal,
  outcome: MessagingDecisionOutcome,
): PairedPhoneChallengeBinding => ({
  actionId: proposal.action.record.id,
  actionVersion: proposal.action.record.version,
  planDigest: proposal.action.record.planDigest,
  materialDigest: proposal.assignment.materialDigest,
  assignmentVersion: proposal.assignment.assignmentVersion,
  decisionEpoch: proposal.assignment.decisionEpoch,
  humanAuthorityEpoch: proposal.assignment.humanAuthorityEpoch,
  outcome,
});

const sameBinding = (
  left: PairedPhoneChallengeBinding,
  right: PairedPhoneChallengeBinding,
): boolean =>
  left.actionId === right.actionId &&
  left.actionVersion === right.actionVersion &&
  left.planDigest === right.planDigest &&
  left.materialDigest === right.materialDigest &&
  left.assignmentVersion === right.assignmentVersion &&
  left.decisionEpoch === right.decisionEpoch &&
  left.humanAuthorityEpoch === right.humanAuthorityEpoch &&
  left.outcome === right.outcome;

export const makePairedPhoneDecisionPrograms = (
  dependencies: PairedPhoneDecisionDependencies,
): PairedPhoneDecisionPrograms => {
  const { resource, access, clock, stop } = dependencies;
  const randomBytes = dependencies.randomBytes ?? nodeRandomBytes;
  const appendAudit = financialAuditAppender({ resource, access });

  const hex = (size: number): string => Buffer.from(randomBytes(size)).toString('hex');

  const newChallengeId = (): PairedPhoneChallengeId =>
    PairedPhoneChallengeIdSchema.parse(`ppc_${hex(16)}`);

  const surface = (context: TransactionContext, channelId: MessagingChannelId): PhoneSurface => {
    const settings = enabledSettings(readRelaySettings(context, { access }));
    if (settings === null) return refusal('relay_disabled');
    const phone = activePhoneOf(readPairedPhoneChannel(context, { access, channelId }));
    if (phone === null) return refusal('not_found');
    const pageOrigin = new URL(relayPageUrl(settings.endpoint.url)).origin;
    const relyingPartyId = relyingPartyIdOfOrigin(pageOrigin);
    if (relyingPartyId === null) {
      throw new TypeError('the relay page origin names no relying party');
    }
    return { kind: 'serving', phone, pageOrigin, relyingPartyId };
  };

  const proposalFor = (
    context: TransactionContext,
    input: {
      readonly phone: ActivePhone;
      readonly actionId: string;
      readonly outcome: MessagingDecisionOutcome;
      readonly now: FinancialNow;
    },
  ): DecisionProposal | { readonly kind: PhoneProposalRefusal } => {
    if (input.now.kind === 'trusted') {
      expireActionWhenDue(context, {
        dependencies,
        appendAudit,
        actionId: input.actionId,
        now: input.now,
      });
    }
    const action = readActionRow(context, access, input.actionId);
    const assignment = readActiveProposalAssignment(context, { access, actionId: input.actionId });
    if (
      action === null ||
      assignment === null ||
      assignment.assignedHumanId !== input.phone.humanId
    ) {
      return refusal('not_found');
    }
    if (action.record.state !== 'awaiting_approval') return refusal('stale');
    const plan = readStoredPlan(context, access, action.record.planId);
    if (plan === null) return refusal('stale');
    if (
      !messagingSettingsAllowOutcome({
        settings: input.phone.status.settings,
        worstCaseNotional: plan.effectFacts.worstCaseNotional,
        outcome: input.outcome,
      })
    ) {
      return refusal('not_allowed');
    }
    return { action, assignment };
  };

  const beginPasskeyRegistration: PairedPhoneDecisionPrograms['beginPasskeyRegistration'] = (
    input,
  ) =>
    resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        return yield* Effect.sync((): PhoneRegistrationBegin => {
          const serving = surface(context, input.channelId);
          if (serving.kind !== 'serving') return serving;
          if (serving.phone.status.passkey !== null) {
            return refusal('passkey_already_registered');
          }
          dropStalePairedPhoneChallenges(context, {
            access,
            channelId: input.channelId,
            before: now.recordedAt,
          });
          const expiresAt = new Date(
            Date.parse(now.recordedAt) + PAIRED_PHONE_CHALLENGE_LIFETIME_MILLISECONDS,
          ).toISOString();
          const stored = recordPairedPhoneChallenge(context, {
            access,
            challengeId: newChallengeId(),
            channelId: input.channelId,
            humanId: serving.phone.humanId,
            challenge: encodeBase64url(randomBytes(PAIRED_PHONE_CHALLENGE_BYTES)),
            binding: null,
            expiresAt,
            recordedAt: now.recordedAt,
          });
          return {
            kind: 'begun',
            challenge: {
              challengeId: stored.challengeId,
              challenge: stored.challenge,
              expiresAt: stored.expiresAt,
              relyingPartyId: serving.relyingPartyId,
              algorithm: WEBAUTHN_ES256_ALGORITHM,
            },
          };
        });
      }),
    );

  const openChallenge = (
    context: TransactionContext,
    input: {
      readonly channelId: MessagingChannelId;
      readonly challengeId: string;
      readonly purpose: PairedPhoneChallengeRecord['purpose'];
      readonly nowMilliseconds: number;
    },
  ): PairedPhoneChallengeRecord | null => {
    const stored = readPairedPhoneChallenge(context, { access, challengeId: input.challengeId });
    if (
      stored === null ||
      stored.channelId !== input.channelId ||
      stored.purpose !== input.purpose ||
      stored.state !== 'open' ||
      Date.parse(stored.expiresAt) <= input.nowMilliseconds
    ) {
      return null;
    }
    return stored;
  };

  const registerPasskey: PairedPhoneDecisionPrograms['registerPasskey'] = (input) =>
    Effect.gen(function* () {
      const observed = yield* resource.read((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.sync(() => {
            const serving = surface(context, input.channelId);
            if (serving.kind !== 'serving') return serving;
            if (serving.phone.status.passkey !== null) {
              return refusal('passkey_already_registered');
            }
            const stored = openChallenge(context, {
              channelId: input.channelId,
              challengeId: input.challengeId,
              purpose: 'registration',
              nowMilliseconds: Date.parse(now.recordedAt),
            });
            return stored === null
              ? refusal('challenge_rejected')
              : {
                  kind: 'observed' as const,
                  challenge: stored.challenge,
                  pageOrigin: serving.pageOrigin,
                };
          });
        }),
      );
      if (observed.kind !== 'observed') return observed;
      const checked = yield* defectOnRejection(() =>
        verifyWebAuthnRegistration({
          registration: input.registration,
          expectedChallenge: observed.challenge,
          expectedOrigin: observed.pageOrigin,
        }),
      );
      if (checked.kind !== 'verified') {
        return { kind: 'assertion_rejected' as const, reason: checked.reason };
      }
      const passkey: PairedPhonePasskey = {
        credentialId: checked.credential.credentialId,
        publicKey: checked.credential.publicKey,
        algorithm: WEBAUTHN_ES256_ALGORITHM,
        origin: observed.pageOrigin,
        signCount: checked.credential.signCount,
      };
      return yield* resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.sync((): PhonePasskeyRegistered => {
            const serving = surface(context, input.channelId);
            if (serving.kind !== 'serving') return serving;
            if (serving.phone.status.passkey !== null) {
              return refusal('passkey_already_registered');
            }
            if (serving.pageOrigin !== observed.pageOrigin) return refusal('challenge_rejected');
            if (
              !consumePairedPhoneChallenge(context, {
                access,
                challengeId: input.challengeId,
                recordedAt: now.recordedAt,
              })
            ) {
              return refusal('challenge_rejected');
            }
            const changed = recordPairedPhonePasskey(context, {
              access,
              channel: serving.phone,
              passkey,
              recordedAt: now.recordedAt,
            });
            appendAudit(context, {
              id: `aud_${hex(16)}`,
              recordedAt: now.recordedAt,
              scope: DEFAULT_WORKSPACE_ID,
              eventType: MESSAGING_AUDIT_EVENTS.phonePasskeyRegistered,
              actorId: changed.humanId,
              evidence: {
                channelId: changed.channelId,
                channelKind: changed.kind,
                phoneName: changed.name,
                passkeyCredentialId: passkey.credentialId,
                passkeyOrigin: passkey.origin,
              },
            });
            return { kind: 'registered', credentialId: passkey.credentialId };
          });
        }),
      );
    });

  const beginDecision: PairedPhoneDecisionPrograms['beginDecision'] = (input) =>
    resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        return yield* Effect.sync((): PhoneDecisionBegun => {
          const serving = surface(context, input.channelId);
          if (serving.kind !== 'serving') return serving;
          const { passkey } = serving.phone.status;
          const held = passkey !== null && passkey.origin === serving.pageOrigin ? passkey : null;
          const confirming = input.outcome === 'approve' ? held : null;
          if (input.outcome === 'approve' && confirming === null) {
            return refusal('passkey_missing');
          }
          if (input.outcome === 'approve' && now.kind !== 'trusted') {
            return refusal('clock_uncertain');
          }
          const nowMilliseconds = Date.parse(now.recordedAt);
          const proposal = proposalFor(context, {
            phone: serving.phone,
            actionId: input.actionId,
            outcome: input.outcome,
            now,
          });
          if ('kind' in proposal) return proposal;
          const hold = stopHolding(context, { access, actionId: proposal.action.record.id });
          if (hold.kind === 'held') return refusal('emergency_stop');
          dropStalePairedPhoneChallenges(context, {
            access,
            channelId: input.channelId,
            before: now.recordedAt,
          });
          const stored = recordPairedPhoneChallenge(context, {
            access,
            challengeId: newChallengeId(),
            channelId: input.channelId,
            humanId: serving.phone.humanId,
            challenge: encodeBase64url(randomBytes(PAIRED_PHONE_CHALLENGE_BYTES)),
            binding: bindingOf(proposal, input.outcome),
            notStopped: hold.notStopped,
            expiresAt: new Date(
              nowMilliseconds + PAIRED_PHONE_CHALLENGE_LIFETIME_MILLISECONDS,
            ).toISOString(),
            recordedAt: now.recordedAt,
          });
          return {
            kind: 'begun',
            challenge: {
              challengeId: stored.challengeId,
              challenge: stored.challenge,
              expiresAt: stored.expiresAt,
              credentialId: confirming === null ? null : confirming.credentialId,
              relyingPartyId: serving.relyingPartyId,
              actionId: input.actionId,
              outcome: input.outcome,
            },
          };
        });
      }),
    );

  const decide: PairedPhoneDecisionPrograms['decide'] = (input) =>
    Effect.gen(function* () {
      const observed = yield* resource.read((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.sync(() => {
            const serving = surface(context, input.channelId);
            if (serving.kind !== 'serving') return serving;
            const stored = openChallenge(context, {
              channelId: input.channelId,
              challengeId: input.challengeId,
              purpose: 'decision',
              nowMilliseconds: Date.parse(now.recordedAt),
            });
            if (stored === null || stored.purpose !== 'decision') {
              return refusal('challenge_rejected');
            }
            const { passkey } = serving.phone.status;
            const assertion = input.assertion;
            if (assertion === undefined) {
              return stored.outcome === 'reject'
                ? {
                    kind: 'observed' as const,
                    binding: stored,
                    challenge: stored.challenge,
                    confirmation: null,
                    pageOrigin: serving.pageOrigin,
                  }
                : refusal('passkey_missing');
            }
            if (passkey === null) return refusal('passkey_missing');
            return {
              kind: 'observed' as const,
              binding: stored,
              challenge: stored.challenge,
              confirmation: { assertion, passkey },
              pageOrigin: serving.pageOrigin,
            };
          });
        }),
      );
      if (observed.kind !== 'observed') return observed;
      const { confirmation } = observed;
      const checked =
        confirmation === null
          ? null
          : yield* defectOnRejection(() =>
              verifyWebAuthnAssertion({
                assertion: confirmation.assertion,
                expectedChallenge: observed.challenge,
                expectedOrigin: confirmation.passkey.origin,
                credential: confirmation.passkey,
              }),
            );
      if (checked !== null && checked.kind !== 'verified') {
        return { kind: 'assertion_rejected' as const, reason: checked.reason };
      }
      return yield* resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.sync((): PhoneDecided => {
            const serving = surface(context, input.channelId);
            if (serving.kind !== 'serving') return serving;
            const { passkey } = serving.phone.status;
            if (confirmation !== null) {
              if (passkey === null) return refusal('passkey_missing');
              if (
                passkey.credentialId !== confirmation.passkey.credentialId ||
                passkey.publicKey !== confirmation.passkey.publicKey ||
                passkey.origin !== serving.pageOrigin
              ) {
                return refusal('challenge_rejected');
              }
            }
            const { outcome } = observed.binding;
            if (outcome === 'approve' && now.kind !== 'trusted') {
              return refusal('clock_uncertain');
            }
            const nowMilliseconds = Date.parse(now.recordedAt);
            const proposal = proposalFor(context, {
              phone: serving.phone,
              actionId: observed.binding.actionId,
              outcome,
              now,
            });
            if ('kind' in proposal) return proposal;
            if (!sameBinding(bindingOf(proposal, outcome), observed.binding)) {
              return refusal('stale');
            }
            const decided = outcome === 'approve' ? 'approved_once' : 'rejected';
            const precondition = deviceDecisionPreconditions(context, {
              dependencies,
              proposal,
              humanId: serving.phone.humanId,
              outcome: decided,
              pinPolicyRevision: false,
              expected: {
                actionVersion: observed.binding.actionVersion,
                planDigest: observed.binding.planDigest,
                assignmentVersion: observed.binding.assignmentVersion,
              },
              nowMilliseconds,
            });
            switch (precondition.kind) {
              case 'ready':
                break;
              case 'action_stale':
              case 'assignment_stale':
                return refusal('stale');
              case 'emergency_stop':
                return refusal('emergency_stop');
              case 'stop_unreadable':
              case 'policy_denied':
                return refusal('not_allowed');
            }
            if (
              !consumePairedPhoneChallenge(context, {
                access,
                challengeId: input.challengeId,
                recordedAt: now.recordedAt,
              })
            ) {
              return refusal('challenge_rejected');
            }
            const confirmed =
              confirmation === null || checked === null || checked.kind !== 'verified'
                ? null
                : { credentialId: confirmation.passkey.credentialId, signCount: checked.signCount };
            if (confirmed !== null) {
              const used = recordPairedPhonePasskeyUse(context, {
                access,
                channelId: input.channelId,
                credentialId: confirmed.credentialId,
                signCount: confirmed.signCount,
              });
              if (used === 'counter_not_increasing') {
                return { kind: 'assertion_rejected' as const, reason: used };
              }
              if (used === 'not_found') return refusal('passkey_missing');
            }
            commitProposalDecision(context, {
              dependencies,
              appendAudit,
              proposal,
              plan: precondition.plan,
              verdict: precondition.verdict,
              approvalValidity: null,
              humanId: serving.phone.humanId,
              proof: {
                kind: 'paired_device',
                messagingChannelId: serving.phone.channelId,
                phoneName: serving.phone.name,
                passkeyCredentialId: confirmed === null ? null : confirmed.credentialId,
                methodClass: 'paired-device',
              },
              recordedAt: now.recordedAt,
            });
            return {
              kind: 'decided',
              actionId: proposal.action.record.id,
              outcome: decided,
              title: DecisionMaterialSchema.parse(proposal.assignment.material).title,
            };
          });
        }),
      );
    });

  const stopFromPhone: PairedPhoneDecisionPrograms['stopFromPhone'] = (input) =>
    Effect.gen(function* () {
      const observed = yield* resource
        .read((context) => Effect.sync(() => surface(context, input.channelId)))
        .pipe(answeringNothingRecorded(PAIRED_PHONE_STOP_SCOPE));
      if (observed.kind !== 'serving') return refusedStop(observed.kind);
      const key = canonicalJsonSha256({
        route: PAIRED_PHONE_STOP_CONTRACT,
        channelId: observed.phone.channelId,
        stopId: input.stopId,
      });
      const stopped = yield* stop.emergencyStopFromPairedPhone({
        humanId: observed.phone.humanId,
        messagingChannelId: observed.phone.channelId,
        phoneName: observed.phone.name,
        idempotencyKey: key,
        callerRequestId: key,
      });
      switch (stopped.kind) {
        case 'stopped':
          return stopped.replayed
            ? { kind: 'already_stopped' as const }
            : {
                kind: 'stopped' as const,
                cancelledActionIds: stopped.cancelledActionIds,
                coversUnlistedActions: stopped.coversUnlistedActions,
              };
        case 'needs_new_stop':
          return refusedStop('stale');
        case 'nothing_recorded':
          return refusedStop('nothing_recorded');
        case 'forbidden':
        case 'unknown':
        case 'rejected':
          return refusedStop('not_found');
      }
    });

  return {
    beginPasskeyRegistration,
    registerPasskey,
    beginDecision,
    decide,
    stopFromPhone,
  };
};
