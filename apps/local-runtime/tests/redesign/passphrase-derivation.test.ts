import { describe, expect, it } from 'vitest';
import {
  PASSPHRASE_SCRYPT_PROFILE_ID,
  type PassphraseDerivationProfile,
  type PassphraseProfileId,
} from '@stendar/control/resources';
import { Effect } from 'effect';
import { createNodePassphraseDerivationResource } from '../../src/adapters/passphrase-derivation.js';

const derive = async (input: {
  readonly secret: Uint8Array;
  readonly salt: Uint8Array;
  readonly profileId?: typeof PASSPHRASE_SCRYPT_PROFILE_ID;
}) =>
  Effect.runPromise(
    createNodePassphraseDerivationResource().derive({
      normalizedSecret: input.secret,
      salt: input.salt,
      profileId: input.profileId ?? PASSPHRASE_SCRYPT_PROFILE_ID,
    }),
  );

describe('Node passphrase derivation resource', () => {
  it('reproduces the RFC 7914 scrypt vector through the port', async () => {
    const profileId = 'rfc-7914-vector-2' as PassphraseProfileId;
    const profile: PassphraseDerivationProfile = {
      id: profileId,
      algorithm: 'scrypt',
      cost: 1024,
      blockSize: 8,
      parallelization: 16,
      saltBytes: 4,
      verifierBytes: 64,
      maximumMemoryBytes: 64 * 1024 * 1024,
    };
    const resource = createNodePassphraseDerivationResource({
      profiles: new Map([[profileId, profile]]),
    });
    const result = await Effect.runPromise(
      resource.derive({
        normalizedSecret: new TextEncoder().encode('password'),
        salt: new TextEncoder().encode('NaCl'),
        profileId,
      }),
    );

    expect(result).toEqual({
      kind: 'derived',
      verifier: Uint8Array.from(
        Buffer.from(
          'fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640',
          'hex',
        ),
      ),
    });
  });

  it('derives a 32-byte verifier at the approved profile and records elapsed time', async () => {
    const startedAt = performance.now();
    const result = await derive({
      secret: new TextEncoder().encode('correct horse battery staple'),
      salt: new Uint8Array(16),
    });
    const elapsedMilliseconds = performance.now() - startedAt;
    process.stdout.write(
      `approved passphrase derivation elapsedMilliseconds=${elapsedMilliseconds.toFixed(2)}\n`,
    );

    expect(result.kind).toBe('derived');
    if (result.kind === 'derived') {
      expect(result.verifier).toHaveLength(32);
    }
  });

  it('returns resource unavailability when native scrypt fails', async () => {
    const resource = createNodePassphraseDerivationResource({
      nativeScrypt: (_password, _salt, _length, _options, callback) => {
        callback(new Error('worker unavailable'), Buffer.alloc(0));
      },
    });

    await expect(
      Effect.runPromise(
        resource.derive({
          normalizedSecret: new Uint8Array([1]),
          salt: new Uint8Array(16),
          profileId: PASSPHRASE_SCRYPT_PROFILE_ID,
        }),
      ),
    ).resolves.toMatchObject({
      kind: 'resource-unavailable',
      resource: 'passphrase-derivation',
    });
  });

  it('rejects an unknown profile before native scrypt is called', async () => {
    let invoked = false;
    const resource = createNodePassphraseDerivationResource({
      nativeScrypt: (_password, _salt, _length, _options, callback) => {
        invoked = true;
        callback(null, Buffer.alloc(32));
      },
    });

    await expect(
      Effect.runPromise(
        resource.derive({
          normalizedSecret: new Uint8Array([1]),
          salt: new Uint8Array(16),
          profileId: 'unknown-profile' as PassphraseProfileId,
        }),
      ),
    ).resolves.toEqual({
      kind: 'invalid-input',
      reason: 'unknown-profile',
    });
    expect(invoked).toBe(false);
  });

  it('rejects an invalid production salt length before native scrypt is called', async () => {
    let invoked = false;
    const resource = createNodePassphraseDerivationResource({
      nativeScrypt: (_password, _salt, _length, _options, callback) => {
        invoked = true;
        callback(null, Buffer.alloc(32));
      },
    });

    await expect(
      Effect.runPromise(
        resource.derive({
          normalizedSecret: new Uint8Array([1]),
          salt: new Uint8Array(15),
          profileId: PASSPHRASE_SCRYPT_PROFILE_ID,
        }),
      ),
    ).resolves.toEqual({
      kind: 'invalid-input',
      reason: 'invalid-salt-length',
    });
    expect(invoked).toBe(false);
  });
});
