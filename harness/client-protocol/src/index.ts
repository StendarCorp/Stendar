import { z } from 'zod';
import { addAbortListener } from 'node:events';
import { connect as connectNet } from 'node:net';
import { connect as connectTls, type PeerCertificate, type TLSSocket } from 'node:tls';
import { createHash, X509Certificate } from 'node:crypto';
import type {
  ProviderTransportNotSent,
  ProviderTransportUncertain,
  TrustRecordReaderResource,
} from '@stendar/control/resources';
import { Effect } from 'effect';
import {
  BlockerSchema,
  DisclosureFailureSchema,
  DurableRecordReferenceSchema,
  InvocationRejectedSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  RecordVersionSchema,
  NormalizedInvocationResultSchema,
} from '@stendar/control/contracts/domain-envelopes';

export const CLIENT_PROTOCOL_MAJOR = 1;
export const CLIENT_PROTOCOL_CREDENTIAL_REVISION = 1;
export const CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL = 'stendar-client-protocol/1';

const identifierOfAtMost = (characters: number) =>
  z.string().regex(new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:@-]{0,${characters - 1}}$`));
const protocolIdentifier = identifierOfAtMost(256);
const queryCursor = identifierOfAtMost(2_048);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const CeremonyMethodSchema = z.enum([
  'identity.enrollment.begin',
  'identity.enrollment.complete',
  'identity.enrollment.receipt',
  'identity.enrollment.cancel',
  'identity.authentication.begin',
  'identity.authentication.complete',
  'identity.session.end',
  'authority.decision-challenge.begin',
  'identity.authenticator.recovery.begin',
  'identity.authenticator.recover',
  'identity.authenticator.recovery.receipt',
  'identity.owner.select',
]);

export const HumanSessionTranscriptSchema = z
  .object({
    revision: z.literal('human-session-transcript.v1'),
    runtimeInstanceId: protocolIdentifier,
    sessionId: protocolIdentifier,
    method: z.string().trim().min(1).max(256),
    payloadDigest: digest,
    requestId: protocolIdentifier,
    timestamp: z.iso.datetime({ offset: true }),
  })
  .strict();

export const ClientProtocolCredentialSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('non-human-credential'),
        secret: z.string().min(1).max(4096),
      })
      .strict(),
    z
      .object({
        kind: z.literal('human-session-proof'),
        sessionId: protocolIdentifier,
        signature: z
          .string()
          .regex(/^[A-Za-z0-9_-]+$/)
          .max(4096),
        transcript: HumanSessionTranscriptSchema,
      })
      .strict(),
  ])
  .refine(
    (credential) =>
      credential.kind !== 'human-session-proof' ||
      credential.sessionId === credential.transcript.sessionId,
  );

export const CeremonyRequestSchema = z
  .object({
    method: CeremonyMethodSchema,
    payload: z.unknown(),
  })
  .strict();

export const CeremonyResultSchema = z
  .object({
    kind: z.literal('ceremony-result'),
    method: CeremonyMethodSchema,
    payload: z.unknown(),
  })
  .strict();

export const LivenessSchema = z
  .object({
    kind: z.literal('live'),
    startupNonce: z.string().min(16).max(128).optional(),
  })
  .strict();

const restoringUnit = z.string().regex(/^M[1-9][0-9]?$/);
const operationAvailability = z.enum(['available', 'limited', 'unavailable']);

export const ScopedOperationSchema = z
  .object({
    operationId: OperationIdSchema,
    availability: operationAvailability,
    restoringUnit: restoringUnit.nullable(),
    blocker: BlockerSchema.nullable(),
  })
  .strict();

export const CapabilitiesSchema = z
  .object({
    kind: z.literal('capabilities'),
    selectedMajor: z.number().int().positive(),
    runtimeInstanceId: protocolIdentifier,
    catalogRevision: protocolIdentifier,
    limits: z
      .object({
        requestBytes: z.number().int().positive(),
        responseBytes: z.number().int().positive(),
        maximumWaitMs: z.number().int().positive(),
      })
      .strict(),
    facilities: z.array(z.enum(['describe', 'invoke', 'query', 'recover', 'wait', 'ceremony'])),
    ceremonyMethods: z.array(CeremonyMethodSchema),
    operations: z.array(ScopedOperationSchema).max(256).default([]),
  })
  .strict();

export const OperationDescriptionSchema = z
  .object({
    kind: z.literal('operation-described'),
    contract: OperationReferenceSchema,
    artifact: z.unknown(),
    availability: operationAvailability.default('available'),
    restoringUnit: restoringUnit.nullable().default(null),
    blocker: BlockerSchema.nullable().default(null),
  })
  .strict();

export const OperationUnavailableSchema = z
  .object({
    kind: z.literal('operation-unavailable'),
  })
  .strict();

export const DescribeResultSchema = z.discriminatedUnion('kind', [
  OperationDescriptionSchema,
  OperationUnavailableSchema,
]);

const durationMs = z.number().int().nonnegative();

export const InvocationRequestSchema = z
  .object({
    operation: OperationReferenceSchema,
    input: z.unknown(),
    requestId: protocolIdentifier.optional(),
    idempotencyKey: protocolIdentifier.optional(),
  })
  .strict();

export const InvocationResultSchema = z.union([
  NormalizedInvocationResultSchema,
  InvocationRejectedSchema,
  DisclosureFailureSchema,
]);

export const QueryRequestSchema = z
  .object({
    queryKind: OperationIdSchema,
    contractVersion: z.number().int().positive(),
    contractDigest: z.string().regex(/^[a-f0-9]{64}$/),
    arguments: z.unknown(),
    cursor: queryCursor.optional(),
    requestId: protocolIdentifier,
  })
  .strict();

export const RecoveryRequestSchema = z
  .object({
    operationId: OperationIdSchema,
    idempotencyKey: protocolIdentifier,
    requestId: protocolIdentifier,
  })
  .strict();

export const RecoveryResultSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('record-recovered'),
      record: DurableRecordReferenceSchema,
      version: RecordVersionSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('record-unknown'),
    })
    .strict(),
]);

export const WaitRequestSchema = z
  .object({
    record: DurableRecordReferenceSchema,
    lastObservedVersion: RecordVersionSchema,
    durationMs,
    requestId: protocolIdentifier,
  })
  .strict();

export const WaitResultSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('record-changed'),
      record: DurableRecordReferenceSchema,
      version: RecordVersionSchema,
      value: z.unknown(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('record-unchanged'),
      record: DurableRecordReferenceSchema,
      version: RecordVersionSchema,
      continuationAfterMs: durationMs,
    })
    .strict(),
  InvocationRejectedSchema,
]);

export const ProtocolErrorSchema = z
  .object({
    kind: z.literal('protocol-error'),
    code: z.enum([
      'AUTHENTICATION_REQUIRED',
      'AUTHENTICATION_REJECTED',
      'INSTALLATION_TRUST_UNAVAILABLE',
      'INSTALLATION_IDENTITY_MISMATCH',
      'MALFORMED_FRAME',
      'MALFORMED_RESPONSE',
      'RATE_LIMITED',
      'REQUEST_BODY_TOO_LARGE',
      'REQUEST_TIMEOUT',
      'UNSAFE_PROTOCOL_DOWNGRADE',
      'UNSUPPORTED_PROTOCOL_MAJOR',
    ]),
    message: z.string().trim().min(1).max(512),
  })
  .strict();

export type Liveness = z.infer<typeof LivenessSchema>;
export type Capabilities = z.infer<typeof CapabilitiesSchema>;
export type DescribeResult = z.infer<typeof DescribeResultSchema>;
export type InvocationRequest = z.infer<typeof InvocationRequestSchema>;
export type InvocationResult = z.infer<typeof InvocationResultSchema>;
export type QueryRequest = z.infer<typeof QueryRequestSchema>;
export type QueryResult = InvocationResult;
export type RecoveryRequest = z.infer<typeof RecoveryRequestSchema>;
export type RecoveryResult = z.infer<typeof RecoveryResultSchema>;
export type WaitRequest = z.infer<typeof WaitRequestSchema>;
export type WaitResult = z.infer<typeof WaitResultSchema>;
export type ProtocolErrorCode = z.infer<typeof ProtocolErrorSchema>['code'];

export const OUTCOME_UNKNOWN_PROTOCOL_CODES = [
  'MALFORMED_RESPONSE',
  'REQUEST_TIMEOUT',
] as const satisfies readonly ProtocolErrorCode[];
export type OutcomeUnknownProtocolCode = (typeof OUTCOME_UNKNOWN_PROTOCOL_CODES)[number];
const outcomeUnknownProtocolCodes: ReadonlySet<ProtocolErrorCode> = new Set(
  OUTCOME_UNKNOWN_PROTOCOL_CODES,
);
export const isOutcomeUnknownProtocolCode = (
  code: ProtocolErrorCode,
): code is OutcomeUnknownProtocolCode => outcomeUnknownProtocolCodes.has(code);
export type CeremonyMethod = z.infer<typeof CeremonyMethodSchema>;
export type ClientProtocolCredential = z.infer<typeof ClientProtocolCredentialSchema>;
export type CeremonyRequest = z.infer<typeof CeremonyRequestSchema>;
export type CeremonyResult = z.infer<typeof CeremonyResultSchema>;

export type ClientProtocolRequest =
  | {
      readonly kind: 'liveness';
      readonly protocolMajor: number;
    }
  | {
      readonly kind: 'capabilities';
      readonly protocolMajor: number;
    }
  | {
      readonly kind: 'describe';
      readonly protocolMajor: number;
      readonly operationId: z.infer<typeof OperationIdSchema>;
    }
  | {
      readonly kind: 'invoke';
      readonly protocolMajor: number;
      readonly invocation: InvocationRequest;
    }
  | {
      readonly kind: 'query';
      readonly protocolMajor: number;
      readonly query: QueryRequest;
    }
  | {
      readonly kind: 'recover';
      readonly protocolMajor: number;
      readonly recovery: RecoveryRequest;
    }
  | {
      readonly kind: 'wait';
      readonly protocolMajor: number;
      readonly wait: WaitRequest;
    }
  | {
      readonly kind: 'ceremony';
      readonly protocolMajor: number;
      readonly ceremony: CeremonyRequest;
    };

export interface ClientProtocolTransportResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface ClientProtocolTransport {
  readonly request: (request: ClientProtocolRequest) => Promise<ClientProtocolTransportResponse>;
}

export type ClientProtocolErrorOrigin = 'daemon' | 'client';

export class ClientProtocolError extends Error {
  public readonly status: number;
  public readonly code: ProtocolErrorCode;
  public readonly origin: ClientProtocolErrorOrigin;

  public constructor(input: {
    readonly status: number;
    readonly code: ProtocolErrorCode;
    readonly message: string;
    readonly cause?: unknown;
    readonly origin?: ClientProtocolErrorOrigin;
  }) {
    super(input.message, { cause: input.cause });
    this.name = 'ClientProtocolError';
    this.status = input.status;
    this.code = input.code;
    this.origin = input.origin ?? 'client';
  }
}

const socketErrorCode = (cause: unknown): string | undefined =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : undefined;

const socketErrorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : 'client protocol connection failed';

export class ClientProtocolTransportNotSent extends Error {
  public readonly reason: Extract<
    ProviderTransportNotSent['reason'],
    'connect' | 'tls' | 'request_invalid'
  >;
  public readonly code: string | undefined;

  public constructor(input: {
    readonly reason: ClientProtocolTransportNotSent['reason'];
    readonly cause: unknown;
  }) {
    super(socketErrorMessage(input.cause), { cause: input.cause });
    this.name = 'ClientProtocolTransportNotSent';
    this.reason = input.reason;
    this.code = socketErrorCode(input.cause);
  }
}

export class ClientProtocolTransportUncertain extends Error {
  public readonly reason: Extract<
    ProviderTransportUncertain['reason'],
    'reset' | 'response_invalid'
  >;
  public readonly code: string | undefined;

  public constructor(input: {
    readonly reason: ClientProtocolTransportUncertain['reason'];
    readonly cause: unknown;
  }) {
    super(socketErrorMessage(input.cause), { cause: input.cause });
    this.name = 'ClientProtocolTransportUncertain';
    this.reason = input.reason;
    this.code = socketErrorCode(input.cause);
  }
}

export type ClientProtocolFailureDispatch = 'not-sent' | 'refused' | 'uncertain';

const notSentProtocolCodes: ReadonlySet<ProtocolErrorCode> = new Set([
  'INSTALLATION_TRUST_UNAVAILABLE',
  'INSTALLATION_IDENTITY_MISMATCH',
]);

export const classifyClientProtocolFailure = (cause: unknown): ClientProtocolFailureDispatch => {
  if (cause instanceof ClientProtocolTransportNotSent) return 'not-sent';
  if (cause instanceof ClientProtocolTransportUncertain) return 'uncertain';
  if (!(cause instanceof ClientProtocolError)) return 'uncertain';
  if (isOutcomeUnknownProtocolCode(cause.code)) return 'uncertain';
  if (notSentProtocolCodes.has(cause.code)) return 'not-sent';
  return cause.status >= 400 ? 'refused' : 'uncertain';
};

const connectionLossCodes: ReadonlySet<string | undefined> = new Set(['ECONNRESET', 'EPIPE']);

const absentEndpointCodes: ReadonlySet<string | undefined> = new Set(['ENOENT', 'ECONNREFUSED']);

export const nothingListensAt = (socketPath: string, cause: unknown): boolean => {
  if (!(cause instanceof ClientProtocolTransportNotSent) || cause.reason !== 'connect') {
    return false;
  }
  const refused = cause.cause;
  return (
    absentEndpointCodes.has(cause.code) &&
    refused instanceof Error &&
    'syscall' in refused &&
    refused.syscall === 'connect' &&
    'address' in refused &&
    refused.address === socketPath
  );
};

type ExchangePhase = 'connecting' | 'handshaking' | 'sent';

export type ListenerObservation =
  | { readonly kind: 'answers' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unknown'; readonly detail: string };

export const observeListenerAt = (
  socketPath: string,
  signal: AbortSignal,
): Promise<ListenerObservation> =>
  new Promise((resolve) => {
    const socket = connectNet({ path: socketPath, signal });
    socket.once('connect', () => {
      socket.destroy();
      resolve({ kind: 'answers' });
    });
    socket.once('error', (cause) => {
      resolve(
        nothingListensAt(socketPath, transportFailure('connecting', cause))
          ? { kind: 'absent' }
          : { kind: 'unknown', detail: cause.message },
      );
    });
  });

export const nothingAcceptsAt = async (socketPath: string, signal: AbortSignal): Promise<boolean> =>
  (await observeListenerAt(socketPath, signal)).kind === 'absent';

const transportFailure = (
  phase: ExchangePhase,
  cause: unknown,
): ClientProtocolTransportNotSent | ClientProtocolTransportUncertain => {
  const code = socketErrorCode(cause);
  if (phase === 'sent') {
    return new ClientProtocolTransportUncertain({
      reason: code?.startsWith('ERR_SSL_') === true ? 'response_invalid' : 'reset',
      cause,
    });
  }
  return new ClientProtocolTransportNotSent({
    reason: phase === 'handshaking' && !connectionLossCodes.has(code) ? 'tls' : 'connect',
    cause,
  });
};

const parseProtocolError = (response: ClientProtocolTransportResponse): ClientProtocolError => {
  const parsed = ProtocolErrorSchema.safeParse(response.body);
  if (parsed.success) {
    return new ClientProtocolError({
      status: response.status,
      code: parsed.data.code,
      message: parsed.data.message,
      origin: 'daemon',
    });
  }
  return new ClientProtocolError({
    status: response.status,
    code: 'MALFORMED_RESPONSE',
    message: 'protocol response did not match the expected error envelope',
  });
};

const parseResponse = <T>(response: ClientProtocolTransportResponse, schema: z.ZodType<T>): T => {
  if (response.status < 200 || response.status >= 300) {
    throw parseProtocolError(response);
  }
  const parsed = schema.safeParse(response.body);
  if (!parsed.success) {
    throw new ClientProtocolError({
      status: response.status,
      code: 'MALFORMED_RESPONSE',
      message: 'protocol response did not match the expected success envelope',
    });
  }
  return parsed.data;
};

export interface ClientProtocolClient {
  readonly liveness: () => Promise<Liveness>;
  readonly capabilities: () => Promise<Capabilities>;
  readonly describe: (operationId: z.infer<typeof OperationIdSchema>) => Promise<DescribeResult>;
  readonly invoke: (request: InvocationRequest) => Promise<InvocationResult>;
  readonly query: (request: QueryRequest) => Promise<QueryResult>;
  readonly recover: (request: RecoveryRequest) => Promise<RecoveryResult>;
  readonly wait: (request: WaitRequest) => Promise<WaitResult>;
  readonly ceremony: (request: CeremonyRequest) => Promise<CeremonyResult>;
}

export const createClientProtocolClient = (input: {
  readonly protocolMajor: number;
  readonly transport: ClientProtocolTransport;
}): ClientProtocolClient => ({
  liveness: async () =>
    parseResponse(
      await input.transport.request({
        kind: 'liveness',
        protocolMajor: input.protocolMajor,
      }),
      LivenessSchema,
    ),
  capabilities: async () =>
    parseResponse(
      await input.transport.request({
        kind: 'capabilities',
        protocolMajor: input.protocolMajor,
      }),
      CapabilitiesSchema,
    ),
  describe: async (operationId) =>
    parseResponse(
      await input.transport.request({
        kind: 'describe',
        protocolMajor: input.protocolMajor,
        operationId,
      }),
      DescribeResultSchema,
    ),
  invoke: async (invocation) =>
    parseResponse(
      await input.transport.request({
        kind: 'invoke',
        protocolMajor: input.protocolMajor,
        invocation,
      }),
      InvocationResultSchema,
    ),
  query: async (query) =>
    parseResponse(
      await input.transport.request({
        kind: 'query',
        protocolMajor: input.protocolMajor,
        query,
      }),
      InvocationResultSchema,
    ),
  recover: async (recovery) =>
    parseResponse(
      await input.transport.request({
        kind: 'recover',
        protocolMajor: input.protocolMajor,
        recovery,
      }),
      RecoveryResultSchema,
    ),
  wait: async (wait) =>
    parseResponse(
      await input.transport.request({
        kind: 'wait',
        protocolMajor: input.protocolMajor,
        wait,
      }),
      WaitResultSchema,
    ),
  ceremony: async (ceremony) =>
    parseResponse(
      await input.transport.request({
        kind: 'ceremony',
        protocolMajor: input.protocolMajor,
        ceremony,
      }),
      CeremonyResultSchema,
    ),
});

const credentialEncoding = 'base64url';

export const createClientProtocolAuthorizationHeader = (
  credential: ClientProtocolCredential,
): string => {
  const parsed = ClientProtocolCredentialSchema.parse(credential);
  return `Stendar ${CLIENT_PROTOCOL_CREDENTIAL_REVISION}.${Buffer.from(
    JSON.stringify(parsed),
  ).toString(credentialEncoding)}`;
};

export const parseClientProtocolAuthorizationHeader = (
  header: string,
): ClientProtocolCredential => {
  const match = /^Stendar ([0-9]+)\.([A-Za-z0-9_-]+)$/u.exec(header);
  if (match === null || Number(match[1]) !== CLIENT_PROTOCOL_CREDENTIAL_REVISION) {
    throw new ClientProtocolError({
      status: 400,
      code: 'MALFORMED_FRAME',
      message: 'authentication framing is malformed',
    });
  }
  try {
    return ClientProtocolCredentialSchema.parse(
      JSON.parse(Buffer.from(match[2]!, credentialEncoding).toString('utf8')) as unknown,
    );
  } catch {
    throw new ClientProtocolError({
      status: 400,
      code: 'MALFORMED_FRAME',
      message: 'authentication framing is malformed',
    });
  }
};

const authorizationHeader = (
  message: ClientProtocolRequest,
  credential: ClientProtocolCredential | undefined,
): string | undefined => {
  if (message.kind === 'liveness') return undefined;
  if (credential === undefined) {
    if (message.kind === 'ceremony') return undefined;
    throw new ClientProtocolError({
      status: 401,
      code: 'AUTHENTICATION_REQUIRED',
      message: 'authentication is required',
    });
  }
  return createClientProtocolAuthorizationHeader(credential);
};

const encodeMessage = (
  message: ClientProtocolRequest,
): {
  readonly path: string;
  readonly method: 'GET' | 'POST';
  readonly body: unknown;
} => {
  switch (message.kind) {
    case 'liveness':
      return { path: '/stendar/v1/live', method: 'GET', body: undefined };
    case 'capabilities':
      return { path: '/stendar/v1/capabilities', method: 'POST', body: {} };
    case 'describe':
      return {
        path: `/stendar/v1/operations/${encodeURIComponent(message.operationId)}`,
        method: 'POST',
        body: {},
      };
    case 'invoke':
      return { path: '/stendar/v1/invocations', method: 'POST', body: message.invocation };
    case 'query':
      return { path: '/stendar/v1/queries', method: 'POST', body: message.query };
    case 'recover':
      return { path: '/stendar/v1/recoveries', method: 'POST', body: message.recovery };
    case 'wait':
      return { path: '/stendar/v1/waits', method: 'POST', body: message.wait };
    case 'ceremony':
      return { path: '/stendar/v1/ceremonies', method: 'POST', body: message.ceremony };
  }
};

const encodeRequest = (
  message: ClientProtocolRequest,
  credential: ClientProtocolCredential | undefined,
): Buffer => {
  const encoded = encodeMessage(message);
  const bytes =
    encoded.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(encoded.body));
  const header = authorizationHeader(message, credential);
  const authenticationHeaders = header === undefined ? [] : [`Authorization: ${header}`];
  return Buffer.from(
    [
      `${encoded.method} ${encoded.path} HTTP/1.1`,
      'Host: stendar.localhost',
      ...authenticationHeaders,
      'Content-Type: application/json',
      `Content-Length: ${bytes.byteLength}`,
      `Stendar-Protocol-Major: ${message.protocolMajor}`,
      'Connection: close',
      '',
      bytes.toString(),
    ].join('\r\n'),
  );
};

const parseHttpResponse = (bytes: Buffer): ClientProtocolTransportResponse => {
  const separator = bytes.indexOf('\r\n\r\n');
  if (separator < 0) {
    throw new ClientProtocolError({
      status: 0,
      code: 'MALFORMED_RESPONSE',
      message: 'protocol response did not contain HTTP framing',
    });
  }
  const headerLines = bytes.subarray(0, separator).toString('utf8').split('\r\n');
  const statusMatch = /^HTTP\/1\.1 ([0-9]{3}) /u.exec(headerLines[0] ?? '');
  if (statusMatch === null) {
    throw new ClientProtocolError({
      status: 0,
      code: 'MALFORMED_RESPONSE',
      message: 'protocol response status framing is malformed',
    });
  }
  try {
    return {
      status: Number(statusMatch[1]),
      body: JSON.parse(bytes.subarray(separator + 4).toString('utf8')) as unknown,
    };
  } catch {
    throw new ClientProtocolError({
      status: Number(statusMatch[1]),
      code: 'MALFORMED_RESPONSE',
      message: 'protocol response body is not valid JSON',
    });
  }
};

const fingerprintPeer = (peer: PeerCertificate): string => {
  if (peer.raw === undefined) {
    throw new Error('TLS peer did not present a certificate');
  }
  return createHash('sha256')
    .update(new X509Certificate(peer.raw).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
};

const receiveResponse = (socket: TLSSocket): Promise<ClientProtocolTransportResponse> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.once('error', reject);
    socket.once('end', () => {
      try {
        resolve(parseHttpResponse(Buffer.concat(chunks)));
      } catch (cause) {
        reject(cause);
      }
    });
  });

const signalAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

const abortedRequest = (cause?: unknown): Error => {
  const error = new Error(
    'client protocol request aborted',
    cause === undefined ? undefined : { cause },
  );
  error.name = 'AbortError';
  return error;
};

export const createPinnedLocalIpcClientProtocolTransport = (input: {
  readonly socketPath: string;
  readonly credential?: ClientProtocolCredential;
  readonly trustRecordReader: TrustRecordReaderResource;
  readonly serverName?: string;
  readonly signal?: AbortSignal;
}): ClientProtocolTransport => ({
  request: async (message) => {
    if (signalAborted(input.signal)) throw abortedRequest(input.signal?.reason);
    let record;
    try {
      record = await (input.signal
        ? Effect.runPromise(input.trustRecordReader.read(), { signal: input.signal })
        : Effect.runPromise(input.trustRecordReader.read()));
    } catch (cause) {
      if (signalAborted(input.signal)) throw abortedRequest(input.signal?.reason ?? cause);
      throw new ClientProtocolError({
        status: 0,
        code: 'INSTALLATION_TRUST_UNAVAILABLE',
        message: 'installation trust record is unavailable',
        cause,
      });
    }
    return new Promise<ClientProtocolTransportResponse>((resolve, reject) => {
      if (signalAborted(input.signal)) {
        reject(abortedRequest(input.signal?.reason));
        return;
      }
      const raw = connectNet(input.socketPath);
      const socket = connectTls({
        socket: raw,
        servername: input.serverName ?? 'stendar.localhost',
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
        rejectUnauthorized: false,
      });
      let settled = false;
      let phase: ExchangePhase = 'connecting';
      const onAbort = (): void => {
        fail(abortedRequest(input.signal?.reason));
      };
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        stopping?.[Symbol.dispose]();
        action();
      };
      const fail = (cause: unknown): void => {
        finish(() => {
          socket.destroy();
          raw.destroy();
          reject(cause);
        });
      };
      const stopping =
        input.signal === undefined ? undefined : addAbortListener(input.signal, onAbort);
      if (signalAborted(input.signal)) {
        onAbort();
        return;
      }
      const lost = (cause: unknown): void => {
        fail(transportFailure(phase, cause));
      };
      raw.once('connect', () => {
        if (phase === 'connecting') phase = 'handshaking';
      });
      raw.once('error', lost);
      socket.once('error', lost);
      const unsent = (
        reason: ClientProtocolTransportNotSent['reason'],
        cause: unknown,
      ): ClientProtocolError | ClientProtocolTransportNotSent =>
        cause instanceof ClientProtocolError
          ? cause
          : new ClientProtocolTransportNotSent({ reason, cause });
      const pinnedPeer = (): boolean =>
        socket.getProtocol() === 'TLSv1.3' &&
        socket.alpnProtocol === CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL &&
        fingerprintPeer(socket.getPeerCertificate(true)) === record.publicKeyFingerprint;
      socket.once('secureConnect', () => {
        let request: Buffer;
        try {
          if (!pinnedPeer()) {
            fail(
              new ClientProtocolError({
                status: 0,
                code: 'INSTALLATION_IDENTITY_MISMATCH',
                message: 'installation certificate does not match the trust record',
              }),
            );
            return;
          }
        } catch (cause) {
          fail(unsent('tls', cause));
          return;
        }
        try {
          request = encodeRequest(message, input.credential);
        } catch (cause) {
          fail(unsent('request_invalid', cause));
          return;
        }
        phase = 'sent';
        socket.write(request);
      });
      void receiveResponse(socket).then(
        (response) => finish(() => resolve(response)),
        (cause) => {
          if (phase !== 'sent' && cause instanceof Error) {
            fail(
              new ClientProtocolError({
                status: 0,
                code: 'INSTALLATION_IDENTITY_MISMATCH',
                message: 'installation TLS connection was rejected before protocol data',
                cause,
              }),
            );
            return;
          }
          fail(cause);
        },
      );
    });
  },
});

export type StateChange<Value, Unknown> =
  | { readonly kind: 'succeeded'; readonly value: Value }
  | { readonly kind: 'refused'; readonly refusal: ClientProtocolError }
  | {
      readonly kind: 'outcome-unknown';
      readonly unknown: Unknown;
      readonly requestId: string | undefined;
    };

export interface StateChangeBranches<Value, Unknown, Result> {
  readonly succeeded: (value: Value) => Result;
  readonly refused: (refusal: ClientProtocolError) => Result;
  readonly outcomeUnknown: (unknown: Unknown, requestId: string | undefined) => Result;
}

export const matchStateChange = <Value, Unknown, Result>(
  change: StateChange<Value, Unknown>,
  branches: StateChangeBranches<Value, Unknown, Result>,
): Result => {
  switch (change.kind) {
    case 'succeeded':
      return branches.succeeded(change.value);
    case 'refused':
      return branches.refused(change.refusal);
    case 'outcome-unknown':
      return branches.outcomeUnknown(change.unknown, change.requestId);
    default:
      return change satisfies never;
  }
};

export interface StateChangeSettlement<Unknown> {
  readonly unknownOf: (cause: unknown) => Unknown | undefined;
  readonly requestId: () => string | undefined;
}

export const readSettlement: StateChangeSettlement<never> = {
  unknownOf: () => undefined,
  requestId: () => undefined,
};

export const settleStateChange = async <Value, Unknown>(
  attempt: () => Promise<Value>,
  answer: StateChangeSettlement<Unknown>,
): Promise<StateChange<Value, Unknown>> => {
  try {
    return { kind: 'succeeded', value: await attempt() };
  } catch (cause) {
    const unknown = answer.unknownOf(cause);
    if (unknown !== undefined) {
      return { kind: 'outcome-unknown', unknown, requestId: answer.requestId() };
    }
    if (
      cause instanceof ClientProtocolError &&
      classifyClientProtocolFailure(cause) === 'refused'
    ) {
      return { kind: 'refused', refusal: cause };
    }
    throw cause;
  }
};
