import path from 'node:path';
import {
  agentCredentialFile,
  agentRemoteTokenFile,
  parseAgentCredentialName,
  parseAgentRemoteTokenRecord,
  systemAgentConfigDirectory,
  type AgentCredentialFile,
  type AgentRemoteTokenFile,
} from '@stendar/control/lifecycle';
import { nodeStateFileSystem } from '@stendar/control/resources/state-file';
import { record } from './curated-support.js';
import type { NotPromise } from './execute.js';
import {
  localCredentialStore,
  localRemoteStore,
  remoteFiles,
  type CredentialStore,
  type RemoteCredentialStore,
} from './credential-store.js';
import {
  claimCallerDescriptors,
  type ReadFileDescriptor,
} from '@stendar/control/resources/caller-descriptors';
import { answerCallerRequestLines, stripOneNewline } from './secret-input.js';

const secretDescriptor = 3;
const secretLimit = 1024;

const send = <T>(message: NotPromise<T>): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

type RequestedSecret =
  | { readonly kind: 'read'; readonly secret: string }
  | { readonly kind: 'unreadable'; readonly message: string };

const requestedSecret = (readSecretDescriptor: ReadFileDescriptor): RequestedSecret => {
  let bytes: Buffer;
  try {
    bytes = readSecretDescriptor({ fd: secretDescriptor, limit: secretLimit + 1 });
  } catch (cause) {
    return {
      kind: 'unreadable',
      message: `the credential secret could not be read (${cause instanceof Error ? cause.name : 'unknown'})`,
    };
  }
  try {
    const value = stripOneNewline(bytes);
    return value.byteLength === 0 || value.byteLength > secretLimit
      ? { kind: 'unreadable', message: 'the credential secret is empty or too long' }
      : { kind: 'read', secret: value.toString('utf8') };
  } finally {
    bytes.fill(0);
  }
};

export const remoteTokenArgument = '--remote-token';

const remoteRequestLimit = 4096;

type RemoteRequest =
  | { readonly kind: 'request'; readonly request: unknown }
  | { readonly kind: 'malformed' };

const malformedRequest: RemoteRequest = { kind: 'malformed' };

const unanswered = {
  kind: 'refused',
  message: 'the request is not one the credential writer answers',
} as const;

const parsedRequest = (line: string): RemoteRequest => {
  if (line.length > remoteRequestLimit) return malformedRequest;
  try {
    return { kind: 'request', request: JSON.parse(line) };
  } catch {
    return malformedRequest;
  }
};

const answerRemote = async (
  store: RemoteCredentialStore,
  request: unknown,
  readSecretDescriptor: ReadFileDescriptor,
): Promise<unknown> => {
  const op = record(request)?.op;
  if (op === 'write') {
    const requested = requestedSecret(readSecretDescriptor);
    return requested.kind === 'read'
      ? store.write(requested.secret)
      : { kind: 'unwritable', message: requested.message };
  }
  if (op === 'current') return store.currentCredential();
  if (op === 'replace-token') {
    const contents = record(request)?.contents;
    return typeof contents === 'string' && parseAgentRemoteTokenRecord(contents).kind === 'record'
      ? store.replaceToken(contents)
      : { kind: 'unwritable', message: 'the remote token record is malformed' };
  }
  const file = remoteFiles.find((known) => known === record(request)?.file);
  return op === 'remove' && file !== undefined ? store.removeFile(file) : unanswered;
};

const serveRemote = async (
  store: RemoteCredentialStore,
  readSecretDescriptor: ReadFileDescriptor,
): Promise<void> => {
  await answerCallerRequestLines(remoteRequestLimit, async (line) => {
    const parsed = parsedRequest(line);
    send(
      parsed.kind === 'request'
        ? await answerRemote(store, parsed.request, readSecretDescriptor)
        : unanswered,
    );
  });
};

type WriterFiles =
  | { readonly kind: 'credential'; readonly file: AgentCredentialFile }
  | {
      readonly kind: 'remote';
      readonly file: AgentCredentialFile;
      readonly tokenFile: AgentRemoteTokenFile;
    };

const writerFiles = (
  argv: readonly string[],
  home: string | undefined,
): WriterFiles | undefined => {
  const name = parseAgentCredentialName(argv[0] ?? '');
  if (name === undefined || home === undefined || !path.posix.isAbsolute(home)) return undefined;
  const configDirectory = systemAgentConfigDirectory(home);
  const file = agentCredentialFile({ configDirectory, name });
  if (file.path !== argv[1]) return undefined;
  if (argv.length === 2) return { kind: 'credential', file };
  const tokenFile = agentRemoteTokenFile({ configDirectory, name });
  return argv.length === 4 && argv[2] === remoteTokenArgument && argv[3] === tokenFile.path
    ? { kind: 'remote', file, tokenFile }
    : undefined;
};

export async function runCredentialWriter(): Promise<void> {
  const readSecretDescriptor = claimCallerDescriptors();
  const files = writerFiles(process.argv.slice(2), process.env.HOME);
  if (files === undefined) {
    send({ kind: 'unsafe', message: 'the credential path does not belong to this account' });
    return;
  }
  const remote =
    files.kind === 'remote'
      ? localRemoteStore(files.file, files.tokenFile, nodeStateFileSystem)
      : undefined;
  const store: CredentialStore = remote ?? localCredentialStore(files.file, nodeStateFileSystem);
  try {
    const opened = await store.open();
    send(opened);
    if (opened.kind !== 'ready') return;
    if (remote !== undefined) {
      await serveRemote(remote, readSecretDescriptor);
      return;
    }
    const requested = requestedSecret(readSecretDescriptor);
    send(
      requested.kind === 'read'
        ? await store.write(requested.secret)
        : { kind: 'unwritable', message: requested.message },
    );
  } finally {
    send({ lockRelease: await store.close() });
  }
}
