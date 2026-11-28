import {
  PHONE_STOP_ID_BYTES,
  PhoneStopIdSchema,
  type PhoneStopId,
} from '@stendar/paired-phone-protocol';

export type PasskeyFailureReason = 'unsupported' | 'not-allowed' | 'not-verified';

export type PasskeyCreation =
  | {
      readonly kind: 'created';
      readonly credentialId: string;
      readonly clientDataJSON: string;
      readonly attestationObject: string;
    }
  | { readonly kind: 'failed'; readonly reason: PasskeyFailureReason };

export type PasskeyConfirmation =
  | {
      readonly kind: 'confirmed';
      readonly credentialId: string;
      readonly clientDataJSON: string;
      readonly authenticatorData: string;
      readonly signature: string;
    }
  | { readonly kind: 'failed'; readonly reason: PasskeyFailureReason };

const USER_VERIFIED_FLAG = 0x04;
const FLAGS_OFFSET = 32;

const PASSKEY_USER_ID_BYTES = 16;

const base64url = (buffer: ArrayBuffer | Uint8Array): string =>
  btoa(Array.from(new Uint8Array(buffer), (byte) => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');

const fromBase64url = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (character) =>
    character.charCodeAt(0),
  );

export const newPasskeyUserId = (): string =>
  base64url(crypto.getRandomValues(new Uint8Array(PASSKEY_USER_ID_BYTES)));

export const newPhoneStopId = (): PhoneStopId =>
  PhoneStopIdSchema.parse(base64url(crypto.getRandomValues(new Uint8Array(PHONE_STOP_ID_BYTES))));

const failed = (
  reason: PasskeyFailureReason,
): { readonly kind: 'failed'; readonly reason: PasskeyFailureReason } => ({
  kind: 'failed',
  reason,
});

const verifiedUser = (authenticatorData: ArrayBuffer): boolean =>
  ((new Uint8Array(authenticatorData)[FLAGS_OFFSET] ?? 0) & USER_VERIFIED_FLAG) !== 0;

const asked = async (
  ask: () => Promise<Credential | null>,
): Promise<
  | { readonly kind: 'answered'; readonly credential: Credential | null }
  | { readonly kind: 'failed'; readonly reason: PasskeyFailureReason }
> => {
  if (typeof PublicKeyCredential === 'undefined') return failed('unsupported');
  try {
    return { kind: 'answered', credential: await ask() };
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'NotSupportedError') {
      return failed('unsupported');
    }
    if (cause instanceof DOMException) return failed('not-allowed');
    throw cause;
  }
};

export const createPasskey = async (input: {
  readonly userId: string;
  readonly challenge: string;
  readonly relyingPartyId: string;
  readonly algorithm: number;
}): Promise<PasskeyCreation> => {
  const answer = await asked(() =>
    navigator.credentials.create({
      publicKey: {
        rp: { name: 'Stendar', id: input.relyingPartyId },
        user: {
          id: fromBase64url(input.userId),
          name: 'Stendar paired phone',
          displayName: 'Stendar paired phone',
        },
        challenge: fromBase64url(input.challenge),
        pubKeyCredParams: [{ type: 'public-key', alg: input.algorithm }],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'preferred',
          userVerification: 'required',
        },
        attestation: 'none',
        timeout: 120_000,
      },
    }),
  );
  if (answer.kind === 'failed') return answer;
  const { credential } = answer;
  if (
    !(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAttestationResponse)
  ) {
    return failed('not-allowed');
  }
  const { response } = credential;
  if (!verifiedUser(response.getAuthenticatorData())) return failed('not-verified');
  return {
    kind: 'created',
    credentialId: base64url(credential.rawId),
    clientDataJSON: base64url(response.clientDataJSON),
    attestationObject: base64url(response.attestationObject),
  };
};

export const confirmWithPasskey = async (input: {
  readonly credentialId: string;
  readonly challenge: string;
  readonly relyingPartyId: string;
}): Promise<PasskeyConfirmation> => {
  const answer = await asked(() =>
    navigator.credentials.get({
      publicKey: {
        rpId: input.relyingPartyId,
        challenge: fromBase64url(input.challenge),
        allowCredentials: [{ type: 'public-key', id: fromBase64url(input.credentialId) }],
        userVerification: 'required',
        timeout: 120_000,
      },
    }),
  );
  if (answer.kind === 'failed') return answer;
  const { credential } = answer;
  if (
    !(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAssertionResponse)
  ) {
    return failed('not-allowed');
  }
  const { response } = credential;
  if (!verifiedUser(response.authenticatorData)) return failed('not-verified');
  return {
    kind: 'confirmed',
    credentialId: base64url(credential.rawId),
    clientDataJSON: base64url(response.clientDataJSON),
    authenticatorData: base64url(response.authenticatorData),
    signature: base64url(response.signature),
  };
};
