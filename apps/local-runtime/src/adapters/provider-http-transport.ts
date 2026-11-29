import { lookup } from 'node:dns/promises';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { ExecutionPosture } from '@stendar/control/contracts';
import { isWebPushServiceHost } from '@stendar/control/contracts/paired-phone';
import {
  PROVIDER_RESPONSE_MAXIMUM_BYTES,
  providerRequestHost,
  providerRequestTarget,
  type ProviderHttpMethod,
  type ProviderHttpRequest,
  type ProviderHttpResponse,
  type ProviderHttpTransport,
  type ProviderRequestDestination,
  type ProtectedBearerEntry,
  type ProtectedBearerReadPort,
  type ProtectedHandlePurpose,
  ProviderTransportNotSent,
  ProviderTransportUncertain,
} from '@stendar/control/resources';
import { Effect } from 'effect';

export interface ProviderBearerHeader {
  readonly slot: string;
  readonly name: string;
}

export interface ProviderHostRule {
  readonly connectorId: string;
  readonly rail: ExecutionPosture;
  readonly host: string;
  readonly pathPrefix: string;
  readonly role: string;
  readonly credentials: 'allowed' | 'forbidden';
  readonly maximumResponseBytes?: number;
  readonly bearerHeaders: ReadonlyArray<ProviderBearerHeader>;
}

export interface ProviderTransportDiagnostic {
  readonly host: string;
  readonly method: ProviderHttpMethod;
  readonly pathTemplate: string;
  readonly status: number | null;
  readonly outcome:
    | 'response'
    | ProviderTransportNotSent['reason']
    | ProviderTransportUncertain['reason'];
  readonly latencyMilliseconds: number;
}

export interface ResolvedProviderAddress {
  readonly address: string;
  readonly port: number;
}

const PROVIDER_HTTPS_PORT = 443;
const WEB_PUSH_RESPONSE_MAXIMUM_BYTES = 16_384;
const TELEGRAM_PATH_SAFE_BOT_TOKEN = /^[0-9]+:[A-Za-z0-9_-]+$/u;
const DEFAULT_RESPONSE_HEADER_ALLOWLIST = ['content-type', 'date', 'retry-after'] as const;
const CONNECTION_LOSS_CODES = new Set(['ECONNRESET', 'EPIPE']);
const PRINTABLE_REQUEST_PATH = /^\/[!-~]*$/u;
const QUERY_OR_FRAGMENT_MARKER = /[?#]/u;

type ProviderTransportFailure = ProviderTransportNotSent | ProviderTransportUncertain;
type ExchangePhase = 'connecting' | 'handshaking' | 'sent';

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

const exchangeFailure = (input: {
  readonly host: string;
  readonly phase: ExchangePhase;
  readonly cause:
    | { readonly kind: 'deadline' }
    | { readonly kind: 'error'; readonly code: string | undefined };
}): ProviderTransportFailure => {
  const { host, phase, cause } = input;
  if (phase === 'sent') {
    if (cause.kind === 'deadline') {
      return new ProviderTransportUncertain({ reason: 'timeout', host });
    }
    return new ProviderTransportUncertain({
      reason: cause.code?.startsWith('HPE_') === true ? 'response_invalid' : 'reset',
      host,
    });
  }
  return new ProviderTransportNotSent({
    reason:
      phase === 'handshaking' &&
      cause.kind === 'error' &&
      !CONNECTION_LOSS_CODES.has(cause.code ?? '')
        ? 'tls'
        : 'connect',
    host,
  });
};

const isValidHeader = ([name, value]: readonly [string, string]): boolean => {
  try {
    validateHeaderName(name);
    validateHeaderValue(name, value);
    return true;
  } catch {
    return false;
  }
};

const isValidRequestShape = (request: ProviderHttpRequest): boolean =>
  PRINTABLE_REQUEST_PATH.test(request.path) &&
  !QUERY_OR_FRAGMENT_MARKER.test(request.path) &&
  Number.isSafeInteger(request.timeoutMilliseconds) &&
  request.timeoutMilliseconds > 0 &&
  Object.entries(request.headers).every(isValidHeader);

const isReservedInvalidHost = (host: string): boolean =>
  `.${host.toLowerCase().replace(/\.$/u, '')}`.endsWith('.invalid');

const hasHeader = (request: ProviderHttpRequest, header: string): boolean =>
  Object.keys(request.headers).some((name) => name.toLowerCase() === header.toLowerCase());

const hasAuthorizationHeader = (request: ProviderHttpRequest): boolean =>
  hasHeader(request, 'authorization');

type MatchingRules = readonly [ProviderHostRule, ...ProviderHostRule[]];

const nonEmptyRules = (rules: ReadonlyArray<ProviderHostRule>): MatchingRules | null => {
  const [first, ...rest] = rules;
  return first === undefined ? null : [first, ...rest];
};

const isCredentialHost = (rule: ProviderHostRule): boolean =>
  rule.role === 'brokerage' && rule.credentials === 'allowed';

const carriesBearer = (rule: ProviderHostRule): boolean =>
  isCredentialHost(rule) && rule.bearerHeaders.length > 0;

type Admission =
  | { readonly kind: 'refused'; readonly reason: ProviderTransportNotSent['reason'] }
  | { readonly kind: 'admitted'; readonly matching: MatchingRules }
  | {
      readonly kind: 'admitted_bearer';
      readonly matching: MatchingRules;
      readonly handle: string;
      readonly bearerRules: MatchingRules;
    }
  | { readonly kind: 'admitted_telegram'; readonly handle: string }
  | { readonly kind: 'admitted_web_push' };

const refused = (reason: ProviderTransportNotSent['reason']): Admission => ({
  kind: 'refused',
  reason,
});

const systemResolveHost = (host: string): Effect.Effect<ResolvedProviderAddress, Error> =>
  Effect.tryPromise({
    try: () => lookup(host),
    catch: (cause) =>
      cause instanceof Error ? cause : new Error('host resolution failed', { cause }),
  }).pipe(Effect.map(({ address }) => ({ address, port: PROVIDER_HTTPS_PORT })));

export const makeProviderHttpTransport = (input: {
  readonly hostRules: ReadonlyArray<ProviderHostRule>;
  readonly bearerReader?: ProtectedBearerReadPort;
  readonly resolveHost?: (host: string) => Effect.Effect<ResolvedProviderAddress, Error>;
  readonly trustRoots?: ReadonlyArray<string>;
  readonly responseHeaderAllowlist?: ReadonlyArray<string>;
  readonly maximumResponseBytes?: number;
  readonly onDiagnostic?: (diagnostic: ProviderTransportDiagnostic) => void;
}): ProviderHttpTransport => {
  const resolveHost = input.resolveHost ?? systemResolveHost;
  const maximumResponseBytes = input.maximumResponseBytes ?? PROVIDER_RESPONSE_MAXIMUM_BYTES;
  const responseHeaderAllowlist = (
    input.responseHeaderAllowlist ?? DEFAULT_RESPONSE_HEADER_ALLOWLIST
  ).map((name) => name.toLowerCase());

  const exchange = (
    request: ProviderHttpRequest,
    host: string,
    address: ResolvedProviderAddress,
    timeoutMilliseconds: number,
    responseBound: number,
    observeStatus: (status: number) => void,
  ) =>
    Effect.callback<ProviderHttpResponse, ProviderTransportFailure>((resume) => {
      let phase: ExchangePhase = 'connecting';
      let settled = false;
      const headers = Object.fromEntries([
        ...Object.entries(request.headers).filter(([name]) => name.toLowerCase() !== 'host'),
        ['host', host],
      ]);
      const release = () => {
        settled = true;
        clearTimeout(deadline);
        outgoing.destroy();
      };
      const settle = (result: Effect.Effect<ProviderHttpResponse, ProviderTransportFailure>) => {
        if (settled) {
          return;
        }
        release();
        resume(result);
      };
      const fail = (failure: ProviderTransportFailure) => settle(Effect.fail(failure));
      const outgoing = httpsRequest(
        {
          host: address.address,
          port: address.port,
          servername: host,
          method: request.method,
          path: providerRequestTarget(request),
          headers,
          agent: false,
          rejectUnauthorized: true,
          ...(input.trustRoots === undefined ? {} : { ca: [...input.trustRoots] }),
        },
        (incoming) => {
          const uncertain = (reason: ProviderTransportUncertain['reason']) =>
            fail(new ProviderTransportUncertain({ reason, host }));
          incoming.on('error', () => uncertain('reset'));
          incoming.on('close', () => uncertain('reset'));
          const status = incoming.statusCode ?? 0;
          observeStatus(status);
          if (status >= 300 && status < 400) {
            uncertain('redirect_refused');
            return;
          }
          const chunks: Buffer[] = [];
          let received = 0;
          incoming.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (received > responseBound) {
              uncertain('response_too_large');
              return;
            }
            chunks.push(chunk);
          });
          incoming.on('end', () => {
            let body: string;
            try {
              body = strictUtf8.decode(Buffer.concat(chunks));
            } catch {
              uncertain('response_invalid');
              return;
            }
            const responseHeaders: Record<string, string> = {};
            for (const name of responseHeaderAllowlist) {
              const value = incoming.headers[name];
              if (value !== undefined) {
                responseHeaders[name] = Array.isArray(value) ? value.join(', ') : value;
              }
            }
            settle(Effect.succeed({ status, headers: responseHeaders, body }));
          });
        },
      );
      const deadline = setTimeout(() => {
        fail(exchangeFailure({ host, phase, cause: { kind: 'deadline' } }));
      }, timeoutMilliseconds);
      outgoing.on('socket', (socket) => {
        socket.once('connect', () => {
          phase = 'handshaking';
        });
        socket.once('secureConnect', () => {
          phase = 'sent';
        });
      });
      outgoing.on('error', (error: NodeJS.ErrnoException) => {
        fail(
          exchangeFailure({
            host,
            phase,
            cause: { kind: 'error', code: error.code },
          }),
        );
      });
      outgoing.end(request.body ?? undefined);
      return Effect.sync(release);
    });

  const railAdmission = (
    request: ProviderHttpRequest,
    destination: Extract<ProviderRequestDestination, { readonly kind: 'connector_rail' }>,
  ): Admission => {
    if (destination.rail === 'verification_fixture') {
      return refused('rail_not_allowed');
    }
    if (!isValidRequestShape(request)) {
      return refused('request_invalid');
    }
    if (isReservedInvalidHost(destination.host)) {
      return refused('host_not_allowed');
    }
    const matching = nonEmptyRules(
      input.hostRules.filter(
        (rule) =>
          rule.rail === destination.rail &&
          rule.host === destination.host &&
          request.path.startsWith(rule.pathPrefix),
      ),
    );
    if (matching === null) {
      return refused('host_not_allowed');
    }
    switch (request.credential.kind) {
      case 'none':
        return hasAuthorizationHeader(request)
          ? refused('request_invalid')
          : { kind: 'admitted', matching };
      case 'caller_signed':
        return matching.some(isCredentialHost)
          ? { kind: 'admitted', matching }
          : refused('credential_host_not_allowed');
      case 'opaque_bearer': {
        if (hasAuthorizationHeader(request)) {
          return refused('request_invalid');
        }
        const bearerRules = nonEmptyRules(matching.filter(carriesBearer));
        return bearerRules === null
          ? refused('credential_host_not_allowed')
          : {
              kind: 'admitted_bearer',
              matching,
              handle: request.credential.handle,
              bearerRules,
            };
      }
    }
  };

  const telegramAdmission = (request: ProviderHttpRequest): Admission => {
    if (!isValidRequestShape(request)) {
      return refused('request_invalid');
    }
    switch (request.credential.kind) {
      case 'none':
        return refused('request_invalid');
      case 'caller_signed':
        return refused('credential_host_not_allowed');
      case 'opaque_bearer':
        return hasAuthorizationHeader(request)
          ? refused('request_invalid')
          : { kind: 'admitted_telegram', handle: request.credential.handle };
    }
  };

  const webPushAdmission = (
    request: ProviderHttpRequest,
    destination: Extract<ProviderRequestDestination, { readonly kind: 'web_push' }>,
  ): Admission => {
    if (!isWebPushServiceHost(destination.host)) {
      return refused('host_not_allowed');
    }
    if (!isValidRequestShape(request) || request.method !== 'POST') {
      return refused('request_invalid');
    }
    switch (request.credential.kind) {
      case 'caller_signed':
        return hasAuthorizationHeader(request)
          ? { kind: 'admitted_web_push' }
          : refused('request_invalid');
      case 'none':
      case 'opaque_bearer':
        return refused('credential_host_not_allowed');
    }
  };

  const admission = (request: ProviderHttpRequest): Admission => {
    switch (request.destination.kind) {
      case 'connector_rail':
        return railAdmission(request, request.destination);
      case 'telegram':
        return telegramAdmission(request);
      case 'web_push':
        return webPushAdmission(request, request.destination);
    }
  };

  const responseBoundFor = ([first, ...rest]: MatchingRules): number =>
    rest.reduce(
      (chosen, rule) => (rule.pathPrefix.length > chosen.pathPrefix.length ? rule : chosen),
      first,
    ).maximumResponseBytes ?? maximumResponseBytes;

  const notSentFor = (request: ProviderHttpRequest, reason: ProviderTransportNotSent['reason']) =>
    new ProviderTransportNotSent({ reason, host: providerRequestHost(request.destination) });

  const readBoundBearer = (
    request: ProviderHttpRequest,
    credential: { readonly purpose: ProtectedHandlePurpose; readonly handle: string },
  ): Effect.Effect<ProtectedBearerEntry, ProviderTransportNotSent> =>
    input.bearerReader === undefined
      ? Effect.fail(notSentFor(request, 'credential_unavailable'))
      : input.bearerReader
          .readBearer(credential)
          .pipe(Effect.mapError(() => notSentFor(request, 'credential_unavailable')));

  const withBearer = (
    request: ProviderHttpRequest,
    handle: string,
    bearerRules: MatchingRules,
  ): Effect.Effect<ProviderHttpRequest, ProviderTransportNotSent> =>
    readBoundBearer(request, { purpose: 'provider-credential', handle }).pipe(
      Effect.flatMap(({ value, destination }) => {
        const header =
          destination.kind === 'connector_rail'
            ? bearerRules
                .filter(
                  (rule) =>
                    rule.connectorId === destination.connectorId && rule.rail === destination.rail,
                )
                .flatMap((rule) => rule.bearerHeaders)
                .find((bearerHeader) => bearerHeader.slot === destination.slot)
            : undefined;
        if (header === undefined) {
          return Effect.fail(notSentFor(request, 'credential_host_not_allowed'));
        }
        if (
          value.length === 0 ||
          hasHeader(request, header.name) ||
          !isValidHeader([header.name, value])
        ) {
          return Effect.fail(notSentFor(request, 'request_invalid'));
        }
        return Effect.succeed({
          ...request,
          headers: { ...request.headers, [header.name]: value },
        });
      }),
    );

  const withTelegramToken = (
    request: ProviderHttpRequest,
    handle: string,
  ): Effect.Effect<ProviderHttpRequest, ProviderTransportNotSent> =>
    readBoundBearer(request, { purpose: 'messaging-credential', handle }).pipe(
      Effect.flatMap(({ value, destination }) => {
        if (destination.kind !== 'telegram') {
          return Effect.fail(notSentFor(request, 'credential_host_not_allowed'));
        }
        return TELEGRAM_PATH_SAFE_BOT_TOKEN.test(value)
          ? Effect.succeed({ ...request, path: `/bot${value}${request.path}` })
          : Effect.fail(notSentFor(request, 'request_invalid'));
      }),
    );

  const resolveAndExchange = (
    request: ProviderHttpRequest,
    host: string,
    started: number,
    responseBound: number,
    observeStatus: (status: number) => void,
  ) =>
    resolveHost(host).pipe(
      Effect.mapError(() => new ProviderTransportNotSent({ reason: 'dns', host })),
      Effect.timeoutOrElse({
        duration: request.timeoutMilliseconds,
        orElse: () => Effect.fail(new ProviderTransportNotSent({ reason: 'connect', host })),
      }),
      Effect.flatMap((address) =>
        exchange(
          request,
          host,
          address,
          Math.max(0, request.timeoutMilliseconds - (performance.now() - started)),
          responseBound,
          observeStatus,
        ),
      ),
    );

  return {
    send: (request) =>
      Effect.suspend(() => {
        const started = performance.now();
        const host = providerRequestHost(request.destination);
        let observedStatus: number | null = null;
        const report = (status: number | null, outcome: ProviderTransportDiagnostic['outcome']) =>
          Effect.sync(() =>
            input.onDiagnostic?.({
              host,
              method: request.method,
              pathTemplate: request.pathTemplate,
              status,
              outcome,
              latencyMilliseconds: performance.now() - started,
            }),
          );
        const deliver = (sent: ProviderHttpRequest, responseBound: number) =>
          resolveAndExchange(sent, host, started, responseBound, (status) => {
            observedStatus = status;
          });
        const programFor = (
          admitted: Admission,
        ): Effect.Effect<ProviderHttpResponse, ProviderTransportFailure> => {
          switch (admitted.kind) {
            case 'refused':
              return Effect.fail(new ProviderTransportNotSent({ reason: admitted.reason, host }));
            case 'admitted':
              return deliver(request, responseBoundFor(admitted.matching));
            case 'admitted_bearer':
              return Effect.flatMap(
                withBearer(request, admitted.handle, admitted.bearerRules),
                (sent) => deliver(sent, responseBoundFor(admitted.matching)),
              );
            case 'admitted_telegram':
              return Effect.flatMap(withTelegramToken(request, admitted.handle), (sent) =>
                deliver(sent, maximumResponseBytes),
              );
            case 'admitted_web_push':
              return deliver(request, WEB_PUSH_RESPONSE_MAXIMUM_BYTES);
          }
        };
        return programFor(admission(request)).pipe(
          Effect.tap((response) => report(response.status, 'response')),
          Effect.tapError((failure) => report(observedStatus, failure.reason)),
        );
      }),
  };
};
