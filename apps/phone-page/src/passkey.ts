export type PasskeyCreation =
  | {
      readonly kind: 'created';
      readonly credentialId: string;
      readonly publicKey: string;
      readonly algorithm: number;
    }
  | { readonly kind: 'failed'; readonly reason: 'unsupported' | 'not-allowed' | 'not-verified' };

const USER_VERIFIED_FLAG = 0x04;
const FLAGS_OFFSET = 32;
const ES256 = -7;
const RS256 = -257;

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

const failed = (
  reason: Extract<PasskeyCreation, { kind: 'failed' }>['reason'],
): PasskeyCreation => ({
  kind: 'failed',
  reason,
});

export const createPasskey = async (userId: string): Promise<PasskeyCreation> => {
  if (typeof PublicKeyCredential === 'undefined') return failed('unsupported');
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({
      publicKey: {
        rp: { name: 'Stendar' },
        user: {
          id: fromBase64url(userId),
          name: 'Stendar paired phone',
          displayName: 'Stendar paired phone',
        },
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        pubKeyCredParams: [
          { type: 'public-key', alg: ES256 },
          { type: 'public-key', alg: RS256 },
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'preferred',
          userVerification: 'required',
        },
        attestation: 'none',
        timeout: 120_000,
      },
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'NotSupportedError') {
      return failed('unsupported');
    }
    if (cause instanceof DOMException) return failed('not-allowed');
    throw cause;
  }
  if (
    !(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAttestationResponse)
  ) {
    return failed('not-allowed');
  }
  const { response } = credential;
  const flags = new Uint8Array(response.getAuthenticatorData())[FLAGS_OFFSET] ?? 0;
  if ((flags & USER_VERIFIED_FLAG) === 0) return failed('not-verified');
  const publicKey = response.getPublicKey();
  if (publicKey === null) return failed('unsupported');
  return {
    kind: 'created',
    credentialId: base64url(credential.rawId),
    publicKey: base64url(publicKey),
    algorithm: response.getPublicKeyAlgorithm(),
  };
};
