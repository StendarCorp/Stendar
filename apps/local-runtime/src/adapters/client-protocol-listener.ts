import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { chmod, lstat, mkdir, rm } from 'node:fs/promises';
import {
  connect as connectNet,
  createServer as createNetServer,
  Socket,
  type Server as NetServer,
} from 'node:net';
import { dirname } from 'node:path';
import type { Duplex } from 'node:stream';
import { connect as connectTls, type SecureContext } from 'node:tls';
import { Data } from 'effect';
import {
  CapabilitiesSchema,
  CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL,
  CeremonyRequestSchema,
  CeremonyResultSchema,
  DescribeResultSchema,
  InvocationRequestSchema,
  InvocationResultSchema,
  LivenessSchema,
  ProtocolErrorSchema,
  QueryRequestSchema,
  RecoveryRequestSchema,
  RecoveryResultSchema,
  WaitRequestSchema,
  WaitResultSchema,
  parseClientProtocolAuthorizationHeader,
  type CeremonyRequest,
  type CeremonyResult,
  type ClientProtocolCredential,
  type Capabilities,
  type InvocationRequest,
  type InvocationResult,
  type QueryRequest,
  type QueryResult,
  type RecoveryRequest,
  type RecoveryResult,
  type WaitRequest,
  type WaitResult,
} from '@stendar/client-protocol';
import {
  InvocationRejectedSchema,
  OperationIdSchema,
  type Blocker,
  type OperationReference,
  type TraceCorrelation,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import type {
  InvocationOutcome,
  ListenerInvocationRejectionCode,
} from '@stendar/control/contracts';
import {
  AUTHENTICATION_BEGIN_METHOD,
  AUTHENTICATION_COMPLETE_METHOD,
  AUTHENTICATOR_RECOVERY_BEGIN_METHOD,
  AUTHENTICATOR_RECOVERY_OPERATION,
  AUTHENTICATOR_RECOVERY_RECEIPT_METHOD,
  ENROLLMENT_BEGIN_METHOD,
  ENROLLMENT_CANCEL_METHOD,
  ENROLLMENT_COMPLETE_METHOD,
  ENROLLMENT_RECEIPT_METHOD,
} from '@stendar/control/identity';
import {
  peerAccounts,
  type PeerAccount,
  type PeerAccounts,
  type PeerUidReader,
} from './peer-uid.js';

type Facility = Capabilities['facilities'][number];

interface VisibleOperationDescription {
  readonly contract: OperationReference;
  readonly artifact: unknown;
  readonly availability?: 'available' | 'limited' | 'unavailable';
  readonly restoringUnit?: string | null;
  readonly blocker?: Blocker | null;
}

interface ScopedOperationListing {
  readonly operationId: string;
  readonly availability: 'available' | 'limited' | 'unavailable';
  readonly restoringUnit: string | null;
  readonly blocker: Blocker | null;
}

type InvocationExecutionShape = 'immediate' | 'durable' | 'contract-mismatch' | 'unresolved';

const CALL_ANSWERS = [
  'ok',
  'accepted',
  'described',
  'changed',
  'wait-ended',
  'recovered',
  'record-unknown',
] as const;

type CallAnswer = (typeof CALL_ANSWERS)[number];

const callOutcomeWords: ReadonlySet<string> = new Set([...CALL_ANSWERS, 'client-closed', 'failed']);

export type CallOutcome =
  | { readonly kind: 'answered'; readonly answer: CallAnswer }
  | { readonly kind: 'refused'; readonly code: string }
  | { readonly kind: 'client-closed' }
  | { readonly kind: 'failed' };

type CallSubject =
  | {
      readonly facility: 'describe' | 'invoke' | 'query' | 'recover';
      readonly operation: string | null;
    }
  | {
      readonly facility: 'wait';
      readonly record: { readonly recordType: string; readonly recordId: string } | null;
    };

type ClientReceivedError = 'MALFORMED_RESPONSE' | 'REQUEST_TIMEOUT';

export type ListenerCall = CallSubject & {
  readonly principal: {
    readonly kind:
      | 'human'
      | Extract<
          VerifiedPrincipalContext,
          { readonly kind: 'non-human-credential' }
        >['principalKind'];
    readonly id: string;
  };
  readonly outcome: CallOutcome;
  readonly durationMs: number;
  readonly requestId: string | null;
  readonly traceId: string | null;
  readonly clientReceived: ClientReceivedError | null;
};

export interface ClientProtocolListenerOptions {
  readonly authenticate: (
    credential: ClientProtocolCredential,
    request: ClientProtocolAuthenticationRequest,
  ) => VerifiedPrincipalContext | undefined | Promise<VerifiedPrincipalContext | undefined>;
  readonly protocolMajor: number;
  readonly catalogRevision: string;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly maximumWaitMs: number;
  readonly facilities: readonly Facility[];
  readonly operations?: (principal: VerifiedPrincipalContext) => readonly ScopedOperationListing[];
  readonly describe: (
    operationId: string,
    principal: VerifiedPrincipalContext,
  ) => VisibleOperationDescription | undefined;
  readonly invocationExecutionShape: (
    operation: OperationReference,
    principal: VerifiedPrincipalContext,
  ) => InvocationExecutionShape | undefined;
  readonly invocationOutcome: (operationId: string, output: unknown) => InvocationOutcome;
  readonly invoke: (
    request: InvocationRequest,
    principal: VerifiedPrincipalContext,
  ) => Promise<InvocationResult>;
  readonly query: (
    request: QueryRequest,
    principal: VerifiedPrincipalContext,
  ) => Promise<QueryResult>;
  readonly recover: (
    request: RecoveryRequest,
    principal: VerifiedPrincipalContext,
  ) => Promise<RecoveryResult>;
  readonly wait: (
    request: WaitRequest,
    principal: VerifiedPrincipalContext,
    signal: AbortSignal,
  ) => Promise<WaitResult>;
  readonly ceremonyMethods: readonly Capabilities['ceremonyMethods'][number][];
  readonly ceremony: (
    request: CeremonyRequest,
    principal: VerifiedPrincipalContext | undefined,
  ) => Promise<CeremonyResult>;
  readonly requestTimeoutMs: number;
  readonly handlerDeadlineMs: number;
  readonly maximumRequestsPerWindow: number;
  readonly rateLimitWindowMs: number;
  readonly shutdownBoundMs?: number;
  readonly startupNonce?: string;
  readonly peerAccount?: (socket: Socket) => PeerAccount;
  readonly recordCall?: (call: ListenerCall) => void;
}

export interface ClientProtocolAuthenticationRequest {
  readonly method: string;
  readonly payloadDigest: string;
  readonly payload: Uint8Array;
  readonly requestId: string | undefined;
  readonly peer?: PeerAccount;
}

export type LocalIpcSocketAccess = 'owner' | 'owner-and-group';

export interface TlsLocalIpcClientProtocolListenerOptions extends Omit<
  ClientProtocolListenerOptions,
  'peerAccount'
> {
  readonly socketPath: string;
  readonly socketAccess?: LocalIpcSocketAccess;
  readonly secureContext: SecureContext;
  readonly peerUidReader?: PeerUidReader;
}

export type LocalIpcEndpoint =
  | { readonly kind: 'unix-domain-socket'; readonly path: string }
  | { readonly kind: 'windows-named-pipe'; readonly path: string };

export interface TlsLocalIpcClientProtocolListener {
  readonly socketPath: string;
  readonly close: () => Promise<void>;
}

export class InsecureLocalIpcDirectory extends Data.TaggedError('InsecureLocalIpcDirectory')<{
  readonly path: string;
  readonly mode: string;
}> {}

export class InsecureLocalIpcSocket extends Data.TaggedError('InsecureLocalIpcSocket')<{
  readonly path: string;
  readonly mode: string;
}> {}

export class PeerAccountSelfTestFailed extends Data.TaggedError('PeerAccountSelfTestFailed')<{
  readonly reason: string;
  readonly cause?: Error;
}> {}

export class LocalIpcSocketOccupied extends Data.TaggedError('LocalIpcSocketOccupied')<{
  readonly path: string;
}> {}

export class LocalIpcStartupOccupied extends Data.TaggedError('LocalIpcStartupOccupied')<{
  readonly path: string;
}> {}

const responseLimitError = {
  kind: 'protocol-error',
  code: 'MALFORMED_RESPONSE',
  message: 'protocol response exceeds the negotiated limit',
} as const;
const minimumResponseBytes = Buffer.byteLength(JSON.stringify(responseLimitError));

type SentAnswer = 'body' | 'response-limit-error' | 'already-ended';

const sendJson = (
  response: ServerResponse,
  status: number,
  body: unknown,
  responseBytes: number,
): SentAnswer => {
  if (response.writableEnded) return 'already-ended';
  const bytes = Buffer.from(JSON.stringify(body));
  if (bytes.byteLength > responseBytes) {
    const errorBytes = Buffer.from(JSON.stringify(responseLimitError));
    response.writeHead(500, {
      'content-type': 'application/json',
      'content-length': errorBytes.byteLength,
    });
    response.end(errorBytes);
    return 'response-limit-error';
  }
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': bytes.byteLength,
  });
  response.end(bytes);
  return 'body';
};

const protocolError = (
  response: ServerResponse,
  status: number,
  code:
    | 'AUTHENTICATION_REQUIRED'
    | 'AUTHENTICATION_REJECTED'
    | 'MALFORMED_FRAME'
    | 'RATE_LIMITED'
    | 'REQUEST_BODY_TOO_LARGE'
    | 'REQUEST_TIMEOUT'
    | 'UNSAFE_PROTOCOL_DOWNGRADE'
    | 'UNSUPPORTED_PROTOCOL_MAJOR',
  message: string,
  responseBytes: number,
): SentAnswer =>
  sendJson(
    response,
    status,
    ProtocolErrorSchema.parse({
      kind: 'protocol-error',
      code,
      message,
    }),
    responseBytes,
  );

const invocationRejected = (
  requestId: string,
  code: ListenerInvocationRejectionCode,
  path: readonly string[],
  message: string,
): InvocationResult =>
  InvocationRejectedSchema.parse({
    revision: 'invocation-rejected.v1',
    kind: 'invocation-rejected',
    code,
    retryable: false,
    fieldIssues: [
      {
        revision: 'field-issue.v1',
        kind: 'field-issue',
        path: [...path],
        code,
        message,
      },
    ],
    nextActions: [],
    trace: {
      revision: 'trace-correlation.v1',
      kind: 'trace-correlation',
      traceId: `trace_${createHash('sha256').update(requestId).digest('hex')}`,
      requestId,
    },
  });

type ReadBodyResult =
  | { readonly kind: 'body'; readonly body: unknown; readonly bytes: Buffer }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'aborted' };

const readBody = (request: IncomingMessage, maximumBytes: number): Promise<ReadBodyResult> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    let resolved = false;
    const finish = (result: ReadBodyResult): void => {
      if (resolved) {
        return;
      }
      resolved = true;
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('aborted', onAborted);
      request.off('error', onAborted);
      request.off('close', onClose);
      resolve(result);
    };
    const onAborted = (): void => {
      finish({ kind: 'aborted' });
    };
    const onClose = (): void => {
      if (!request.readableEnded) {
        onAborted();
      }
    };
    const onData = (chunk: Buffer): void => {
      if (resolved) {
        return;
      }
      receivedBytes += chunk.byteLength;
      if (receivedBytes > maximumBytes) {
        request.resume();
        finish({ kind: 'too-large' });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      if (resolved) {
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.length === 0) {
        finish({ kind: 'body', body: {}, bytes: Buffer.alloc(0) });
        return;
      }
      try {
        finish({ kind: 'body', body: JSON.parse(raw) as unknown, bytes: Buffer.from(raw) });
      } catch {
        finish({ kind: 'body', body: undefined, bytes: Buffer.from(raw) });
      }
    };
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('aborted', onAborted);
    request.on('error', onAborted);
    request.on('close', onClose);
  });

const parseProtocolMajor = (
  request: IncomingMessage,
): { readonly kind: 'major'; readonly value: number } | { readonly kind: 'malformed' } => {
  const header = request.headers['stendar-protocol-major'];
  if (typeof header !== 'string' || !/^[0-9]+$/.test(header)) {
    return { kind: 'malformed' };
  }
  return {
    kind: 'major',
    value: Number(header),
  };
};

type AuthenticationResult =
  | { readonly kind: 'missing' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'credential'; readonly credential: ClientProtocolCredential };

const authenticationCredential = (request: IncomingMessage): AuthenticationResult => {
  const header = request.headers.authorization;
  if (header === undefined) {
    return { kind: 'missing' };
  }
  if (typeof header !== 'string') {
    return { kind: 'malformed' };
  }
  let credential: ClientProtocolCredential;
  try {
    credential = parseClientProtocolAuthorizationHeader(header);
  } catch {
    return { kind: 'malformed' };
  }
  return { kind: 'credential', credential };
};

const listenPath = async (server: Server | NetServer, path: string): Promise<void> => {
  const listening = once(server, 'listening');
  server.listen(path);
  await listening;
};

const close = (server: Server | NetServer): Promise<void> =>
  new Promise((resolve, reject) => {
    server.close((cause) => {
      if (cause) {
        reject(cause);
        return;
      }
      resolve();
    });
  });

const modeText = (mode: number): string => (mode & 0o777).toString(8).padStart(4, '0');

export const localIpcEndpoint = (input: {
  readonly platform: NodeJS.Platform;
  readonly unixSocketPath: string;
  readonly windowsPipePath: string;
}): LocalIpcEndpoint =>
  input.platform === 'win32'
    ? { kind: 'windows-named-pipe', path: input.windowsPipePath }
    : { kind: 'unix-domain-socket', path: input.unixSocketPath };

const forbiddenPermissions: Readonly<
  Record<LocalIpcSocketAccess, Readonly<Record<'directory' | 'socket', number>>>
> = {
  owner: { directory: 0o077, socket: 0o077 },
  'owner-and-group': { directory: 0o027, socket: 0o117 },
};

const requireOwnerOnly = async (
  path: string,
  kind: 'directory' | 'socket',
  access: LocalIpcSocketAccess = 'owner',
): Promise<void> => {
  const facts = await lstat(path);
  const processUid = process.getuid?.();
  const secureType = kind === 'directory' ? facts.isDirectory() : facts.isSocket();
  const permissions = facts.mode & 0o777;
  if (
    !secureType ||
    processUid === undefined ||
    facts.uid !== processUid ||
    (permissions & forbiddenPermissions[access][kind]) !== 0
  ) {
    const mode = modeText(facts.mode);
    if (kind === 'directory') {
      throw new InsecureLocalIpcDirectory({ path, mode });
    }
    throw new InsecureLocalIpcSocket({ path, mode });
  }
};

export const prepareLocalIpcDirectory = async (
  socketDirectory: string,
  access: LocalIpcSocketAccess,
): Promise<void> => {
  await mkdir(socketDirectory, { recursive: true, mode: access === 'owner' ? 0o700 : 0o750 });
  await requireOwnerOnly(socketDirectory, 'directory', access);
};

const prepareSocketPath = async (path: string, access: LocalIpcSocketAccess): Promise<void> => {
  try {
    await requireOwnerOnly(path, 'socket', access);
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') {
      return;
    }
    throw cause;
  }
  await new Promise<void>((resolve, reject) => {
    const socket = connectNet(path);
    socket.once('connect', () => {
      socket.destroy();
      reject(new LocalIpcSocketOccupied({ path }));
    });
    socket.once('error', (cause: NodeJS.ErrnoException) => {
      socket.destroy();
      if (cause.code === 'ECONNREFUSED') {
        resolve();
        return;
      }
      reject(cause);
    });
  });
  await rm(path);
};

const acquireSocketStartupLease = async (
  socketPath: string,
): Promise<{ readonly release: () => Promise<void> }> => {
  const digest = createHash('sha256').update(socketPath).digest('hex');
  const leasePath = `\0stendar-ipc-startup-${digest}`;
  const lease = createNetServer();
  try {
    await listenPath(lease, leasePath);
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'EADDRINUSE') {
      throw new LocalIpcStartupOccupied({ path: socketPath });
    }
    throw cause;
  }
  return {
    release: async () => {
      await close(lease);
    },
  };
};

const validateListenerLimits = (options: ClientProtocolListenerOptions): void => {
  if (
    !Number.isInteger(options.protocolMajor) ||
    options.protocolMajor < 1 ||
    !Number.isInteger(options.requestBytes) ||
    options.requestBytes < 1 ||
    !Number.isInteger(options.responseBytes) ||
    options.responseBytes < minimumResponseBytes ||
    !Number.isInteger(options.maximumWaitMs) ||
    options.maximumWaitMs < 1 ||
    !Number.isInteger(options.requestTimeoutMs) ||
    options.requestTimeoutMs <= options.maximumWaitMs ||
    !Number.isInteger(options.maximumRequestsPerWindow) ||
    options.maximumRequestsPerWindow < 1 ||
    !Number.isInteger(options.rateLimitWindowMs) ||
    options.rateLimitWindowMs < 1
  ) {
    throw new Error(
      'client protocol listener limits must be positive integers and request timeout must exceed maximum wait',
    );
  }
  if (
    !Number.isInteger(options.handlerDeadlineMs) ||
    options.handlerDeadlineMs <= options.requestTimeoutMs
  ) {
    throw new Error(
      'client protocol handler deadline must be an integer above the request timeout',
    );
  }
};

const createRequestLimiters = (
  options: ClientProtocolListenerOptions,
): readonly [
  () => boolean,
  () => boolean,
  () => boolean,
  () => boolean,
  () => (() => void) | undefined,
] => {
  const create = (): (() => boolean) => {
    let requestWindowStartedAt = Date.now();
    let requestsInWindow = 0;
    return () => {
      const now = Date.now();
      if (now - requestWindowStartedAt >= options.rateLimitWindowMs) {
        requestWindowStartedAt = now;
        requestsInWindow = 0;
      }
      if (requestsInWindow >= options.maximumRequestsPerWindow) {
        return false;
      }
      requestsInWindow += 1;
      return true;
    };
  };
  let authenticationAttempts = 0;
  const admitAuthentication = (): (() => void) | undefined => {
    if (authenticationAttempts >= options.maximumRequestsPerWindow) {
      return undefined;
    }
    authenticationAttempts += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        authenticationAttempts -= 1;
      }
    };
  };
  return [create(), create(), create(), create(), admitAuthentication];
};

const closeServer = (
  server: Server,
  closeConnections: () => void,
  shutdownBoundMs: number | undefined,
): Promise<void> => {
  if (shutdownBoundMs === undefined) {
    closeConnections();
    return close(server);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(closeConnections, shutdownBoundMs);
    server.close((error) => {
      clearTimeout(timer);
      if (error === undefined) resolve();
      else reject(error);
    });
  });
};

const connectionChecksPerRequestTimeout = 20;

const connectionCheckOptions = (
  options: ClientProtocolListenerOptions,
): { readonly connectionsCheckingInterval: number } => ({
  connectionsCheckingInterval: Math.max(
    1,
    Math.ceil(options.requestTimeoutMs / connectionChecksPerRequestTimeout),
  ),
});

interface ReceivedRequest {
  readonly release: () => void;
  readonly answerTimeout: (message: string) => void;
}

interface ConnectionRequests {
  readonly responses: Set<ServerResponse>;
  readonly beingHandled: Set<ReceivedRequest>;
  closeDeadline: NodeJS.Timeout | undefined;
}

const connections = new WeakMap<Duplex, ConnectionRequests>();

const connectionRequestsOn = (socket: Socket): ConnectionRequests => {
  const existing = connections.get(socket);
  if (existing !== undefined) return existing;
  const connection: ConnectionRequests = {
    responses: new Set(),
    beingHandled: new Set(),
    closeDeadline: undefined,
  };
  connections.set(socket, connection);
  socket.once('close', () => {
    for (const request of [...connection.beingHandled]) request.release();
  });
  return connection;
};

const deadlineTimeoutMessage =
  'request handling did not finish within the listener deadline; it may still complete, so retry it';
const stalledConnectionTimeoutMessage =
  'a later request on this connection stalled, so the listener is closing the connection; this request may still complete, so retry it';

const clientErrorCode = (error: Error): unknown => ('code' in error ? error.code : undefined);

const clientErrorStatuses: ReadonlyMap<unknown, number> = new Map([
  ['HPE_HEADER_OVERFLOW', 431],
  ['HPE_CHUNK_EXTENSIONS_OVERFLOW', 413],
  ['ERR_HTTP_REQUEST_TIMEOUT', 408],
]);

const hasUnflushedAnswer = (connection: ConnectionRequests): boolean =>
  [...connection.responses].some((response) => response.writableEnded);

const startClosing = (
  socket: Socket,
  connection: ConnectionRequests,
  options: ClientProtocolListenerOptions,
): void => {
  const closeDeadline = setTimeout(() => {
    socket.destroy();
  }, options.requestTimeoutMs);
  connection.closeDeadline = closeDeadline;
  socket.once('close', () => {
    clearTimeout(closeDeadline);
  });
  for (const request of [...connection.beingHandled])
    request.answerTimeout(stalledConnectionTimeoutMessage);
};

const answerClientError =
  (options: ClientProtocolListenerOptions) =>
  (error: Error, socket: Duplex): void => {
    const connection = connections.get(socket);
    const code = clientErrorCode(error);
    if (
      code === 'ERR_HTTP_REQUEST_TIMEOUT' &&
      socket instanceof Socket &&
      connection !== undefined &&
      (connection.beingHandled.size > 0 || hasUnflushedAnswer(connection))
    ) {
      startClosing(socket, connection, options);
      return;
    }
    const [inFlight] = connection?.responses ?? [];
    if (socket.writable && (inFlight === undefined || !inFlight.headersSent)) {
      const status = clientErrorStatuses.get(code) ?? 400;
      socket.write(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
    }
    socket.destroy(error);
  };

const handshakeTimeoutMs = 10_000;
const maximumUnfinishedHandshakes = 32;

const capUnfinishedHandshakes = (
  server: HttpsServer,
): { readonly closeConnections: () => void } => {
  const connected = new Set<Socket>();
  const handshaken = new Set<Socket>();
  const admit = (): void => {
    const unfinished = connected.size - handshaken.size;
    server.maxConnections = unfinished < maximumUnfinishedHandshakes ? Infinity : 0;
  };
  const trackIn =
    (sockets: Set<Socket>) =>
    (socket: Socket): void => {
      sockets.add(socket);
      admit();
      socket.once('close', () => {
        sockets.delete(socket);
        admit();
      });
    };
  server.on('connection', trackIn(connected));
  server.on('secureConnection', trackIn(handshaken));
  return {
    closeConnections: () => {
      server.closeAllConnections();
      for (const socket of connected) socket.destroy();
    },
  };
};

const configureServer = (server: Server, options: ClientProtocolListenerOptions): void => {
  server.requestTimeout = options.requestTimeoutMs;
  server.headersTimeout = options.requestTimeoutMs;
  server.setTimeout(options.requestTimeoutMs, (socket) => {
    socket.destroy();
  });
  server.on('clientError', answerClientError(options));
};

const settleConnection = (
  socket: Socket,
  connection: ConnectionRequests,
  options: ClientProtocolListenerOptions,
): void => {
  if (socket.destroyed || connection.beingHandled.size > 0) return;
  if (connection.closeDeadline === undefined) {
    socket.setTimeout(options.requestTimeoutMs);
    return;
  }
  if (!hasUnflushedAnswer(connection)) socket.destroySoon();
};

const boundRequestHandling = (
  request: IncomingMessage,
  response: ServerResponse,
  options: ClientProtocolListenerOptions,
): (() => void) => {
  const socket = request.socket;
  const connection = connectionRequestsOn(socket);
  connection.responses.add(response);
  let deadline: NodeJS.Timeout | undefined;
  const stopHandling = (): void => {
    clearTimeout(deadline);
    connection.beingHandled.delete(receivedRequest);
    settleConnection(socket, connection, options);
  };
  const markAnswered = (): void => {
    if (response.writableEnded && connection.beingHandled.has(receivedRequest)) stopHandling();
  };
  const answerTimeout = (message: string): void => {
    protocolError(response, 503, 'REQUEST_TIMEOUT', message, options.responseBytes);
    markAnswered();
  };
  const release = (): void => {
    request.off('end', received);
    connection.responses.delete(response);
    stopHandling();
  };
  const receivedRequest: ReceivedRequest = { release, answerTimeout };
  const received = (): void => {
    if (response.writableEnded) return;
    if (connection.closeDeadline !== undefined) {
      answerTimeout(stalledConnectionTimeoutMessage);
      return;
    }
    if (connection.beingHandled.size === 0) socket.setTimeout(0);
    connection.beingHandled.add(receivedRequest);
    deadline = setTimeout(() => {
      answerTimeout(deadlineTimeoutMessage);
    }, options.handlerDeadlineMs);
  };
  request.once('end', received);
  response.prependOnceListener('finish', release);
  response.once('close', release);
  if (connection.closeDeadline !== undefined) answerTimeout(stalledConnectionTimeoutMessage);
  return markAnswered;
};

const requestHandler =
  (
    options: ClientProtocolListenerOptions,
    runtimeInstanceId: string,
    requestOriginHost: string,
    limiters: readonly [
      () => boolean,
      () => boolean,
      () => boolean,
      () => boolean,
      () => (() => void) | undefined,
    ],
  ) =>
  (request: IncomingMessage, response: ServerResponse): void => {
    const markAnswered = boundRequestHandling(request, response, options);
    if (response.writableEnded) return;
    void handleRequest(
      request,
      response,
      options,
      runtimeInstanceId,
      requestOriginHost,
      ...limiters,
    )
      .catch(() => {
        if (response.writableEnded) return;
        if (!response.headersSent) {
          sendJson(
            response,
            500,
            ProtocolErrorSchema.parse({
              kind: 'protocol-error',
              code: 'MALFORMED_RESPONSE',
              message: 'protocol listener failed to produce a response',
            }),
            options.responseBytes,
          );
          return;
        }
        response.destroy();
      })
      .finally(markAnswered);
  };

const preSessionCeremonyMethods = new Set<CeremonyRequest['method']>([
  ENROLLMENT_BEGIN_METHOD,
  ENROLLMENT_COMPLETE_METHOD,
  ENROLLMENT_RECEIPT_METHOD,
  ENROLLMENT_CANCEL_METHOD,
  AUTHENTICATION_BEGIN_METHOD,
  AUTHENTICATION_COMPLETE_METHOD,
  AUTHENTICATOR_RECOVERY_BEGIN_METHOD,
  AUTHENTICATOR_RECOVERY_OPERATION,
  AUTHENTICATOR_RECOVERY_RECEIPT_METHOD,
]);

const disclosedCeremonyResult = (result: CeremonyResult): CeremonyResult => {
  if (result.method !== ENROLLMENT_BEGIN_METHOD) return result;
  const payload = result.payload;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return result;
  if (!('kind' in payload) || typeof payload.kind !== 'string') return result;
  return {
    kind: 'ceremony-result',
    method: result.method,
    payload: { kind: payload.kind },
  };
};

type RecordedFacility = ListenerCall['facility'];

const operationPrefix = '/stendar/v1/operations/';

const recordedFacilityPaths: ReadonlyMap<string, RecordedFacility> = new Map([
  ['/stendar/v1/invocations', 'invoke'],
  ['/stendar/v1/queries', 'query'],
  ['/stendar/v1/recoveries', 'recover'],
  ['/stendar/v1/waits', 'wait'],
]);

const recordedFacility = (
  method: string | undefined,
  pathname: string,
): RecordedFacility | undefined => {
  if (method !== 'POST') return undefined;
  if (pathname.startsWith(operationPrefix)) return 'describe';
  return recordedFacilityPaths.get(pathname);
};

const malformedFrameMessages: Readonly<Record<RecordedFacility, string>> = {
  describe: 'operation identifier framing is malformed',
  invoke: 'invocation request framing is malformed',
  query: 'query request framing is malformed',
  recover: 'recovery request framing is malformed',
  wait: 'wait request framing is malformed',
};

type FacilityRequest =
  | { readonly facility: 'describe'; readonly operationId: string }
  | { readonly facility: 'invoke'; readonly request: InvocationRequest }
  | { readonly facility: 'query'; readonly request: QueryRequest }
  | { readonly facility: 'recover'; readonly request: RecoveryRequest }
  | { readonly facility: 'wait'; readonly request: WaitRequest };

type FacilityFrame =
  | { readonly kind: 'malformed' }
  | { readonly kind: 'parsed'; readonly request: FacilityRequest };

const malformedFrame: FacilityFrame = { kind: 'malformed' };

const parsedFrame = (request: FacilityRequest): FacilityFrame => ({ kind: 'parsed', request });

const facilityFrame = (
  facility: RecordedFacility,
  pathname: string,
  body: unknown,
): FacilityFrame => {
  switch (facility) {
    case 'describe': {
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname.slice(operationPrefix.length));
      } catch {
        return malformedFrame;
      }
      const operationId = OperationIdSchema.safeParse(decoded);
      return operationId.success
        ? parsedFrame({ facility, operationId: operationId.data })
        : malformedFrame;
    }
    case 'invoke': {
      const parsed = InvocationRequestSchema.safeParse(body);
      return parsed.success ? parsedFrame({ facility, request: parsed.data }) : malformedFrame;
    }
    case 'query': {
      const parsed = QueryRequestSchema.safeParse(body);
      return parsed.success ? parsedFrame({ facility, request: parsed.data }) : malformedFrame;
    }
    case 'recover': {
      const parsed = RecoveryRequestSchema.safeParse(body);
      return parsed.success ? parsedFrame({ facility, request: parsed.data }) : malformedFrame;
    }
    case 'wait': {
      const parsed = WaitRequestSchema.safeParse(body);
      return parsed.success ? parsedFrame({ facility, request: parsed.data }) : malformedFrame;
    }
  }
};

const callSubject = (facility: RecordedFacility, frame: FacilityFrame): CallSubject => {
  if (frame.kind === 'malformed') {
    return facility === 'wait' ? { facility, record: null } : { facility, operation: null };
  }
  const parsed = frame.request;
  switch (parsed.facility) {
    case 'describe':
      return { facility: parsed.facility, operation: parsed.operationId };
    case 'invoke':
      return { facility: parsed.facility, operation: parsed.request.operation.operationId };
    case 'query':
      return { facility: parsed.facility, operation: parsed.request.queryKind };
    case 'recover':
      return { facility: parsed.facility, operation: parsed.request.operationId };
    case 'wait':
      return {
        facility: parsed.facility,
        record: {
          recordType: parsed.request.record.recordType,
          recordId: parsed.request.record.recordId,
        },
      };
  }
};

const requestedId = (frame: FacilityFrame): string | null =>
  frame.kind === 'malformed' || frame.request.facility === 'describe'
    ? null
    : (frame.request.request.requestId ?? null);

const callPrincipal = (principal: VerifiedPrincipalContext): ListenerCall['principal'] =>
  principal.kind === 'human-session'
    ? { kind: 'human', id: principal.humanId }
    : { kind: principal.principalKind, id: principal.principalId };

interface AnsweredCall {
  readonly outcome: CallOutcome;
  readonly clientReceived?: ClientReceivedError;
  readonly trace?: TraceCorrelation;
}

const answered = (answer: CallAnswer): CallOutcome => ({ kind: 'answered', answer });
const refused = (code: string): CallOutcome => ({
  kind: 'refused',
  code: callOutcomeWords.has(code) ? 'refused' : code,
});

const failedAnswer = (response: ServerResponse): ClientReceivedError | null => {
  if (response.writableEnded) return 'REQUEST_TIMEOUT';
  return response.destroyed ? null : 'MALFORMED_RESPONSE';
};

const sentAnswer = (
  sent: SentAnswer,
  outcome: CallOutcome,
): Pick<AnsweredCall, 'outcome' | 'clientReceived'> => {
  switch (sent) {
    case 'body':
      return { outcome };
    case 'response-limit-error':
      return { outcome, clientReceived: 'MALFORMED_RESPONSE' };
    case 'already-ended':
      return { outcome, clientReceived: 'REQUEST_TIMEOUT' };
  }
};

const listenerRejection = (
  invocation: InvocationRequest,
  executionShape: InvocationExecutionShape | undefined,
): InvocationResult | undefined => {
  if (executionShape === undefined) {
    return invocationRejected(
      invocation.requestId ?? 'unknown-operation',
      'OPERATION_UNAVAILABLE',
      ['operation'],
      'operation is not available',
    );
  }
  if (executionShape === 'contract-mismatch') {
    return invocationRejected(
      invocation.requestId ?? 'contract-mismatch',
      'OPERATION_CONTRACT_MISMATCH',
      ['operation'],
      'operation contract does not match the accepted contract',
    );
  }
  if (executionShape !== 'durable') return undefined;
  const missingField =
    invocation.idempotencyKey === undefined
      ? 'idempotencyKey'
      : invocation.requestId === undefined
        ? 'requestId'
        : undefined;
  return missingField === undefined
    ? undefined
    : invocationRejected(
        invocation.requestId ?? 'missing-request-id',
        'DURABLE_IDENTITY_REQUIRED',
        [missingField],
        `${missingField} is required for durable acceptance`,
      );
};

const resultOutcome = (
  result: InvocationResult,
  success: 'ok' | 'accepted',
  outcomeOf: (output: unknown) => InvocationOutcome,
): CallOutcome => {
  if (result.kind !== 'normalized-result') return refused(result.code);
  const outcome = outcomeOf(result.output);
  return outcome.kind === 'succeeded' ? answered(success) : refused(outcome.code);
};

const invocationAnswer = (
  response: ServerResponse,
  result: InvocationResult,
  outcome: CallOutcome,
  responseBytes: number,
): AnsweredCall => ({
  ...sentAnswer(sendJson(response, 200, result, responseBytes), outcome),
  trace: result.trace,
});

const answerWait = async (
  waitRequest: WaitRequest,
  principal: VerifiedPrincipalContext,
  request: IncomingMessage,
  response: ServerResponse,
  options: ClientProtocolListenerOptions,
): Promise<AnsweredCall> => {
  if (response.destroyed && !response.writableEnded) return { outcome: { kind: 'client-closed' } };
  const boundedWait = {
    ...waitRequest,
    durationMs: Math.min(waitRequest.durationMs, options.maximumWaitMs),
  };
  const abort = new AbortController();
  const abortOnDisconnect = (): void => {
    if (!response.writableEnded) {
      abort.abort();
    }
  };
  request.once('aborted', abortOnDisconnect);
  response.once('close', abortOnDisconnect);
  try {
    const result = await options.wait(boundedWait, principal, abort.signal);
    if (abort.signal.aborted) return { outcome: { kind: 'client-closed' } };
    const parsed = WaitResultSchema.parse(result);
    const sent = sendJson(response, 200, parsed, options.responseBytes);
    if (parsed.kind === 'invocation-rejected') {
      return { ...sentAnswer(sent, refused(parsed.code)), trace: parsed.trace };
    }
    return {
      ...sentAnswer(sent, answered(parsed.kind === 'record-changed' ? 'changed' : 'wait-ended')),
    };
  } finally {
    request.off('aborted', abortOnDisconnect);
    response.off('close', abortOnDisconnect);
  }
};

const answerFacilityRequest = async (
  parsed: FacilityRequest,
  principal: VerifiedPrincipalContext,
  request: IncomingMessage,
  response: ServerResponse,
  options: ClientProtocolListenerOptions,
): Promise<AnsweredCall> => {
  switch (parsed.facility) {
    case 'describe': {
      const description = options.describe(parsed.operationId, principal);
      const sent = sendJson(
        response,
        200,
        DescribeResultSchema.parse(
          description === undefined
            ? {
                kind: 'operation-unavailable',
              }
            : {
                kind: 'operation-described',
                contract: description.contract,
                artifact: description.artifact,
                availability: description.availability ?? 'available',
                restoringUnit: description.restoringUnit ?? null,
                blocker: description.blocker ?? null,
              },
        ),
        options.responseBytes,
      );
      return {
        ...sentAnswer(
          sent,
          description === undefined ? refused('OPERATION_UNAVAILABLE') : answered('described'),
        ),
      };
    }
    case 'invoke': {
      const executionShape = options.invocationExecutionShape(parsed.request.operation, principal);
      const result = InvocationResultSchema.parse(
        listenerRejection(parsed.request, executionShape) ??
          (await options.invoke(parsed.request, principal)),
      );
      return invocationAnswer(
        response,
        result,
        resultOutcome(result, executionShape === 'durable' ? 'accepted' : 'ok', (output) =>
          options.invocationOutcome(parsed.request.operation.operationId, output),
        ),
        options.responseBytes,
      );
    }
    case 'query': {
      const result = InvocationResultSchema.parse(await options.query(parsed.request, principal));
      return invocationAnswer(
        response,
        result,
        resultOutcome(result, 'ok', (output) =>
          options.invocationOutcome(parsed.request.queryKind, output),
        ),
        options.responseBytes,
      );
    }
    case 'recover': {
      const result = RecoveryResultSchema.parse(await options.recover(parsed.request, principal));
      return {
        ...sentAnswer(
          sendJson(response, 200, result, options.responseBytes),
          answered(result.kind === 'record-recovered' ? 'recovered' : 'record-unknown'),
        ),
      };
    }
    case 'wait':
      return answerWait(parsed.request, principal, request, response, options);
  }
};

const answerRecordedCall = async (call: {
  readonly facility: RecordedFacility;
  readonly pathname: string;
  readonly body: unknown;
  readonly principal: VerifiedPrincipalContext;
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly options: ClientProtocolListenerOptions;
  readonly startedAt: number;
}): Promise<void> => {
  const frame = facilityFrame(call.facility, call.pathname, call.body);
  let answer: AnsweredCall | undefined;
  try {
    answer =
      frame.kind === 'malformed'
        ? {
            ...sentAnswer(
              protocolError(
                call.response,
                400,
                'MALFORMED_FRAME',
                malformedFrameMessages[call.facility],
                call.options.responseBytes,
              ),
              refused('MALFORMED_FRAME'),
            ),
          }
        : await answerFacilityRequest(
            frame.request,
            call.principal,
            call.request,
            call.response,
            call.options,
          );
  } finally {
    call.options.recordCall?.({
      ...callSubject(call.facility, frame),
      principal: callPrincipal(call.principal),
      outcome: answer?.outcome ?? { kind: 'failed' },
      durationMs: Math.round(performance.now() - call.startedAt),
      requestId: answer?.trace?.requestId ?? requestedId(frame),
      traceId: answer?.trace?.traceId ?? null,
      clientReceived:
        answer === undefined ? failedAnswer(call.response) : (answer.clientReceived ?? null),
    });
  }
};

const handleRequest = async (
  request: IncomingMessage,
  response: ServerResponse,
  options: ClientProtocolListenerOptions,
  runtimeInstanceId: string,
  requestOriginHost: string,
  acceptPublicRequest: () => boolean,
  acceptUnauthenticatedRequest: () => boolean,
  acceptAuthenticationRequest: () => boolean,
  acceptAuthenticatedRequest: () => boolean,
  admitAuthentication: () => (() => void) | undefined,
): Promise<void> => {
  const startedAt = performance.now();
  const url = new URL(request.url ?? '/', `http://${requestOriginHost}`);
  const isPublicLive = request.method === 'GET' && url.pathname === '/stendar/v1/live';
  const authentication = isPublicLive ? undefined : authenticationCredential(request);
  const initialAdmission = isPublicLive ? acceptPublicRequest : acceptUnauthenticatedRequest;
  if (authentication?.kind !== 'credential' && !initialAdmission()) {
    protocolError(
      response,
      429,
      'RATE_LIMITED',
      'request rate exceeds the listener limit',
      options.responseBytes,
    );
    return;
  }
  if (authentication?.kind === 'credential' && !acceptAuthenticationRequest()) {
    protocolError(
      response,
      429,
      'RATE_LIMITED',
      'request rate exceeds the listener limit',
      options.responseBytes,
    );
    return;
  }
  const major = parseProtocolMajor(request);
  if (major.kind === 'malformed') {
    protocolError(
      response,
      400,
      'MALFORMED_FRAME',
      'protocol major framing is malformed',
      options.responseBytes,
    );
    return;
  }
  if (major.value < options.protocolMajor) {
    protocolError(
      response,
      426,
      'UNSAFE_PROTOCOL_DOWNGRADE',
      'protocol major cannot downgrade below the selected major',
      options.responseBytes,
    );
    return;
  }
  if (major.value > options.protocolMajor) {
    protocolError(
      response,
      426,
      'UNSUPPORTED_PROTOCOL_MAJOR',
      'protocol major is not supported',
      options.responseBytes,
    );
    return;
  }
  if (isPublicLive) {
    sendJson(
      response,
      200,
      LivenessSchema.parse({
        kind: 'live',
        ...(options.startupNonce === undefined ? {} : { startupNonce: options.startupNonce }),
      }),
      options.responseBytes,
    );
    return;
  }
  if (authentication?.kind === 'malformed') {
    protocolError(
      response,
      400,
      'MALFORMED_FRAME',
      'authentication framing is malformed',
      options.responseBytes,
    );
    return;
  }
  if (authentication?.kind === 'missing') {
    const ceremonyWithoutCredential =
      request.method === 'POST' && url.pathname === '/stendar/v1/ceremonies';
    if (!ceremonyWithoutCredential) {
      protocolError(
        response,
        401,
        'AUTHENTICATION_REQUIRED',
        'authentication is required',
        options.responseBytes,
      );
      return;
    }
    const unauthenticatedBody = await readBody(request, options.requestBytes);
    if (response.writableEnded) return;
    if (unauthenticatedBody.kind === 'aborted') {
      if (!response.destroyed) response.destroy();
      return;
    }
    if (unauthenticatedBody.kind === 'too-large') {
      protocolError(
        response,
        413,
        'REQUEST_BODY_TOO_LARGE',
        'request body exceeds the negotiated limit',
        options.responseBytes,
      );
      return;
    }
    const unauthenticatedCeremony =
      unauthenticatedBody.body === undefined
        ? undefined
        : CeremonyRequestSchema.safeParse(unauthenticatedBody.body);
    if (
      unauthenticatedCeremony === undefined ||
      !unauthenticatedCeremony.success ||
      !preSessionCeremonyMethods.has(unauthenticatedCeremony.data.method) ||
      !options.ceremonyMethods.includes(unauthenticatedCeremony.data.method)
    ) {
      protocolError(
        response,
        401,
        'AUTHENTICATION_REQUIRED',
        'authentication is required',
        options.responseBytes,
      );
      return;
    }
    sendJson(
      response,
      200,
      disclosedCeremonyResult(
        CeremonyResultSchema.parse(await options.ceremony(unauthenticatedCeremony.data, undefined)),
      ),
      options.responseBytes,
    );
    return;
  }
  const body = await readBody(request, options.requestBytes);
  if (response.writableEnded) return;
  if (body.kind === 'aborted') {
    if (!response.destroyed) {
      response.destroy();
    }
    return;
  }
  if (body.kind === 'too-large') {
    protocolError(
      response,
      413,
      'REQUEST_BODY_TOO_LARGE',
      'request body exceeds the negotiated limit',
      options.responseBytes,
    );
    return;
  }
  if (body.body === undefined) {
    protocolError(
      response,
      400,
      'MALFORMED_FRAME',
      'request body framing is malformed',
      options.responseBytes,
    );
    return;
  }
  const requestId =
    typeof body.body === 'object' &&
    body.body !== null &&
    'requestId' in body.body &&
    typeof body.body.requestId === 'string'
      ? body.body.requestId
      : undefined;
  const releaseAuthentication = admitAuthentication();
  if (releaseAuthentication === undefined) {
    protocolError(
      response,
      429,
      'RATE_LIMITED',
      'request rate exceeds the listener limit',
      options.responseBytes,
    );
    return;
  }
  let principal: VerifiedPrincipalContext | undefined;
  try {
    principal = await options.authenticate(authentication!.credential, {
      method: `${request.method ?? 'UNKNOWN'} ${url.pathname}`,
      payloadDigest: createHash('sha256').update(body.bytes).digest('hex'),
      payload: body.bytes,
      requestId,
      ...(options.peerAccount === undefined ? {} : { peer: options.peerAccount(request.socket) }),
    });
  } finally {
    releaseAuthentication();
  }
  if (principal === undefined) {
    protocolError(
      response,
      401,
      'AUTHENTICATION_REJECTED',
      'authentication was rejected',
      options.responseBytes,
    );
    return;
  }
  if (!acceptAuthenticatedRequest()) {
    protocolError(
      response,
      429,
      'RATE_LIMITED',
      'request rate exceeds the listener limit',
      options.responseBytes,
    );
    return;
  }
  const facility = recordedFacility(request.method, url.pathname);
  if (facility !== undefined) {
    await answerRecordedCall({
      facility,
      pathname: url.pathname,
      body: body.body,
      principal,
      request,
      response,
      options,
      startedAt,
    });
    return;
  }
  if (request.method === 'POST' && url.pathname === '/stendar/v1/capabilities') {
    sendJson(
      response,
      200,
      CapabilitiesSchema.parse({
        kind: 'capabilities',
        selectedMajor: options.protocolMajor,
        runtimeInstanceId,
        catalogRevision: options.catalogRevision,
        limits: {
          requestBytes: options.requestBytes,
          responseBytes: options.responseBytes,
          maximumWaitMs: options.maximumWaitMs,
        },
        facilities: options.facilities,
        ceremonyMethods: options.ceremonyMethods,
        operations: (options.operations ?? (() => []))(principal),
      }),
      options.responseBytes,
    );
    return;
  }
  if (request.method === 'POST' && url.pathname === '/stendar/v1/ceremonies') {
    const ceremony = CeremonyRequestSchema.safeParse(body.body);
    if (!ceremony.success || !options.ceremonyMethods.includes(ceremony.data.method)) {
      protocolError(
        response,
        400,
        'MALFORMED_FRAME',
        'ceremony request framing is malformed',
        options.responseBytes,
      );
      return;
    }
    sendJson(
      response,
      200,
      CeremonyResultSchema.parse(await options.ceremony(ceremony.data, principal)),
      options.responseBytes,
    );
    return;
  }
  protocolError(
    response,
    400,
    'MALFORMED_FRAME',
    'protocol request framing is malformed',
    options.responseBytes,
  );
};

const selfTestPeerAccounts = (
  server: HttpsServer,
  socketPath: string,
  peers: PeerAccounts,
  timeoutMs: number,
): Promise<void> =>
  new Promise((resolve, reject) => {
    const ownUid = process.getuid?.();
    let settled = false;
    const client = connectTls({
      path: socketPath,
      servername: 'stendar.localhost',
      ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
      minVersion: 'TLSv1.3',
      rejectUnauthorized: false,
    });
    const settle = (
      failure: { readonly reason: string; readonly cause?: Error } | undefined,
    ): void => {
      if (settled) return;
      settled = true;
      server.off('secureConnection', onSecureConnection);
      client.destroy();
      if (failure === undefined) resolve();
      else reject(new PeerAccountSelfTestFailed(failure));
    };
    const onSecureConnection = (socket: Socket): void => {
      const peer = peers.of(socket);
      if (peer.kind === 'unknown') {
        settle({ reason: 'the listener could not read the connecting account' });
      } else if (peer.uid === ownUid) settle(undefined);
    };
    server.on('secureConnection', onSecureConnection);
    client.setTimeout(timeoutMs, () => {
      settle({ reason: 'the listener did not see its own test connection in time' });
    });
    client.once('error', (cause: Error) => {
      settle({ reason: 'the listener could not connect to itself', cause });
    });
  });

export const createTlsLocalIpcClientProtocolListener = async (
  options: TlsLocalIpcClientProtocolListenerOptions,
): Promise<TlsLocalIpcClientProtocolListener> => {
  validateListenerLimits(options);
  const access = options.socketAccess ?? 'owner';
  await prepareLocalIpcDirectory(dirname(options.socketPath), access);
  const startupLease = await acquireSocketStartupLease(options.socketPath);
  const runtimeInstanceId = `instance_${randomBytes(16).toString('hex')}`;
  const limiters = createRequestLimiters(options);
  const peers =
    options.peerUidReader === undefined ? undefined : peerAccounts(options.peerUidReader);
  const server = createHttpsServer(
    {
      SNICallback: (_serverName, callback) => {
        callback(null, options.secureContext);
      },
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
      requestCert: false,
      handshakeTimeout: handshakeTimeoutMs,
      ...connectionCheckOptions(options),
    },
    requestHandler(
      peers === undefined ? options : { ...options, peerAccount: peers.of },
      runtimeInstanceId,
      'stendar.localhost',
      limiters,
    ),
  );
  if (peers !== undefined) server.prependListener('connection', peers.accept);
  const { closeConnections } = capUnfinishedHandshakes(server);
  configureServer(server, options);
  let ownsSocketPath = false;
  try {
    await prepareSocketPath(options.socketPath, access);
    await listenPath(server, options.socketPath);
    ownsSocketPath = true;
    await chmod(options.socketPath, access === 'owner' ? 0o600 : 0o660);
    await requireOwnerOnly(options.socketPath, 'socket', access);
    if (peers !== undefined) {
      await selfTestPeerAccounts(server, options.socketPath, peers, options.requestTimeoutMs);
    }
    await startupLease.release();
    return {
      socketPath: options.socketPath,
      close: () => closeServer(server, closeConnections, options.shutdownBoundMs),
    };
  } catch (cause) {
    closeConnections();
    if (server.listening) {
      await close(server);
    }
    if (ownsSocketPath) {
      await rm(options.socketPath, { force: true });
    }
    await startupLease.release();
    throw cause;
  }
};
