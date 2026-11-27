import { randomBytes } from 'node:crypto';
import {
  CONNECTIONS_ID_PREFIXES,
  ConnectionIdSchema,
  CredentialHandleSchema,
  EnrollmentClaimIdSchema,
  EnrollmentRequestIdSchema,
  SecretEffectIdSchema,
  type ConnectionId,
  type CredentialHandle,
  type EnrollmentClaimId,
  type EnrollmentRequestId,
  type SecretEffectId,
} from './index.js';

export const randomHex = (): string => randomBytes(16).toString('hex');

export const generateEnrollmentRequestId = (): EnrollmentRequestId =>
  EnrollmentRequestIdSchema.parse(`${CONNECTIONS_ID_PREFIXES.enrollmentRequest}_${randomHex()}`);
export const generateEnrollmentClaimId = (): EnrollmentClaimId =>
  EnrollmentClaimIdSchema.parse(`${CONNECTIONS_ID_PREFIXES.enrollmentClaim}_${randomHex()}`);
export const generateConnectionId = (): ConnectionId =>
  ConnectionIdSchema.parse(`${CONNECTIONS_ID_PREFIXES.connection}_${randomHex()}`);
export const generateCredentialHandle = (): CredentialHandle =>
  CredentialHandleSchema.parse(`${CONNECTIONS_ID_PREFIXES.credentialHandle}_${randomHex()}`);
export const generateSecretEffectId = (): SecretEffectId =>
  SecretEffectIdSchema.parse(`${CONNECTIONS_ID_PREFIXES.secretEffect}_${randomHex()}`);
