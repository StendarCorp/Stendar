import { Data, type Effect } from 'effect';
import type { HumanId } from '../identity/index.js';
import type { StorageTransactionError, TransactionContext } from '../resources/index.js';

declare const AcknowledgmentIdTypeId: unique symbol;

const maximumAcknowledgmentIdCharacters = 128;

export const ACKNOWLEDGMENT_KINDS = [
  'setup_authority_disclosure',
  'passphrase_strength_override',
  'recovery_codes_declined',
] as const;

export type AcknowledgmentKind = (typeof ACKNOWLEDGMENT_KINDS)[number];
export const ACKNOWLEDGMENT_AUDIT_EVENT_TYPE = 'governance.acknowledgment.recorded' as const;
export type PassphraseWarningKind = 'short' | 'common';

export type AcknowledgmentId = string & {
  readonly [AcknowledgmentIdTypeId]: typeof AcknowledgmentIdTypeId;
};

const isAcknowledgmentId = (value: string): value is AcknowledgmentId =>
  value.length > 0 &&
  value.length <= maximumAcknowledgmentIdCharacters &&
  !/[\u0000-\u001f\u007f]/u.test(value);

export const acknowledgmentId = (value: string): AcknowledgmentId => {
  if (!isAcknowledgmentId(value)) {
    throw new TypeError(
      'acknowledgment ID must be a nonempty printable value of at most 128 characters',
    );
  }
  return value;
};

export type AcknowledgmentSubject =
  | {
      readonly kind: 'setup_authority_disclosure';
      readonly explanationTextRevision: string;
    }
  | {
      readonly kind: 'passphrase_strength_override';
      readonly warningKinds: readonly PassphraseWarningKind[];
    }
  | {
      readonly kind: 'recovery_codes_declined';
      readonly enrollmentAttemptId: string;
    };

export interface AcknowledgmentRecord {
  readonly id: AcknowledgmentId;
  readonly humanId: HumanId;
  readonly kind: AcknowledgmentKind;
  readonly subjectDigest: string;
  readonly recordedAt: string;
  readonly auditOrdinal: number;
}

export interface RecordAcknowledgmentInput {
  readonly id: unknown;
  readonly humanId: unknown;
  readonly recordedAt: unknown;
  readonly subject: unknown;
}

export class GovernanceAcknowledgmentInputError extends Data.TaggedError(
  'GovernanceAcknowledgmentInputError',
)<{
  readonly field: 'id' | 'humanId' | 'recordedAt' | 'subject' | 'acknowledgments';
}> {}

export class GovernanceAcknowledgmentStateError extends Data.TaggedError(
  'GovernanceAcknowledgmentStateError',
)<{
  readonly id: string;
}> {}

export interface GovernanceAcknowledgmentRecords {
  readonly recordAcknowledgment: (
    context: TransactionContext,
    acknowledgment: RecordAcknowledgmentInput,
  ) => void;
  readonly readAcknowledgment: (
    id: unknown,
  ) => Effect.Effect<
    AcknowledgmentRecord | null,
    | GovernanceAcknowledgmentInputError
    | GovernanceAcknowledgmentStateError
    | StorageTransactionError
  >;
  readonly listAcknowledgments: (
    humanId: unknown,
  ) => Effect.Effect<
    readonly AcknowledgmentRecord[],
    | GovernanceAcknowledgmentInputError
    | GovernanceAcknowledgmentStateError
    | StorageTransactionError
  >;
}
