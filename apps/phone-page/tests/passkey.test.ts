import { describe, expect, it, vi } from 'vitest';
import { confirmWithPasskey, createPasskey } from '../src/passkey.js';

const USER_VERIFIED_FLAG = 0x04;
const FLAGS_OFFSET = 32;
const AUTHENTICATOR_DATA_BYTES = 37;

const authenticatorData = (): Uint8Array => {
  const bytes = new Uint8Array(AUTHENTICATOR_DATA_BYTES);
  bytes[FLAGS_OFFSET] = USER_VERIFIED_FLAG;
  return bytes;
};

class StubAttestationResponse {
  readonly clientDataJSON = Uint8Array.of(1, 2, 3);
  readonly attestationObject = Uint8Array.of(4, 5, 6);

  getAuthenticatorData(): Uint8Array {
    return authenticatorData();
  }
}

class StubAssertionResponse {
  readonly clientDataJSON = Uint8Array.of(1, 2, 3);
  readonly authenticatorData = authenticatorData();
  readonly signature = Uint8Array.of(7, 8, 9);
}

class StubCredential {
  readonly rawId = Uint8Array.of(10, 11, 12);
  readonly response: StubAttestationResponse | StubAssertionResponse;

  constructor(response: StubAttestationResponse | StubAssertionResponse) {
    this.response = response;
  }
}

const withStubbedAuthenticator = async <A>(
  ask: (asked: () => Record<string, unknown>) => Promise<A>,
): Promise<A> => {
  let requested: Record<string, unknown> = {};
  vi.stubGlobal('PublicKeyCredential', StubCredential);
  vi.stubGlobal('AuthenticatorAttestationResponse', StubAttestationResponse);
  vi.stubGlobal('AuthenticatorAssertionResponse', StubAssertionResponse);
  vi.stubGlobal('navigator', {
    credentials: {
      create: (options: { readonly publicKey: Record<string, unknown> }) => {
        requested = options.publicKey;
        return Promise.resolve(new StubCredential(new StubAttestationResponse()));
      },
      get: (options: { readonly publicKey: Record<string, unknown> }) => {
        requested = options.publicKey;
        return Promise.resolve(new StubCredential(new StubAssertionResponse()));
      },
    },
  });
  try {
    return await ask(() => requested);
  } finally {
    vi.unstubAllGlobals();
  }
};

describe('the page asks its authenticator for the passkey the daemon described', () => {
  it('registers under the relying party and algorithm of the challenge, with no attestation', async () => {
    const result = await withStubbedAuthenticator(async (asked) => {
      const created = await createPasskey({
        userId: 'AAECAwQFBgcICQoLDA0ODw',
        challenge: 'AAEC',
        relyingPartyId: 'relay.example',
        algorithm: -7,
      });
      return { created, asked: asked() };
    });

    expect(result.created.kind).toBe('created');
    expect(result.asked).toMatchObject({
      rp: { name: 'Stendar', id: 'relay.example' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      attestation: 'none',
      authenticatorSelection: { userVerification: 'required' },
    });
  });

  it('confirms under the relying party of the challenge', async () => {
    const result = await withStubbedAuthenticator(async (asked) => {
      const confirmed = await confirmWithPasskey({
        credentialId: 'AAEC',
        challenge: 'AAEC',
        relyingPartyId: 'relay.example',
      });
      return { confirmed, asked: asked() };
    });

    expect(result.confirmed.kind).toBe('confirmed');
    expect(result.asked).toMatchObject({ rpId: 'relay.example', userVerification: 'required' });
  });
});
