import { RefusedValueError } from '../contracts/index.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { canonicalJsonBytes } from '../contracts/canonical-json.js';
export { OS_ACCOUNT_NAME_PATTERN, OsAccountSchema, type OsAccount } from './os-account.js';
export {
  CREDENTIAL_LIST_MAXIMUM_CREDENTIAL_IDS,
  ListCredentialsInputSchema,
  ListedCredentialsOnlySchema,
  type ListCredentialsInput,
  type ListedCredentialsOnly,
} from './credential-listing.js';

export const IDENTITY_SELF_READ_OPERATION = 'identity.self.read' as const;
export const IDENTITY_PRINCIPALS_LIST_OPERATION = 'identity.principals.list' as const;
export const IDENTITY_CREDENTIALS_LIST_OPERATION = 'identity.credentials.list' as const;
export const IDENTITY_CREDENTIAL_REVOKE_OPERATION = 'identity.credential.revoke' as const;
export const IDENTITY_RECOVERY_CODES_REPLACE_OPERATION = 'identity.recovery-codes.replace' as const;
export const IDENTITY_RECOVERY_CODES_INVALIDATE_OPERATION =
  'identity.recovery-codes.invalidate' as const;
export const IDENTITY_SESSION_LIFETIME_READ_OPERATION = 'identity.session-lifetime.read' as const;
export const ENROLLMENT_BEGIN_METHOD = 'identity.enrollment.begin' as const;
export const ENROLLMENT_COMPLETE_METHOD = 'identity.enrollment.complete' as const;
export const ENROLLMENT_RECEIPT_METHOD = 'identity.enrollment.receipt' as const;
export const ENROLLMENT_CANCEL_METHOD = 'identity.enrollment.cancel' as const;
export const AUTHENTICATION_BEGIN_METHOD = 'identity.authentication.begin' as const;
export const AUTHENTICATION_COMPLETE_METHOD = 'identity.authentication.complete' as const;
export const DECISION_CHALLENGE_BEGIN_METHOD = 'authority.decision-challenge.begin' as const;
export const AUTHENTICATOR_RECOVERY_BEGIN_METHOD = 'identity.authenticator.recovery.begin' as const;
export const AUTHENTICATOR_RECOVERY_RECEIPT_METHOD =
  'identity.authenticator.recovery.receipt' as const;
export const AUTHENTICATOR_RECOVERY_OPERATION = 'identity.authenticator.recover' as const;
export const OWNER_SELECT_METHOD = 'identity.owner.select' as const;

export const OWNER_SELECTION_PROOF_FILE = 'owner-selection-proof' as const;

export type OwnerSelectionSecret =
  | { readonly kind: 'recovery-code'; readonly code: string }
  | { readonly kind: 'state-proof'; readonly proof: string };

export const ownerSelectionProofDigest = (proof: string): string =>
  createHash('sha256').update(`${OWNER_SELECTION_PROOF_FILE}\0${proof}`).digest('hex');

export const ownerSelectionPayload = (
  input: { readonly memberId: string } & (
    | { readonly recoveryCodeDigest: string }
    | { readonly stateProofDigest: string }
  ),
): Uint8Array =>
  canonicalJsonBytes({
    operation: OWNER_SELECT_METHOD,
    memberId: input.memberId,
    ...('recoveryCodeDigest' in input
      ? { recoveryCodeDigest: input.recoveryCodeDigest }
      : { stateProofDigest: input.stateProofDigest }),
  });
export const PASSPHRASE_ENCODING_VERSION = 'passphrase-encoding.v1' as const;
const maximumPassphraseBytes = 1024;
export const IDENTITY_ID_MAXIMUM_CHARACTERS = 128;
export const IDENTITY_ID_PATTERN = /^[^\u0000-\u001f\u007f]+$/u;
export const DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS = 90 * 86_400_000;

declare const HumanIdTypeId: unique symbol;
declare const WorkspaceIdTypeId: unique symbol;

export type HumanId = string & { readonly [HumanIdTypeId]: typeof HumanIdTypeId };
export type WorkspaceId = string & { readonly [WorkspaceIdTypeId]: typeof WorkspaceIdTypeId };

const isIdentityIdText = (value: string): boolean =>
  value.length <= IDENTITY_ID_MAXIMUM_CHARACTERS && IDENTITY_ID_PATTERN.test(value);

const identityId = <A extends string>(
  value: string,
  isId: (value: string) => value is A,
  name: string,
): A => {
  if (!isId(value)) {
    throw new RefusedValueError(
      `${name} must be a nonempty printable value of at most 128 characters`,
    );
  }
  return value;
};

const isHumanId = (value: string): value is HumanId => isIdentityIdText(value);
const isWorkspaceId = (value: string): value is WorkspaceId => isIdentityIdText(value);

export const humanId = (value: string): HumanId => identityId(value, isHumanId, 'human ID');
export const HumanIdSchema = z.string().refine(isHumanId);
export const workspaceId = (value: string): WorkspaceId =>
  identityId(value, isWorkspaceId, 'workspace ID');
export const DEFAULT_WORKSPACE_ID = workspaceId('default');

export type PassphraseEncodingResult =
  | { readonly kind: 'encoded'; readonly bytes: Uint8Array; readonly normalizedSecret: string }
  | {
      readonly kind: 'invalid-secret';
      readonly reason: 'invalid-type' | 'empty' | 'invalid-unicode' | 'nul' | 'too-long';
    };

export const encodePassphrase = (secret: unknown): PassphraseEncodingResult => {
  if (typeof secret !== 'string') return { kind: 'invalid-secret', reason: 'invalid-type' };
  const normalized = secret.normalize('NFKC');
  if (normalized.length === 0) return { kind: 'invalid-secret', reason: 'empty' };
  if (!normalized.isWellFormed()) return { kind: 'invalid-secret', reason: 'invalid-unicode' };
  if (normalized.includes('\u0000')) return { kind: 'invalid-secret', reason: 'nul' };
  const bytes = new TextEncoder().encode(normalized);
  if (bytes.byteLength > maximumPassphraseBytes) {
    bytes.fill(0);
    return { kind: 'invalid-secret', reason: 'too-long' };
  }
  return { kind: 'encoded', bytes, normalizedSecret: normalized };
};

export type AuthenticatorMethod =
  | { readonly method: 'passphrase'; readonly strength: 'secret-knowledge' }
  | {
      readonly method: 'native_platform';
      readonly strength: 'native-platform-evidence-unimplemented';
    }
  | { readonly method: 'fido2'; readonly strength: 'fido2-user-verification-unimplemented' }
  | { readonly method: 'paired_device'; readonly strength: 'paired-device-proof-unimplemented' };

export interface HumanIdentity {
  readonly id: HumanId;
  readonly displayName: string;
  readonly authorityState: 'active' | 'inactive';
  readonly authorityEpoch: number;
  readonly createdAt: string;
}

export interface FirstHumanIdentity extends HumanIdentity {
  readonly workspace: {
    readonly id: WorkspaceId;
    readonly state: 'open';
    readonly memberIds: readonly string[];
  };
}

export type VerificationResult =
  | { readonly kind: 'verified'; readonly humanId: string }
  | { readonly kind: 'wrong-secret' }
  | { readonly kind: 'cooldown'; readonly notBefore: number }
  | { readonly kind: 'admission-limited' }
  | {
      readonly kind: 'invalid-record';
      readonly reason: 'unknown-profile' | 'invalid-salt' | 'invalid-verifier' | 'invalid-encoding';
    }
  | { readonly kind: 'dependency-failure' }
  | { readonly kind: 'credential-stale' }
  | Extract<PassphraseEncodingResult, { readonly kind: 'invalid-secret' }>;
