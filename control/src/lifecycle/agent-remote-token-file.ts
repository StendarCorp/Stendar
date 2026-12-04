import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { STENDAR_SECRET_PREFIXES } from '@stendar/core/secret-forms';
import { z } from 'zod';
import { parseJsonAnySpelling } from '../contracts/index.js';
import {
  agentCredentialDirectory,
  parseAgentCredentialName,
  type AgentCredentialName,
} from './agent-credential-file.js';

export const AGENT_REMOTE_TOKEN_PREFIX = STENDAR_SECRET_PREFIXES.mcp;

export const AGENT_REMOTE_TOKEN_FILE_MAXIMUM_BYTES = 1024;

export const AGENT_REMOTE_DEFAULT_HOST = '127.0.0.1';

export const AGENT_REMOTE_DEFAULT_PORT = 7341;

export const AGENT_REMOTE_MCP_PATH = '/mcp';

export const AGENT_REMOTE_TOKEN_PATTERN = new RegExp(
  `^${AGENT_REMOTE_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`,
  'u',
);

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u);

const AgentRemoteTokenRecordSchema = z
  .object({
    version: z.literal(1),
    sha256: Sha256HexSchema,
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })
  .strict();

export type AgentRemoteTokenRecord = z.infer<typeof AgentRemoteTokenRecordSchema>;

const remoteTokenSuffix = '.remote-token';

export interface AgentRemoteTokenFile {
  readonly directory: string;
  readonly path: string;
}

export const agentRemoteTokenFile = (input: {
  readonly configDirectory: string;
  readonly name: AgentCredentialName;
}): AgentRemoteTokenFile => {
  const directory = agentCredentialDirectory(input.configDirectory);
  return { directory, path: path.join(directory, `${input.name}${remoteTokenSuffix}`) };
};

export const agentRemoteTokenName = (fileName: string): AgentCredentialName | undefined =>
  fileName.endsWith(remoteTokenSuffix)
    ? parseAgentCredentialName(fileName.slice(0, -remoteTokenSuffix.length))
    : undefined;

export const newAgentRemoteToken = (): string =>
  `${AGENT_REMOTE_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;

export const agentRemoteTokenDigest = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

export const formatAgentRemoteTokenRecord = (record: AgentRemoteTokenRecord): string =>
  `${JSON.stringify(AgentRemoteTokenRecordSchema.parse(record))}\n`;

export type ParsedAgentRemoteTokenRecord =
  | { readonly kind: 'record'; readonly record: AgentRemoteTokenRecord }
  | { readonly kind: 'malformed' };

const malformedRecord: ParsedAgentRemoteTokenRecord = { kind: 'malformed' };

export const parseAgentRemoteTokenRecord = (contents: string): ParsedAgentRemoteTokenRecord => {
  let parsed: unknown;
  try {
    parsed = parseJsonAnySpelling(contents);
  } catch {
    return malformedRecord;
  }
  const result = AgentRemoteTokenRecordSchema.safeParse(parsed);
  if (!result.success) return malformedRecord;
  return Date.parse(result.data.expiresAt) > Date.parse(result.data.createdAt)
    ? { kind: 'record', record: result.data }
    : malformedRecord;
};

export type AgentRemoteTokenCheck = 'accepted' | 'mismatch' | 'expired';

export const checkAgentRemoteToken = (input: {
  readonly record: AgentRemoteTokenRecord;
  readonly presented: string;
  readonly now: Date;
}): AgentRemoteTokenCheck => {
  const expected = Buffer.from(input.record.sha256, 'hex');
  const actual = Buffer.from(agentRemoteTokenDigest(input.presented), 'hex');
  const matches =
    AGENT_REMOTE_TOKEN_PATTERN.test(input.presented) && timingSafeEqual(expected, actual);
  if (!matches) return 'mismatch';
  return input.now.getTime() < Date.parse(input.record.expiresAt) ? 'accepted' : 'expired';
};
