import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { z } from 'zod';
import {
  AGENT_CREDENTIAL_FILE_MAXIMUM_BYTES,
  AGENT_REMOTE_TOKEN_FILE_MAXIMUM_BYTES,
  agentCredentialFile,
  agentCredentialFileSecret,
  agentRemoteTokenFile,
  parseAgentRemoteTokenRecord,
  type AgentCredentialName,
  type AgentRemoteTokenRecord,
} from '@stendar/control/lifecycle';

export const CredentialFileReasonSchema = z.enum(['missing', 'not_owner_only', 'malformed']);

export type CredentialFileReason = z.infer<typeof CredentialFileReasonSchema>;

export type CredentialRead =
  | { readonly kind: 'read'; readonly secret: string }
  | { readonly kind: 'invalid'; readonly reason: CredentialFileReason };

const GROUP_AND_OTHER_PERMISSION_BITS = 0o077;
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const NOT_OWNER_ONLY_OPEN_CODES: readonly unknown[] = ['ELOOP', 'EACCES', 'ENXIO', 'EOPNOTSUPP'];

const invalid = (
  reason: CredentialFileReason,
): { readonly kind: 'invalid'; readonly reason: CredentialFileReason } => ({
  kind: 'invalid',
  reason,
});

const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

const unreadable = (cause: unknown): Error =>
  new Error('agent credential file could not be read', { cause });

const isOwnerOnly = (
  stats: { readonly uid: number; readonly mode: number },
  ownerUid: number | undefined,
): boolean => stats.uid === ownerUid && (stats.mode & GROUP_AND_OTHER_PERMISSION_BITS) === 0;

const parseSecret = (contents: string): CredentialRead => {
  const secret = agentCredentialFileSecret(contents);
  return secret === undefined ? invalid('malformed') : { kind: 'read', secret };
};

type OwnerOnlyRead =
  | { readonly kind: 'read'; readonly contents: string }
  | { readonly kind: 'invalid'; readonly reason: CredentialFileReason };

const readOwnerOnlyFile = async ({
  directory,
  path,
  maximumBytes,
  ownerUid,
}: {
  readonly directory: string;
  readonly path: string;
  readonly maximumBytes: number;
  readonly ownerUid: number | undefined;
}): Promise<OwnerOnlyRead> => {
  let directoryStats;
  try {
    directoryStats = await lstat(directory);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return invalid('missing');
    throw unreadable(error);
  }
  if (!directoryStats.isDirectory() || !isOwnerOnly(directoryStats, ownerUid)) {
    return invalid('not_owner_only');
  }
  let handle;
  try {
    handle = await open(path, OPEN_FLAGS);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT') return invalid('missing');
    if (NOT_OWNER_ONLY_OPEN_CODES.includes(code)) return invalid('not_owner_only');
    throw unreadable(error);
  }
  const buffer = Buffer.alloc(maximumBytes + 1);
  try {
    const fileStats = await handle.stat();
    if (!fileStats.isFile() || !isOwnerOnly(fileStats, ownerUid)) return invalid('not_owner_only');
    const { bytesRead } = await handle.read({ buffer, position: 0 });
    if (bytesRead > maximumBytes) return invalid('malformed');
    return { kind: 'read', contents: buffer.subarray(0, bytesRead).toString('utf8') };
  } catch (error) {
    throw unreadable(error);
  } finally {
    buffer.fill(0);
    await handle.close();
  }
};

export const readAgentCredential = async ({
  configDirectory,
  name,
}: {
  readonly configDirectory: string;
  readonly name: AgentCredentialName;
}): Promise<CredentialRead> => {
  const read = await readOwnerOnlyFile({
    ...agentCredentialFile({ configDirectory, name }),
    maximumBytes: AGENT_CREDENTIAL_FILE_MAXIMUM_BYTES,
    ownerUid: process.getuid?.(),
  });
  return read.kind === 'read' ? parseSecret(read.contents) : read;
};

export type RemoteTokenRead =
  | { readonly kind: 'read'; readonly record: AgentRemoteTokenRecord }
  | { readonly kind: 'invalid'; readonly reason: CredentialFileReason };

export const readAgentRemoteToken = async ({
  configDirectory,
  name,
  ownerUid = process.getuid?.(),
}: {
  readonly configDirectory: string;
  readonly name: AgentCredentialName;
  readonly ownerUid?: number | undefined;
}): Promise<RemoteTokenRead> => {
  const read = await readOwnerOnlyFile({
    ...agentRemoteTokenFile({ configDirectory, name }),
    maximumBytes: AGENT_REMOTE_TOKEN_FILE_MAXIMUM_BYTES,
    ownerUid,
  });
  if (read.kind === 'invalid') return read;
  const parsed = parseAgentRemoteTokenRecord(read.contents);
  return parsed.kind === 'malformed'
    ? invalid('malformed')
    : { kind: 'read', record: parsed.record };
};
