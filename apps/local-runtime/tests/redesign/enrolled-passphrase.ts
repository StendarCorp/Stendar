import { randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import { encodePassphrase, type HumanId } from '@stendar/control/identity';
import {
  commitEnrollmentAuthenticator,
  type IdentityPersistenceAccess,
} from '@stendar/control/identity/assembly';
import {
  PASSPHRASE_SCRYPT_PROFILE_ID,
  passphraseDerivationProfiles,
  type PassphraseDerivationResource,
  type ProductDatabaseResource,
} from '@stendar/control/resources';

export const commitEnrolledPassphrase = (input: {
  readonly resource: Pick<ProductDatabaseResource, 'write'>;
  readonly access: IdentityPersistenceAccess;
  readonly derivation: PassphraseDerivationResource;
  readonly humanId: HumanId;
  readonly secret: string;
}) =>
  Effect.gen(function* () {
    const encoding = encodePassphrase(input.secret);
    if (encoding.kind !== 'encoded') throw new Error('test passphrase did not encode');
    const profile = passphraseDerivationProfiles.get(PASSPHRASE_SCRYPT_PROFILE_ID);
    if (profile === undefined) throw new Error('scrypt derivation profile is missing');
    const salt = new Uint8Array(randomBytes(profile.saltBytes));
    const derived = yield* input.derivation.derive({
      normalizedSecret: encoding.bytes,
      salt,
      profileId: PASSPHRASE_SCRYPT_PROFILE_ID,
    });
    if (derived.kind !== 'derived') throw new Error('test passphrase derivation failed');
    yield* input.resource.write((context) =>
      Effect.sync(() => {
        commitEnrollmentAuthenticator(context, {
          access: input.access,
          humanId: input.humanId,
          salt,
          verifier: derived.verifier,
        });
      }),
    );
  });
