import type { AuditRecordInput } from '../../audit/index.js';
import type { OperationGrantEvidence } from '../../contracts/operation-contract.js';
import type { TransactionContext } from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import { confirmGrantInTransaction } from './assembly.js';
import type { TrustedNow } from './credential-association-programs.js';
import {
  askStandingAt,
  listStandingOwnerConfirmations,
  readOwnerConfirmation,
  settleOwnerConfirmation,
  type OwnerConfirmation,
  type OwnerConfirmationPosition,
  type OwnerConfirmationState,
} from './confirmations.js';

type AppendAudit = (context: TransactionContext, record: AuditRecordInput) => void;

export const OWNER_CONFIRMATION_LIST_MAXIMUM = 100;

export const OWNER_CONFIRMATION_REFUSALS = [
  'unknown-confirmation',
  'not-pending',
  'expired',
  'link-ended',
  'input-changed',
  'state-changed',
] as const;
export type OwnerConfirmationRefusal = (typeof OWNER_CONFIRMATION_REFUSALS)[number];

const standingOf = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly confirmation: OwnerConfirmation;
    readonly now: TrustedNow;
  },
): OwnerConfirmationState =>
  askStandingAt(context, {
    access: input.access,
    confirmation: input.confirmation,
    nowMilliseconds: input.now.milliseconds,
  });

export const listOwnerConfirmations = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly now: TrustedNow;
    readonly after: OwnerConfirmationPosition | null;
    readonly confirmationId: string | null;
  },
): {
  readonly confirmations: readonly OwnerConfirmation[];
  readonly nextAfter: OwnerConfirmationPosition | null;
} => {
  const ownerId = String(
    confirmGrantInTransaction(context, { access: input.access, grant: input.grant }).ownerId,
  );
  const standing = (confirmation: OwnerConfirmation): OwnerConfirmation => ({
    ...confirmation,
    state: standingOf(context, { access: input.access, confirmation, now: input.now }),
  });
  if (input.confirmationId !== null) {
    const one = readOwnerConfirmation(context, {
      access: input.access,
      confirmationId: input.confirmationId,
    });
    return {
      confirmations: one === null || one.ownerId !== ownerId ? [] : [standing(one)],
      nextAfter: null,
    };
  }
  const scanned = listStandingOwnerConfirmations(context, {
    access: input.access,
    ownerId,
    nowMilliseconds: input.now.milliseconds,
    after: input.after,
    limit: OWNER_CONFIRMATION_LIST_MAXIMUM + 1,
  });
  const page = scanned.slice(0, OWNER_CONFIRMATION_LIST_MAXIMUM);
  const last = page.at(-1);
  return {
    confirmations: page,
    nextAfter:
      scanned.length > OWNER_CONFIRMATION_LIST_MAXIMUM && last !== undefined
        ? { createdAt: last.createdAt, confirmationId: last.id }
        : null,
  };
};

type ConfirmationAnswer =
  | { readonly kind: 'confirm'; readonly inputDigest: string }
  | { readonly kind: 'decline' };

type Refused = { readonly kind: 'refused'; readonly reason: OwnerConfirmationRefusal };

const pendingAnswerable = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly confirmationId: string;
  },
):
  | {
      readonly kind: 'pending';
      readonly confirmation: OwnerConfirmation;
      readonly settle: (
        state: Exclude<OwnerConfirmationState, 'pending'>,
        outcome?: string,
      ) => OwnerConfirmation;
    }
  | Refused => {
  const decision = confirmGrantInTransaction(context, {
    access: input.access,
    grant: input.grant,
  });
  const confirmation = readOwnerConfirmation(context, {
    access: input.access,
    confirmationId: input.confirmationId,
  });
  if (confirmation === null || confirmation.ownerId !== String(decision.ownerId)) {
    return { kind: 'refused', reason: 'unknown-confirmation' };
  }
  const settle = (state: Exclude<OwnerConfirmationState, 'pending'>, outcome?: string) =>
    settleOwnerConfirmation(context, {
      access: input.access,
      appendAudit: input.appendAudit,
      confirmation,
      state,
      actorId: String(decision.ownerId),
      recordedAt: input.now.recordedAt,
      ...(outcome === undefined ? {} : { outcome }),
    });
  if (confirmation.state === 'outdated' && confirmation.judgedFactJson === null) {
    settle('outdated');
    return { kind: 'refused', reason: 'state-changed' };
  }
  if (confirmation.state !== 'pending') return { kind: 'refused', reason: 'not-pending' };
  const standing = standingOf(context, { access: input.access, confirmation, now: input.now });
  if (standing === 'expired') {
    settle('expired');
    return { kind: 'refused', reason: 'expired' };
  }
  if (standing === 'withdrawn') {
    settle('withdrawn');
    return { kind: 'refused', reason: 'link-ended' };
  }
  return { kind: 'pending', confirmation, settle };
};

export const settleOwnConfirmation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly confirmationId: string;
    readonly answer: ConfirmationAnswer;
  },
):
  | { readonly kind: 'settled'; readonly confirmation: OwnerConfirmation }
  | { readonly kind: 'answerable'; readonly confirmation: OwnerConfirmation }
  | Refused => {
  const pending = pendingAnswerable(context, input);
  if (pending.kind === 'refused') return pending;
  if (input.answer.kind === 'decline') {
    return { kind: 'settled', confirmation: pending.settle('declined') };
  }
  if (input.answer.inputDigest !== pending.confirmation.inputDigest) {
    return { kind: 'refused', reason: 'input-changed' };
  }
  return { kind: 'answerable', confirmation: pending.confirmation };
};

export const answerOwnConfirmationInWrite = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly confirmationId: string;
    readonly judgedFactJson: string;
  },
):
  | {
      readonly kind: 'answerable';
      readonly confirm: (outcome: string) => OwnerConfirmation;
    }
  | Refused => {
  const pending = pendingAnswerable(context, input);
  if (pending.kind === 'refused') return pending;
  if (
    pending.confirmation.operationId !== input.grant.operationId ||
    pending.confirmation.inputDigest !== input.grant.inputDigest
  ) {
    return { kind: 'refused', reason: 'input-changed' };
  }
  if (pending.confirmation.judgedFactJson !== input.judgedFactJson) {
    pending.settle('outdated');
    return { kind: 'refused', reason: 'state-changed' };
  }
  return { kind: 'answerable', confirm: (outcome) => pending.settle('confirmed', outcome) };
};
