import { scrypt } from 'node:crypto';
import {
  passphraseDerivationProfiles,
  ResourceUnavailable,
  type PassphraseDerivationProfile,
  type PassphraseProfileId,
  type PassphraseDerivationResource,
  type PassphraseDerivationResult,
} from '@stendar/control/resources';
import { Effect } from 'effect';

type NativeScrypt = (
  password: NodeJS.ArrayBufferView,
  salt: NodeJS.ArrayBufferView,
  keyLength: number,
  options: {
    readonly N: number;
    readonly r: number;
    readonly p: number;
    readonly maxmem: number;
  },
  callback: (error: Error | null, derivedKey: Buffer) => void,
) => void;

const resourceUnavailable = (cause: unknown): PassphraseDerivationResult => ({
  kind: 'resource-unavailable',
  resource: 'passphrase-derivation',
  cause: new ResourceUnavailable({
    resource: 'passphrase-derivation',
    cause,
  }),
});

const deriveWithScrypt = (
  nativeScrypt: NativeScrypt,
  profile: PassphraseDerivationProfile,
  normalizedSecret: Uint8Array,
  salt: Uint8Array,
): Effect.Effect<PassphraseDerivationResult> =>
  Effect.promise(
    () =>
      new Promise<PassphraseDerivationResult>((resolve) => {
        try {
          nativeScrypt(
            normalizedSecret,
            salt,
            profile.verifierBytes,
            {
              N: profile.cost,
              r: profile.blockSize,
              p: profile.parallelization,
              maxmem: profile.maximumMemoryBytes,
            },
            (error, derivedKey) => {
              resolve(
                error === null
                  ? {
                      kind: 'derived',
                      verifier: new Uint8Array(derivedKey),
                    }
                  : resourceUnavailable(error),
              );
            },
          );
        } catch (cause) {
          resolve(resourceUnavailable(cause));
        }
      }),
  );

export const createNodePassphraseDerivationResource = (options?: {
  readonly profiles?: ReadonlyMap<PassphraseProfileId, PassphraseDerivationProfile>;
  readonly nativeScrypt?: NativeScrypt;
}): PassphraseDerivationResource => ({
  derive: ({ normalizedSecret, salt, profileId }) => {
    const profile = (options?.profiles ?? passphraseDerivationProfiles).get(profileId);
    if (profile === undefined) {
      return Effect.succeed({
        kind: 'invalid-input',
        reason: 'unknown-profile',
      });
    }
    if (salt.byteLength !== profile.saltBytes) {
      return Effect.succeed({
        kind: 'invalid-input',
        reason: 'invalid-salt-length',
      });
    }
    return deriveWithScrypt(options?.nativeScrypt ?? scrypt, profile, normalizedSecret, salt);
  },
});
