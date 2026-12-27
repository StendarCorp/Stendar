import type { StoredRow, StoredColumns, TransactionContext } from '@stendar/control/resources';
import {
  ENROLLMENT_CLAIM_VALIDITY_MILLISECONDS,
  EnrollmentClaimSchema,
  type EnrollmentClaim,
  type EnrollmentClaimId,
  type EnrollmentRequestId,
} from './index.js';
import {
  CONNECTIONS_TABLES,
  parseStored,
  singleRow,
  type ConnectionsPersistenceAccess,
} from './persistence.js';

const claimColumns =
  'claim_id, request_id, human_id, session_id, admission_epoch, state, claimed_at, expires_at_milliseconds, ended_at';

const claimFromRow = (row: StoredColumns): unknown => ({
  claimId: row.claim_id,
  requestId: row.request_id,
  humanId: row.human_id,
  sessionId: row.session_id,
  admissionEpoch: row.admission_epoch,
  state: row.state,
  claimedAt: row.claimed_at,
  expiresAtMilliseconds: row.expires_at_milliseconds,
  endedAt: row.ended_at,
});

const claimOfRow = (row: StoredRow, id?: string) =>
  row.decode(
    'enrollment',
    (row): EnrollmentClaim =>
      parseStored(
        'enrollment_claim',
        id ?? (typeof row.claim_id === 'string' ? row.claim_id : 'unknown'),
        EnrollmentClaimSchema,
        claimFromRow(row),
      ),
  );

export const readEnrollmentClaim = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly claimId: EnrollmentClaimId },
): EnrollmentClaim | null => {
  const row = singleRow(
    input.access.queryRows(
      context,
      `SELECT ${claimColumns} FROM ${CONNECTIONS_TABLES.enrollmentClaims} WHERE claim_id = ?`,
      [input.claimId],
    ),
    'enrollment_claim',
    input.claimId,
  );
  return row === null ? null : claimOfRow(row, input.claimId);
};

const activeClaimState = 'active' satisfies EnrollmentClaim['state'];

export const listExpiredActiveEnrollmentClaims = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly admissionEpoch: number;
    readonly nowMilliseconds: number;
  },
): readonly EnrollmentClaim[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${claimColumns} FROM ${CONNECTIONS_TABLES.enrollmentClaims} WHERE state = ? AND (admission_epoch <> ? OR expires_at_milliseconds <= ?) ORDER BY expires_at_milliseconds, claim_id`,
      [activeClaimState, input.admissionEpoch, input.nowMilliseconds],
    )
    .map((row) => claimOfRow(row));

export const createEnrollmentClaim = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly claimId: EnrollmentClaimId;
    readonly requestId: EnrollmentRequestId;
    readonly humanId: string;
    readonly sessionId: string;
    readonly admissionEpoch: number;
    readonly recordedAt: string;
    readonly nowMilliseconds: number;
  },
): EnrollmentClaim => {
  const claim = EnrollmentClaimSchema.parse({
    claimId: input.claimId,
    requestId: input.requestId,
    humanId: input.humanId,
    sessionId: input.sessionId,
    admissionEpoch: input.admissionEpoch,
    state: 'active',
    claimedAt: input.recordedAt,
    expiresAtMilliseconds: input.nowMilliseconds + ENROLLMENT_CLAIM_VALIDITY_MILLISECONDS,
    endedAt: null,
  });
  input.access.execute(
    context,
    `INSERT INTO ${CONNECTIONS_TABLES.enrollmentClaims} (${claimColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      claim.claimId,
      claim.requestId,
      claim.humanId,
      claim.sessionId,
      claim.admissionEpoch,
      claim.state,
      claim.claimedAt,
      claim.expiresAtMilliseconds,
      claim.endedAt,
    ],
  );
  return claim;
};

const endEnrollmentClaim = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly claimId: EnrollmentClaimId;
    readonly to: Exclude<EnrollmentClaim['state'], 'active'>;
    readonly recordedAt: string;
  },
): EnrollmentClaim => {
  const current = readEnrollmentClaim(context, input);
  if (current === null) throw new TypeError(`enrollment claim ${input.claimId} does not exist`);
  if (current.state !== 'active') {
    throw new TypeError(`enrollment claim cannot move from ${current.state} to ${input.to}`);
  }
  const ended = EnrollmentClaimSchema.parse({
    ...current,
    state: input.to,
    endedAt: input.recordedAt,
  });
  input.access.execute(
    context,
    `UPDATE ${CONNECTIONS_TABLES.enrollmentClaims} SET state = ?, ended_at = ? WHERE claim_id = ? AND state = ?`,
    [ended.state, ended.endedAt, ended.claimId, current.state],
  );
  return ended;
};

export type EnrollmentClaimRelease = Extract<EnrollmentClaim['state'], 'released' | 'expired'>;

export const releaseEnrollmentClaim = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly claimId: EnrollmentClaimId;
    readonly to: EnrollmentClaimRelease;
    readonly recordedAt: string;
  },
): EnrollmentClaim => endEnrollmentClaim(context, input);

export const consumeEnrollmentClaim = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly claimId: EnrollmentClaimId;
    readonly recordedAt: string;
  },
): EnrollmentClaim => endEnrollmentClaim(context, { ...input, to: 'consumed' });
