import path from 'node:path';
import { ResourceUnavailable, type Secret } from '@stendar/control/resources';
import { Effect } from 'effect';
import {
  acquireEncryptedSecretFileOccupancy,
  acquireSqliteStateDirectoryOccupancy,
  encryptedFileProtectedSecretCustody,
  installationCustodyScope,
} from 'local-runtime/composition';

const custodyFileName = 'secrets.enc.json';
const occupancyBusyTimeoutMilliseconds = 1_000;

export const listVerificationCustodyHandles = (input: {
  readonly stateDirectory: string;
  readonly passphrase: Secret;
}): Effect.Effect<ReadonlyArray<string>, ResourceUnavailable> =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* acquireSqliteStateDirectoryOccupancy({
        stateDirectory: input.stateDirectory,
        busyTimeoutMs: occupancyBusyTimeoutMilliseconds,
      }).pipe(
        Effect.mapError(
          (cause) => new ResourceUnavailable({ resource: 'protected-secret-custody', cause }),
        ),
      );
      const secretFilePath = path.join(input.stateDirectory, custodyFileName);
      const installationScope = yield* Effect.try({
        try: () => installationCustodyScope(input.stateDirectory),
        catch: (cause) => new ResourceUnavailable({ resource: 'protected-secret-custody', cause }),
      });
      const configured = encryptedFileProtectedSecretCustody({
        filePath: secretFilePath,
        passphrase: input.passphrase,
        installationScope,
      });
      yield* acquireEncryptedSecretFileOccupancy({
        secretFilePath,
        busyTimeoutMs: occupancyBusyTimeoutMilliseconds,
      });
      return yield* configured.custody.listHandles({ purpose: 'provider-credential' });
    }),
  );
