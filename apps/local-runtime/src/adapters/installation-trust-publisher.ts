import type { Stats } from 'node:fs';
import { chmod, lstat } from 'node:fs/promises';
import path from 'node:path';
import { createInstallationTrustRecordReader } from '@stendar/client-protocol/installation';
import {
  ResourceUnavailable,
  type InstallationTrustPublisherResource,
  type InstallationTrustRecord,
} from '@stendar/control/resources';
import { replaceStateFile, requireReplaced } from '@stendar/control/resources/state-file';
import { Effect } from 'effect';

const unavailable = (cause: unknown): ResourceUnavailable =>
  new ResourceUnavailable({
    resource: 'trust-record',
    cause,
  });

const requireOwnDirectory = async (directoryPath: string): Promise<Stats> => {
  const metadata = await lstat(directoryPath);
  if (
    !metadata.isDirectory() ||
    (typeof process.getuid === 'function' && metadata.uid !== process.getuid())
  ) {
    throw new Error('installation trust parent directory is not owner-protected');
  }
  return metadata;
};

const verifyProtectedParent = async (trustRecordPath: string): Promise<void> => {
  const directoryPath = path.dirname(trustRecordPath);
  await requireOwnDirectory(directoryPath);
  await chmod(directoryPath, 0o700);
  if (((await requireOwnDirectory(directoryPath)).mode & 0o777) !== 0o700) {
    throw new Error('installation trust parent directory is not owner-protected');
  }
};

export const installationTrustRecordText = (record: InstallationTrustRecord): string =>
  `${JSON.stringify(record)}\n`;

export const createFilesystemInstallationTrustPublisher = (
  trustRecordPath: string,
): InstallationTrustPublisherResource => {
  let staged: InstallationTrustRecord | undefined;
  return {
    readPublished: () =>
      Effect.catchTag(
        createInstallationTrustRecordReader(trustRecordPath).read(),
        'ResourceUnavailable',
        (failure) =>
          failure.cause instanceof Error &&
          'code' in failure.cause &&
          failure.cause.code === 'ENOENT'
            ? Effect.succeed(null)
            : Effect.fail(unavailable(failure)),
      ),
    stage: (record: InstallationTrustRecord) =>
      Effect.tryPromise({
        try: async () => {
          await verifyProtectedParent(trustRecordPath);
          staged = record;
        },
        catch: unavailable,
      }),
    publish: () =>
      Effect.tryPromise({
        try: async () => {
          const record = staged;
          if (record === undefined) throw new Error('no installation trust record is staged');
          await verifyProtectedParent(trustRecordPath);
          requireReplaced(
            await replaceStateFile({
              path: trustRecordPath,
              contents: installationTrustRecordText(record),
              mode: 0o644,
            }),
          );
          staged = undefined;
        },
        catch: unavailable,
      }),
  };
};

export const mirrorClientRecord = (input: {
  readonly text: string;
  readonly path: string;
}): Effect.Effect<void, ResourceUnavailable> =>
  Effect.tryPromise({
    try: async () => {
      const metadata = await lstat(path.dirname(input.path));
      if (
        !metadata.isDirectory() ||
        (typeof process.getuid === 'function' && metadata.uid !== process.getuid()) ||
        (metadata.mode & 0o027) !== 0
      ) {
        throw new Error('client record mirror directory is not owner-controlled');
      }
      requireReplaced(
        await replaceStateFile({ path: input.path, contents: input.text, mode: 0o644 }),
      );
    },
    catch: unavailable,
  });
