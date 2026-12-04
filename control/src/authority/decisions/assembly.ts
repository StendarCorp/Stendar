import { createPublicKey, verify } from 'node:crypto';
import { Cause, Effect, Exit } from 'effect';
import { canonicalJsonBytes } from '../../contracts/index.js';
import {
  VerifiedPrincipalContextSchema,
  type SessionMethodClass,
  type VerifiedPrincipalContext,
} from '../../contracts/domain-envelopes.js';
import { readHumanAuthority } from '../../identity/assembly.js';
import {
  applyAcceptedCredentialChange,
  type CredentialDisclosure,
  credentialId,
  decisionReference,
  type CredentialOwner,
  type RevealedCredentialSecret,
} from '../../identity/credentials/assembly.js';
import { humanId, type HumanId } from '../../identity/index.js';
import {
  SessionTransitionError,
  decisionChallengeSigningBytes,
  type HumanSession,
  type HumanSessionService,
  type SessionProof,
  type SessionRejection,
  type SessionTransitionReason,
} from '../../identity/sessions/assembly.js';
import type { ProductDatabaseResource, TransactionContext } from '../../resources/index.js';
import type { CapabilityControlsDocument } from '../capability-controls/index.js';
import {
  GrantChangeRejected,
  applyAcceptedGrantChange,
  appendAuthorityAuditWithWorkspaceCopy,
  type AuthorityPersistenceAccess,
} from '../assembly.js';
import {
  CONTROL_CHANGE_V2_TABLES,
  ControlChangeDecisionRejected,
  activeGrantsRefusingAcceptance,
  commitControlChangeDecision,
  openControlChangeForDecision,
  readControlChangeForDecision,
  type ControlChangeActiveGrantReaders,
} from '../control-changes/assembly.js';
import type {
  ControlChangeKind,
  ControlChangeKindV2,
  ControlChangeProposalV2,
  ControlChangeRequest,
  ControlChangeRequestV2,
} from '../control-changes/index.js';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  controlChangeDecisionPrompt,
  controlChangeReadPrompt,
  decisionChallengeMaterial,
} from './index.js';

export type DecisionOutcome = 'accepted' | 'rejected' | 'changes_requested';

export type ControlChangeAcceptanceKind = Exclude<ControlChangeKindV2, ControlChangeKind>;

export type ControlChangeAcceptanceApplier<Kind extends ControlChangeAcceptanceKind> = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly request: ControlChangeRequest<
      Extract<ControlChangeProposalV2, { readonly kind: Kind }>
    >;
    readonly humanId: HumanId;
    readonly recordedAt: string;
  },
) => void;

export type ControlChangeAcceptanceAppliers = {
  readonly [Kind in ControlChangeAcceptanceKind]?: ControlChangeAcceptanceApplier<Kind>;
};

export type ControlChangeDecisionBaselines = {
  readonly change_capability_controls?: (
    context: TransactionContext,
    input: {
      readonly access: AuthorityPersistenceAccess;
      readonly request: ControlChangeRequest<
        Extract<ControlChangeProposalV2, { readonly kind: 'change_capability_controls' }>
      >;
    },
  ) => CapabilityControlsDocument | null;
};

export class ControlChangeAcceptanceRejected extends Error {
  constructor(message = 'control-change acceptance rejected') {
    super(message);
    this.name = 'ControlChangeAcceptanceRejected';
  }
}

export type DecisionBeginResult =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'authentication_required' }
  | { readonly kind: 'clock_uncertain' }
  | { readonly kind: 'approval_expired'; readonly request: ControlChangeRequestV2 }
  | { readonly kind: 'requester_withdrawn'; readonly request: ControlChangeRequestV2 }
  | { readonly kind: 'already_decided'; readonly request: ControlChangeRequestV2 }
  | { readonly kind: 'assignment_stale'; readonly request: ControlChangeRequestV2 }
  | {
      readonly kind: 'begun';
      readonly challengeId: string;
      readonly challenge: Uint8Array;
      readonly expiresAt: string;
      readonly prompt: ReturnType<typeof controlChangeDecisionPrompt>;
    };

export type DecisionResult =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'unsupported' }
  | {
      readonly kind: 'decided';
      readonly outcome: 'accepted' | 'rejected';
      readonly request: ControlChangeRequestV2;
      readonly credentialId: string | null;
      readonly secret: RevealedCredentialSecret | null;
    }
  | { readonly kind: 'already_decided'; readonly request: ControlChangeRequestV2 }
  | { readonly kind: 'requester_withdrawn'; readonly request: ControlChangeRequestV2 }
  | { readonly kind: 'approval_expired'; readonly request: ControlChangeRequestV2 }
  | { readonly kind: 'action_stale'; readonly request: ControlChangeRequestV2 }
  | { readonly kind: 'assignment_stale'; readonly request: ControlChangeRequestV2 }
  | { readonly kind: 'challenge_expired'; readonly request: ControlChangeRequestV2 }
  | { readonly kind: 'authentication_required' }
  | { readonly kind: 'clock_uncertain' };

export class DecisionAttemptError extends Error {
  readonly result: DecisionResult;

  constructor(result: DecisionResult) {
    super(result.kind);
    this.name = 'DecisionAttemptError';
    this.result = result;
  }
}

interface ClockSample {
  readonly now: number;
  readonly trusted: boolean;
  readonly recordedAt: string;
}

interface DecisionAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: string;
  readonly evidence: unknown;
  readonly actorId: string | null;
  readonly subjectCredentialIds?: readonly string[];
}

const sampleClock = (clock: {
  readonly wallClockNow: () => Effect.Effect<number>;
  readonly readCheckpoint: () => Effect.Effect<{
    readonly status: 'trusted' | 'clock_uncertain';
  } | null>;
}): Effect.Effect<ClockSample> =>
  Effect.gen(function* () {
    const now = yield* clock.wallClockNow();
    const checkpoint = yield* clock.readCheckpoint();
    if (!Number.isSafeInteger(now)) throw new TypeError('invalid trusted clock');
    return {
      now,
      trusted: checkpoint?.status === 'trusted',
      recordedAt: new Date(now).toISOString(),
    };
  });

const printableRuntimeInstanceId = (value: string): string => {
  if (value.length === 0 || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(
      'runtime instance ID must be a nonempty printable value of at most 128 characters',
    );
  }
  return value;
};

const assignedHuman = (request: ControlChangeRequestV2, id: HumanId): boolean =>
  request.assignment !== null && request.assignment.assignedHumanId === id;

const activeAssignment = (request: ControlChangeRequestV2, id: HumanId): boolean =>
  request.assignment !== null &&
  request.assignment.status === 'active' &&
  request.assignment.assignedHumanId === id;

const terminalResult = (
  request: ControlChangeRequestV2,
): Extract<
  DecisionResult,
  { readonly kind: 'already_decided' | 'requester_withdrawn' | 'approval_expired' }
> | null => {
  switch (request.state) {
    case 'accepted':
    case 'rejected':
      return { kind: 'already_decided', request };
    case 'requester_withdrawn':
      return { kind: 'requester_withdrawn', request };
    case 'approval_expired':
      return { kind: 'approval_expired', request };
    case 'pending':
      return null;
    default: {
      const unreachable: never = request.state;
      throw new TypeError(`unknown control-change state ${String(unreachable)}`);
    }
  }
};

export type DecisionChallengeRejection =
  | 'assignment_stale'
  | 'authentication_required'
  | 'clock_uncertain'
  | 'challenge_expired';

export type DecisionBeginRejection = Exclude<DecisionChallengeRejection, 'challenge_expired'>;

const challengeResult = (
  reason: SessionTransitionReason,
  request: ControlChangeRequestV2,
): DecisionResult => {
  const kind = decisionChallengeRejection(reason);
  switch (kind) {
    case 'authentication_required':
    case 'clock_uncertain':
      return { kind };
    case 'assignment_stale':
    case 'challenge_expired':
      return { kind, request };
    default: {
      const unreachable: never = kind;
      throw new TypeError(`unknown decision challenge result ${String(unreachable)}`);
    }
  }
};

export const decisionChallengeRejection = (
  reason: SessionTransitionReason,
): DecisionChallengeRejection => {
  switch (reason) {
    case 'authority-epoch':
      return 'assignment_stale';
    case 'revoked':
    case 'inactive-human':
    case 'credential-replaced':
    case 'released':
      return 'authentication_required';
    case 'clock-uncertain':
      return 'clock_uncertain';
    case 'missing':
    case 'malformed':
    case 'expired':
    case 'consumed':
    case 'epoch':
    case 'client-key':
    case 'invalid-signature':
    case 'material':
    case 'operation':
    case 'human':
    case 'binding':
      return 'challenge_expired';
    default: {
      const unreachable: never = reason;
      throw new TypeError(`unknown decision challenge result ${String(unreachable)}`);
    }
  }
};

const beginRejection = (
  rejection: SessionRejection,
  request: ControlChangeRequestV2,
): DecisionBeginResult => {
  const kind = decisionBeginRejection(rejection);
  return kind === 'assignment_stale' ? { kind, request } : { kind };
};

export const decisionBeginRejection = (rejection: SessionRejection): DecisionBeginRejection => {
  if (rejection.kind !== 'rejected') return 'authentication_required';
  switch (rejection.reason) {
    case 'clock-uncertain':
      return 'clock_uncertain';
    case 'authority-epoch':
      return 'assignment_stale';
    case 'malformed':
    case 'expired':
    case 'consumed':
    case 'missing':
    case 'epoch':
    case 'client-key':
    case 'invalid-signature':
    case 'invalid-client-key':
    case 'challenge-limit':
    case 'session-limit':
    case 'released':
    case 'wrong-secret':
    case 'dependency-failure':
    case 'credential-stale':
    case 'admission-limited':
    case 'inactive-human':
    case 'payload-digest':
    case 'payload-bounds':
    case 'request-replay':
    case 'request-limit':
    case 'runtime-instance':
    case 'session':
    case 'ended':
    case 'revoked':
    case 'credential-replaced':
    case 'method':
    case 'operation':
    case 'material':
    case 'human':
    case 'lifetime-bounds':
    case 'stale-version':
    case 'binding':
      return 'authentication_required';
    default: {
      const unreachable: never = rejection.reason;
      throw new TypeError(`unknown decision begin result ${String(unreachable)}`);
    }
  }
};

export const sessionSignedChallenge = (input: {
  readonly session: HumanSession;
  readonly challengeId: string;
  readonly challenge: Uint8Array;
  readonly material: Readonly<Record<string, number>>;
  readonly signature: Uint8Array;
  readonly operation?: string;
}): boolean => {
  if (
    input.challenge.byteLength !== 32 ||
    input.signature.byteLength !== 64 ||
    input.session.clientPublicKey.byteLength !== 32
  ) {
    return false;
  }
  try {
    return verify(
      null,
      Buffer.from(
        decisionChallengeSigningBytes({
          challengeId: input.challengeId,
          challenge: input.challenge,
          operation: input.operation ?? CONTROL_CHANGE_DECIDE_OPERATION,
          materialVersions: input.material,
          humanId: input.session.humanId,
          admissionEpoch: input.session.admissionEpoch,
          runtimeInstanceId: input.session.runtimeInstanceId,
        }),
      ),
      createPublicKey({
        key: Buffer.concat([
          Buffer.from('302a300506032b6570032100', 'hex'),
          Buffer.from(input.session.clientPublicKey),
        ]),
        format: 'der',
        type: 'spki',
      }),
      Buffer.from(input.signature),
    );
  } catch {
    return false;
  }
};

const racedResult = (request: ControlChangeRequestV2): DecisionResult =>
  terminalResult(request) ?? { kind: 'action_stale', request };

export const discardSecret = (secret: RevealedCredentialSecret | undefined): void => {
  if (secret === undefined) return;
  try {
    secret.reveal();
  } catch {
    return;
  }
};

const credentialRejection = (error: unknown): boolean =>
  error instanceof TypeError && error.message.startsWith('credential change rejected:');

const positiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

export const recordAuthorityDecision = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly requestId: string;
    readonly outcome: 'accepted' | 'rejected';
    readonly recordVersion: number;
    readonly revisionDigest: string;
    readonly assignmentVersion: number;
    readonly decisionEpoch: number;
    readonly humanId: HumanId;
    readonly sessionId: string;
    readonly methodClass: SessionMethodClass;
    readonly credentialId: string | null;
    readonly recordedAt: string;
  },
): void => {
  input.access.execute(
    context,
    `INSERT INTO ${CONTROL_CHANGE_V2_TABLES.decisions} (request_id, outcome, record_version, revision_digest, assignment_version, decision_epoch, human_id, session_id, method_class, credential_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.requestId,
      input.outcome,
      input.recordVersion,
      input.revisionDigest,
      input.assignmentVersion,
      input.decisionEpoch,
      input.humanId,
      input.sessionId,
      input.methodClass,
      input.credentialId,
      input.recordedAt,
    ],
  );
};

const sqlValuePresent = (value: unknown): boolean => value !== null && value !== undefined;

const actionVersionMatches = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  request: ControlChangeRequestV2,
): boolean => {
  const proposal = request.proposal;
  if (proposal.kind === 'issue_credential') return true;
  if (proposal.kind === 'change_credential_scopes') {
    const row = access.queryRows(
      context,
      'SELECT version, revoked_at FROM stendar_identity_credentials WHERE id = ?',
      [proposal.credentialId],
    )[0];
    return (
      row !== undefined &&
      !sqlValuePresent(row.revoked_at) &&
      Number(row.version) === proposal.expectedCredentialVersion
    );
  }
  if (proposal.kind !== 'change_route_management_grant') return true;
  const row = access.queryRows(
    context,
    "SELECT version, revoked_at FROM stendar_authority_grants WHERE human_id = ? AND permission = 'approval_routing:manage' AND scope = 'global'",
    [proposal.targetHumanId],
  )[0];
  if (row === undefined || Number(row.version) !== proposal.expectedGrantVersion) return false;
  const grantRevoked = sqlValuePresent(row.revoked_at);
  return proposal.change === 'revoke' ? !grantRevoked : grantRevoked;
};

const acceptanceSupported = (
  proposal: ControlChangeProposalV2,
  appliers: ControlChangeAcceptanceAppliers,
): boolean => {
  switch (proposal.kind) {
    case 'issue_credential':
    case 'change_credential_scopes':
    case 'change_route_management_grant':
      return true;
    case 'create_standing_authorization':
    case 'change_policy':
    case 'grant_emergency_authority':
    case 'change_valuation_settings':
    case 'change_capability_controls':
      return appliers[proposal.kind] !== undefined;
    default: {
      const unreachable: never = proposal;
      throw new TypeError(`unknown control-change kind ${String(unreachable)}`);
    }
  }
};

const requiredApplier = <Applier>(applier: Applier | undefined): Applier => {
  if (applier === undefined) throw new TypeError('control-change acceptance has no applier');
  return applier;
};

const applyAcceptedChange = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly credentials: CredentialOwner;
    readonly appliers: ControlChangeAcceptanceAppliers;
    readonly request: ControlChangeRequestV2;
    readonly humanId: HumanId;
    readonly recordedAt: string;
    readonly disclosure: CredentialDisclosure;
  },
): void => {
  const proposal = input.request.proposal;
  const applied = {
    access: input.access,
    humanId: input.humanId,
    recordedAt: input.recordedAt,
  };
  switch (proposal.kind) {
    case 'change_route_management_grant':
      applyAcceptedGrantChange(context, {
        access: input.access,
        targetHumanId: proposal.targetHumanId,
        change: proposal.change,
        expectedGrantVersion: proposal.expectedGrantVersion,
        recordedAt: input.recordedAt,
      });
      return;
    case 'issue_credential':
      applyAcceptedCredentialChange(context, {
        owner: input.credentials,
        disclosure: input.disclosure,
        change: {
          kind: 'issue',
          request: {
            kind: proposal.principalKind,
            displayName: proposal.displayName,
            decidingHumanId: input.humanId,
            decisionReference: decisionReference(input.request.id),
            scopes: proposal.scopes,
            issuedAt: input.recordedAt,
            expiresAt: proposal.expiresAt,
            ...(proposal.osAccount === undefined ? {} : { osAccount: proposal.osAccount }),
          },
        },
      });
      return;
    case 'change_credential_scopes':
      applyAcceptedCredentialChange(context, {
        owner: input.credentials,
        disclosure: input.disclosure,
        change: {
          kind: 'change-scopes',
          request: {
            credentialId: credentialId(proposal.credentialId),
            scopes: proposal.scopes,
            expectedVersion: proposal.expectedCredentialVersion,
          },
        },
      });
      return;
    case 'create_standing_authorization':
      requiredApplier(input.appliers.create_standing_authorization)(context, {
        ...applied,
        request: { ...input.request, proposal },
      });
      return;
    case 'change_policy':
      requiredApplier(input.appliers.change_policy)(context, {
        ...applied,
        request: { ...input.request, proposal },
      });
      return;
    case 'grant_emergency_authority':
      requiredApplier(input.appliers.grant_emergency_authority)(context, {
        ...applied,
        request: { ...input.request, proposal },
      });
      return;
    case 'change_valuation_settings':
      requiredApplier(input.appliers.change_valuation_settings)(context, {
        ...applied,
        request: { ...input.request, proposal },
      });
      return;
    case 'change_capability_controls':
      requiredApplier(input.appliers.change_capability_controls)(context, {
        ...applied,
        request: { ...input.request, proposal },
      });
      return;
    default: {
      const unreachable: never = proposal;
      throw new TypeError(`unknown control-change kind ${String(unreachable)}`);
    }
  }
};

export const createDecisionOwner = (input: {
  readonly resource: ProductDatabaseResource;
  readonly sessions: HumanSessionService;
  readonly access: AuthorityPersistenceAccess;
  readonly credentials: CredentialOwner;
  readonly clock: {
    readonly wallClockNow: () => Effect.Effect<number>;
    readonly readCheckpoint: () => Effect.Effect<{
      readonly status: 'trusted' | 'clock_uncertain';
    } | null>;
  };
  readonly runtimeInstanceId: string;
  readonly appendAudit: (context: TransactionContext, record: DecisionAuditRecord) => void;
  readonly acceptanceAppliers?: ControlChangeAcceptanceAppliers;
  readonly decisionBaselines?: ControlChangeDecisionBaselines;
  readonly activeGrants: ControlChangeActiveGrantReaders;
}) => {
  const instanceId = printableRuntimeInstanceId(input.runtimeInstanceId);
  const appliers = input.acceptanceAppliers ?? {};
  const baselines = input.decisionBaselines ?? {};
  const capabilityControlsBaseline = (request: ControlChangeRequestV2) => {
    const { proposal } = request;
    const read = baselines.change_capability_controls;
    if (proposal.kind !== 'change_capability_controls' || read === undefined) {
      return Effect.succeed(null);
    }
    return input.resource.read((context) =>
      Effect.sync(() => read(context, { access: input.access, request: { ...request, proposal } })),
    );
  };
  const openRequest = (time: ClockSample, requestId: string) =>
    input.resource.write((context) =>
      Effect.sync(() =>
        openControlChangeForDecision(context, {
          access: input.access,
          time,
          appendAudit: input.appendAudit,
          runtimeInstanceId: instanceId,
          requestId,
        }),
      ),
    );
  const sessionFor = (human: HumanId, sessionId: string, time: ClockSample) =>
    Effect.gen(function* () {
      if (!/^hse_[0-9a-f]{32}$/u.test(sessionId)) return null;
      const read = yield* input.sessions.readSession(sessionId);
      if (
        read.kind !== 'session' ||
        read.session.humanId !== human ||
        Date.parse(read.session.expiresAt) <= time.now
      ) {
        return null;
      }
      return read.session;
    });
  const hiddenBegin = (
    request: ControlChangeRequestV2 | null,
    id: HumanId,
  ): DecisionBeginResult | null => {
    if (request === null) return { kind: 'unknown' };
    if (request.state === 'pending') {
      return activeAssignment(request, id) ? null : { kind: 'unknown' };
    }
    if (!assignedHuman(request, id)) return { kind: 'unknown' };
    return terminalResult(request);
  };
  const hiddenDecision = (
    request: ControlChangeRequestV2 | null,
    id: HumanId,
  ): DecisionResult | null => {
    if (request === null) return { kind: 'unknown' };
    if (request.state === 'pending') {
      return activeAssignment(request, id) ? null : { kind: 'forbidden' };
    }
    if (!assignedHuman(request, id)) return { kind: 'forbidden' };
    return terminalResult(request);
  };
  return {
    readPrompt: (request: ControlChangeRequestV2) =>
      Effect.map(capabilityControlsBaseline(request), (baseline) =>
        controlChangeReadPrompt(request, baseline),
      ),
    beginDecision: (request: {
      readonly principal: unknown;
      readonly requestId: string;
      readonly sessionId: string;
      readonly proof: SessionProof;
      readonly issuable?: (challenge: Uint8Array) => boolean;
    }): Effect.Effect<DecisionBeginResult, Error> =>
      Effect.gen(function* () {
        const principal = VerifiedPrincipalContextSchema.safeParse(request.principal);
        if (!principal.success) return { kind: 'unknown' as const };
        const parsed = principal.data;
        if (parsed.kind !== 'human-session') return { kind: 'unknown' as const };
        const time = yield* sampleClock(input.clock);
        const preview = yield* input.resource.read((context) =>
          Effect.sync(() => readControlChangeForDecision(context, input.access, request.requestId)),
        );
        const human = humanId(parsed.humanId);
        const hidden = hiddenBegin(preview, human);
        if (hidden !== null) return hidden;
        if (preview === null) return { kind: 'unknown' as const };
        if (request.proof.sessionId !== request.sessionId) {
          return { kind: 'authentication_required' as const };
        }
        if (!time.trusted) return { kind: 'clock_uncertain' as const };
        const session = yield* sessionFor(human, request.sessionId, time);
        if (session === null) return { kind: 'authentication_required' as const };
        const opened = yield* openRequest(time, request.requestId);
        if (opened === null || opened.state !== 'pending' || opened.assignment === null) {
          return opened === null
            ? { kind: 'unknown' as const }
            : (terminalResult(opened) ?? { kind: 'unknown' as const });
        }
        const material = decisionChallengeMaterial(opened);
        const payload = canonicalJsonBytes({
          materialVersions: material,
          operation: CONTROL_CHANGE_DECIDE_OPERATION,
        });
        const begun = yield* input.sessions.beginChallenge({
          proof: request.proof,
          payload,
          operation: CONTROL_CHANGE_DECIDE_OPERATION,
          materialVersions: material,
          ...(request.issuable === undefined ? {} : { issuable: request.issuable }),
        });
        if (begun.kind !== 'challenge') return beginRejection(begun, opened);
        const baseline = yield* capabilityControlsBaseline(opened);
        return {
          kind: 'begun' as const,
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          expiresAt: begun.expiresAt,
          prompt: controlChangeDecisionPrompt(opened, begun.expiresAt, baseline),
        };
      }),
    decide: (request: {
      readonly principal: unknown;
      readonly requestId: string;
      readonly expectedRecordVersion: number;
      readonly expectedRevisionDigest: string;
      readonly expectedAssignmentVersion: number;
      readonly outcome: DecisionOutcome;
      readonly sessionId: string;
      readonly challengeId: string;
      readonly challenge: Uint8Array;
      readonly signature: Uint8Array;
    }): Effect.Effect<DecisionResult, Error> =>
      Effect.gen(function* () {
        const principal = VerifiedPrincipalContextSchema.safeParse(request.principal);
        if (!principal.success) return { kind: 'unknown' as const };
        const parsed = principal.data;
        if (parsed.kind !== 'human-session') return { kind: 'unknown' as const };
        const time = yield* sampleClock(input.clock);
        const preview = yield* openRequest(time, request.requestId);
        const human = humanId(parsed.humanId);
        const hidden = hiddenDecision(preview, human);
        if (hidden !== null) return hidden;
        if (!time.trusted) return { kind: 'clock_uncertain' as const };
        const session = yield* sessionFor(human, request.sessionId, time);
        if (session === null) return { kind: 'authentication_required' as const };
        const exit = yield* Effect.exit(
          input.sessions.resource.write((context) =>
            Effect.sync(() =>
              decideInTransaction(context, {
                access: input.access,
                credentials: input.credentials,
                sessions: input.sessions,
                appendAudit: input.appendAudit,
                runtimeInstanceId: instanceId,
                appliers,
                activeGrants: input.activeGrants,
                principal: parsed,
                request,
              }),
            ),
          ),
        );
        if (Exit.isSuccess(exit)) return exit.value;
        const failure = Cause.squash(exit.cause);
        if (failure instanceof DecisionAttemptError) return failure.result;
        return yield* Effect.failCause(exit.cause);
      }),
    reassign: (): Effect.Effect<{ readonly kind: 'unsupported' }> =>
      Effect.succeed({ kind: 'unsupported' as const }),
  };
};

const decideInTransaction = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly credentials: CredentialOwner;
    readonly sessions: HumanSessionService;
    readonly appendAudit: (context: TransactionContext, record: DecisionAuditRecord) => void;
    readonly runtimeInstanceId: string;
    readonly appliers: ControlChangeAcceptanceAppliers;
    readonly activeGrants: ControlChangeActiveGrantReaders;
    readonly principal: Extract<VerifiedPrincipalContext, { readonly kind: 'human-session' }>;
    readonly request: {
      readonly requestId: string;
      readonly expectedRecordVersion: number;
      readonly expectedRevisionDigest: string;
      readonly expectedAssignmentVersion: number;
      readonly outcome: DecisionOutcome;
      readonly sessionId: string;
      readonly challengeId: string;
      readonly challenge: Uint8Array;
      readonly signature: Uint8Array;
    };
  },
): DecisionResult => {
  const transactionClock = input.sessions.readTransactionClock(context);
  if (transactionClock.kind !== 'trusted' || !Number.isSafeInteger(transactionClock.now)) {
    return { kind: 'clock_uncertain' };
  }
  const time: ClockSample = {
    now: transactionClock.now,
    trusted: true,
    recordedAt: new Date(transactionClock.now).toISOString(),
  };
  const opened = openControlChangeForDecision(context, {
    access: input.access,
    time,
    appendAudit: input.appendAudit,
    runtimeInstanceId: input.runtimeInstanceId,
    requestId: input.request.requestId,
  });
  const human = humanId(input.principal.humanId);
  if (opened === null) return { kind: 'unknown' };
  if (opened.state === 'pending' && !activeAssignment(opened, human)) return { kind: 'forbidden' };
  if (!assignedHuman(opened, human)) return { kind: 'forbidden' };
  const terminal = terminalResult(opened);
  if (terminal !== null) return terminal;
  const live = Effect.runSync(input.sessions.readSession(input.request.sessionId));
  if (
    live.kind !== 'session' ||
    live.session.humanId !== human ||
    Date.parse(live.session.expiresAt) <= time.now
  ) {
    return { kind: 'authentication_required' };
  }
  const session = live.session;
  if (input.request.outcome === 'changes_requested') return { kind: 'unsupported' };
  if (
    input.request.outcome === 'accepted' &&
    !acceptanceSupported(opened.proposal, input.appliers)
  ) {
    return { kind: 'unsupported' };
  }
  if (opened.assignment === null) return { kind: 'forbidden' };
  if (
    !positiveInteger(input.request.expectedRecordVersion) ||
    opened.recordVersion !== input.request.expectedRecordVersion ||
    opened.revisionDigest !== input.request.expectedRevisionDigest
  ) {
    return { kind: 'action_stale', request: opened };
  }
  if (
    !positiveInteger(input.request.expectedAssignmentVersion) ||
    opened.assignment.version !== input.request.expectedAssignmentVersion
  ) {
    return { kind: 'assignment_stale', request: opened };
  }
  const authority = readHumanAuthority(context, input.access, human);
  if (authority.state !== 'active' || authority.epoch !== opened.assignment.humanAuthorityEpoch) {
    return { kind: 'assignment_stale', request: opened };
  }
  if (
    input.request.outcome === 'accepted' &&
    (!actionVersionMatches(context, input.access, opened) ||
      activeGrantsRefusingAcceptance(context, {
        access: input.access,
        activeGrants: input.activeGrants,
        request: opened,
        now: time.now,
      }).length > 0)
  ) {
    return { kind: 'action_stale', request: opened };
  }
  const material = decisionChallengeMaterial(opened);
  if (
    !sessionSignedChallenge({
      session,
      challengeId: input.request.challengeId,
      challenge: input.request.challenge,
      material,
      signature: input.request.signature,
    })
  ) {
    return { kind: 'challenge_expired', request: opened };
  }
  try {
    input.sessions.consumeDecisionChallenge(context, {
      challengeId: input.request.challengeId,
      signature: input.request.signature,
      operation: CONTROL_CHANGE_DECIDE_OPERATION,
      materialVersions: material,
      humanId: human,
    });
  } catch (error) {
    if (error instanceof SessionTransitionError) return challengeResult(error.reason, opened);
    throw error;
  }
  const disclosure: CredentialDisclosure = {};
  try {
    const committed = commitControlChangeDecision(context, {
      access: input.access,
      requestId: opened.id,
      expectedRecordVersion: opened.recordVersion,
      expectedRevisionDigest: opened.revisionDigest,
      outcome: input.request.outcome,
    });
    if (input.request.outcome === 'accepted') {
      applyAcceptedChange(context, {
        access: input.access,
        credentials: input.credentials,
        appliers: input.appliers,
        request: opened,
        humanId: human,
        recordedAt: time.recordedAt,
        disclosure,
      });
    }
    recordAuthorityDecision(context, {
      access: input.access,
      requestId: committed.id,
      outcome: input.request.outcome,
      recordVersion: committed.recordVersion,
      revisionDigest: committed.revisionDigest,
      assignmentVersion: opened.assignment.version,
      decisionEpoch: committed.decisionEpoch,
      humanId: human,
      sessionId: session.sessionId,
      methodClass: session.methodClass,
      credentialId: disclosure.credentialId ?? null,
      recordedAt: time.recordedAt,
    });
    appendAuthorityAuditWithWorkspaceCopy(context, {
      appendAudit: input.appendAudit,
      workspaceId: committed.workspaceId,
      record: {
        id: `authority-control-change-decide-${committed.id}-${committed.recordVersion}`,
        recordedAt: time.recordedAt,
        scope: 'authority',
        eventType: 'authority.control-change.decide',
        actorId: human,
        subjectCredentialIds:
          disclosure.credentialId === undefined ? [] : [disclosure.credentialId],
        evidence: {
          requestId: committed.id,
          recordVersion: committed.recordVersion,
          decisionEpoch: committed.decisionEpoch,
          category: committed.category,
          revisionDigest: committed.revisionDigest,
          state: committed.state,
          outcome: input.request.outcome,
          methodClass: session.methodClass,
        },
      },
    });
    if (disclosure.issued !== undefined && disclosure.credentialId !== undefined) {
      input.appendAudit(context, {
        id: `identity-credential-issued-${disclosure.credentialId}`,
        recordedAt: time.recordedAt,
        scope: 'default',
        eventType: 'identity.credential.issued',
        actorId: human,
        subjectCredentialIds: [disclosure.credentialId],
        evidence: {
          credentialId: disclosure.credentialId,
          principalId: disclosure.issued.principalId,
          osAccount: disclosure.issued.osAccount,
        },
      });
    }
    const secret =
      input.request.outcome === 'accepted' &&
      opened.proposal.kind === 'issue_credential' &&
      disclosure.secret !== undefined
        ? disclosure.secret
        : null;
    if (secret === null) discardSecret(disclosure.secret);
    return {
      kind: 'decided',
      outcome: input.request.outcome,
      request: committed,
      credentialId: disclosure.credentialId ?? null,
      secret,
    };
  } catch (error) {
    discardSecret(disclosure.secret);
    if (error instanceof ControlChangeDecisionRejected) {
      throw new DecisionAttemptError(racedResult(error.request));
    }
    if (
      error instanceof GrantChangeRejected ||
      error instanceof ControlChangeAcceptanceRejected ||
      credentialRejection(error)
    ) {
      throw new DecisionAttemptError({ kind: 'action_stale', request: opened });
    }
    throw error;
  }
};
