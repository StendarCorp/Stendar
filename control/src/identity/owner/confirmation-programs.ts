import type { AuditRecordInput } from '../../audit/index.js';
import type { OperationGrantEvidence } from '../../contracts/operation-contract.js';
import type { TransactionContext } from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import { confirmGrantInTransaction } from './assembly.js';
import type { TrustedNow } from './credential-association-programs.js';
import {
  listPendingOwnerConfirmations,
  readOwnerConfirmation,
  settleOwnerConfirmation,
  type OwnerConfirmation,
  type OwnerConfirmationPosition,
  type OwnerConfirmationState,
} from './confirmations.js';
import { readAssociatedCredential, readCredentialAssociation } from './credential-associations.js';

type AppendAudit = (context: TransactionContext, record: AuditRecordInput) => void;

export const OWNER_CONFIRMATION_LIST_MAXIMUM = 100;

const OWNER_CONFIRMATION_REFUSALS = [
  'unknown-confirmation',
  'not-pending',
  'expired',
  'link-ended',
  'input-changed',
] as const;
export type OwnerConfirmationRefusal = (typeof OWNER_CONFIRMATION_REFUSALS)[number];

const expired = (confirmation: OwnerConfirmation, now: TrustedNow) =>
  Date.parse(confirmation.expiresAt) <= now.milliseconds;

const stillLinked = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly confirmation: OwnerConfirmation;
    readonly now: TrustedNow;
  },
): boolean => {
  const { confirmation, now } = input;
  const association = readCredentialAssociation(context, {
    access: input.access,
    associationId: confirmation.associationId,
  });
  const credential = readAssociatedCredential(context, input.access, confirmation.credentialId);
  return (
    association !== null &&
    association.revokedAt === null &&
    association.access === 'unrestricted' &&
    association.principalId === confirmation.ownerId &&
    association.credentialRef === confirmation.credentialId &&
    (association.expiresAt === null || Date.parse(association.expiresAt) > now.milliseconds) &&
    credential !== null &&
    !credential.revoked &&
    credential.revocationVersion === confirmation.credentialRevocationVersion &&
    Date.parse(credential.expiresAt) > now.milliseconds
  );
};

const standingOf = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly confirmation: OwnerConfirmation;
    readonly now: TrustedNow;
  },
): OwnerConfirmationState => {
  if (input.confirmation.state !== 'pending') return input.confirmation.state;
  if (expired(input.confirmation, input.now)) return 'expired';
  return stillLinked(context, input) ? 'pending' : 'withdrawn';
};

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
  const scanned = listPendingOwnerConfirmations(context, {
    access: input.access,
    ownerId,
    after: input.after,
    limit: OWNER_CONFIRMATION_LIST_MAXIMUM + 1,
  });
  const examined = scanned.slice(0, OWNER_CONFIRMATION_LIST_MAXIMUM);
  const last = examined.at(-1);
  return {
    confirmations: examined
      .map(standing)
      .filter((confirmation) => confirmation.state === 'pending'),
    nextAfter:
      scanned.length > OWNER_CONFIRMATION_LIST_MAXIMUM && last !== undefined
        ? { createdAt: last.createdAt, confirmationId: last.id }
        : null,
  };
};

export const settleOwnConfirmation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly confirmationId: string;
    readonly answer:
      | { readonly kind: 'confirm'; readonly inputDigest: string }
      | { readonly kind: 'decline' };
  },
):
  | { readonly kind: 'settled'; readonly confirmation: OwnerConfirmation }
  | { readonly kind: 'refused'; readonly reason: OwnerConfirmationRefusal } => {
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
  const standing = standingOf(context, { access: input.access, confirmation, now: input.now });
  const settle = (state: 'confirmed' | 'declined' | 'expired' | 'withdrawn') =>
    settleOwnerConfirmation(context, {
      access: input.access,
      appendAudit: input.appendAudit,
      confirmation,
      state,
      actorId: String(decision.ownerId),
      recordedAt: input.now.recordedAt,
    });
  if (confirmation.state !== 'pending') return { kind: 'refused', reason: 'not-pending' };
  if (standing === 'expired') {
    settle('expired');
    return { kind: 'refused', reason: 'expired' };
  }
  if (standing === 'withdrawn') {
    settle('withdrawn');
    return { kind: 'refused', reason: 'link-ended' };
  }
  if (input.answer.kind === 'decline') {
    return { kind: 'settled', confirmation: settle('declined') };
  }
  if (input.answer.inputDigest !== confirmation.inputDigest) {
    return { kind: 'refused', reason: 'input-changed' };
  }
  return { kind: 'settled', confirmation: settle('confirmed') };
};
