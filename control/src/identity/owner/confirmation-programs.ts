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
} from './confirmations.js';

type AppendAudit = (context: TransactionContext, record: AuditRecordInput) => void;

export const OWNER_CONFIRMATION_LIST_MAXIMUM = 100;

const OWNER_CONFIRMATION_REFUSALS = [
  'unknown-confirmation',
  'not-pending',
  'expired',
  'input-changed',
] as const;
export type OwnerConfirmationRefusal = (typeof OWNER_CONFIRMATION_REFUSALS)[number];

const expired = (confirmation: OwnerConfirmation, now: TrustedNow) =>
  Date.parse(confirmation.expiresAt) <= now.milliseconds;

export const listOwnerConfirmations = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly now: TrustedNow;
  },
): { readonly confirmations: readonly OwnerConfirmation[]; readonly more: boolean } => {
  const ownerId = confirmGrantInTransaction(context, {
    access: input.access,
    grant: input.grant,
  }).ownerId;
  const waiting = listPendingOwnerConfirmations(context, {
    access: input.access,
    ownerId: String(ownerId),
    waitingAt: new Date(input.now.milliseconds).toISOString(),
    limit: OWNER_CONFIRMATION_LIST_MAXIMUM + 1,
  });
  return {
    confirmations: waiting.slice(0, OWNER_CONFIRMATION_LIST_MAXIMUM),
    more: waiting.length > OWNER_CONFIRMATION_LIST_MAXIMUM,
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
  if (confirmation.state !== 'pending') return { kind: 'refused', reason: 'not-pending' };
  const settle = (state: 'confirmed' | 'declined' | 'expired') =>
    settleOwnerConfirmation(context, {
      access: input.access,
      appendAudit: input.appendAudit,
      confirmation,
      state,
      actorId: String(decision.ownerId),
      recordedAt: input.now.recordedAt,
    });
  if (expired(confirmation, input.now)) {
    settle('expired');
    return { kind: 'refused', reason: 'expired' };
  }
  if (input.answer.kind === 'decline') {
    return { kind: 'settled', confirmation: settle('declined') };
  }
  if (input.answer.inputDigest !== confirmation.inputDigest) {
    return { kind: 'refused', reason: 'input-changed' };
  }
  return { kind: 'settled', confirmation: settle('confirmed') };
};
