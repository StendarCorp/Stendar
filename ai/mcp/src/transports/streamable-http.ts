import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import {
  createMcpHandler,
  localhostAllowedHostnames,
  validateHostHeader,
  validateOriginHeader,
} from '@modelcontextprotocol/server';
import { AGENT_REMOTE_MCP_PATH } from '@stendar/control/lifecycle';
import type { SecondLock, SecondLockCheck } from '../second-lock.js';
import { createMCPServer, type MCPServerConfig } from '../server.js';
import { DEFAULT_MAX_TOOL_INPUT_ELEMENTS, type MaxToolInputElements } from '../tool-input-limit.js';

export const MCP_HTTP_PATH = AGENT_REMOTE_MCP_PATH;
export const MAXIMUM_BODY_BYTES = 1_048_576;
export { DEFAULT_MAX_TOOL_INPUT_ELEMENTS };
export const MAXIMUM_CONCURRENT_REQUESTS = 16;
export const MAXIMUM_SUBSCRIPTION_STREAMS = 4;
export const FAILURE_LIMIT = 10;
export const FAILURE_WINDOW_MS = 60_000;
export const LOCKOUT_MS = 60_000;

export type BearerCheck = 'accepted' | 'denied';

export type HttpRefusal =
  | 'host'
  | 'origin'
  | 'throttled'
  | 'path'
  | 'unauthorized'
  | 'second_lock'
  | 'second_lock_unavailable'
  | 'too_large'
  | 'checking'
  | 'incomplete'
  | 'busy';

export interface HttpEndpointOptions {
  readonly serverConfig: Omit<MCPServerConfig, 'maxToolInputElements'>;
  readonly maxToolInputElements?: MaxToolInputElements;
  readonly checkBearer: (token: string | undefined) => Promise<BearerCheck>;
  readonly secondLock?: SecondLock;
  readonly listeningPort: () => number | undefined;
  readonly allowedHosts: readonly string[];
  readonly allowedOrigins: readonly string[];
  readonly now?: () => number;
  readonly onRefused?: (refusal: HttpRefusal) => void;
  readonly onError?: (error: unknown) => void;
}

export interface HttpEndpoint {
  readonly handle: (request: IncomingMessage, response: ServerResponse) => void;
  readonly close: () => Promise<void>;
}

type AccessCheck = 'accepted' | 'unauthorized' | 'second_lock' | 'second_lock_unavailable';

const secondLockOutcome = (check: SecondLockCheck): AccessCheck => {
  switch (check) {
    case 'accepted':
      return 'accepted';
    case 'denied':
      return 'second_lock';
    case 'unavailable':
      return 'second_lock_unavailable';
    default:
      return check satisfies never;
  }
};

const BEARER_PREFIX = 'bearer ';
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(localhostAllowedHostnames());

const bearerToken = (headers: IncomingHttpHeaders): string | undefined => {
  const value = headers.authorization;
  if (value === undefined || !value.toLowerCase().startsWith(BEARER_PREFIX)) return undefined;
  const token = value.slice(BEARER_PREFIX.length).trim();
  return token.length === 0 ? undefined : token;
};

const hostAllowed = (
  hostHeader: string | undefined,
  allowedHostnames: readonly string[],
  listeningPort: number | undefined,
): boolean => {
  const validated = validateHostHeader(hostHeader, [...LOOPBACK_HOSTNAMES, ...allowedHostnames]);
  if (!validated.ok) return false;
  if (!LOOPBACK_HOSTNAMES.has(validated.hostname)) return true;
  const port = new URL(`http://${hostHeader ?? ''}`).port;
  return port === '' ? listeningPort === 80 : Number(port) === listeningPort;
};

const failureThrottle = (now: () => number) => {
  let failures: number[] = [];
  let lockedUntil = 0;
  let checking = 0;
  const recent = (at: number) => failures.filter((time) => at - time < FAILURE_WINDOW_MS);
  return {
    locked: (): boolean => now() < lockedUntil,
    admits: (): boolean => recent(now()).length + checking < FAILURE_LIMIT,
    begin: (): void => {
      checking += 1;
    },
    end: (): void => {
      checking -= 1;
    },
    fail: (): void => {
      const at = now();
      failures = [...recent(at), at];
      if (failures.length >= FAILURE_LIMIT) {
        lockedUntil = at + LOCKOUT_MS;
        failures = [];
      }
    },
  };
};

const writeRefusal = (
  response: ServerResponse,
  status: number,
  headers: Record<string, string> = {},
): void => {
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    connection: 'close',
    ...headers,
  });
  response.end(`${String(status)}\n`);
};

type BoundedBody = Buffer | 'too_large' | 'closed';

const readBoundedBody = (request: IncomingMessage): Promise<BoundedBody> =>
  new Promise((resolve) => {
    if (request.destroyed) {
      resolve('closed');
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const settle = (outcome: BoundedBody) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAXIMUM_BODY_BYTES) {
        request.off('data', onData);
        request.pause();
        settle('too_large');
        return;
      }
      chunks.push(chunk);
    };
    request.on('data', onData);
    request.once('end', () => {
      settle(Buffer.concat(chunks));
    });
    request.once('close', () => {
      settle('closed');
    });
    request.once('error', () => {
      settle('closed');
    });
  });

const webHeaders = (headers: IncomingHttpHeaders, consumed: ReadonlySet<string>): Headers => {
  const result = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || consumed.has(name)) continue;
    for (const entry of Array.isArray(value) ? value : [value]) result.append(name, entry);
  }
  return result;
};

const drainedOrClosed = (response: ServerResponse): Promise<void> =>
  new Promise((resolve) => {
    if (response.destroyed) {
      resolve();
      return;
    }
    const done = () => {
      response.off('drain', done);
      response.off('close', done);
      resolve();
    };
    response.on('drain', done);
    response.on('close', done);
  });

const sendWebResponse = async (
  web: Response,
  response: ServerResponse,
  onError: (error: unknown) => void,
): Promise<void> => {
  const headers: Record<string, string> = {};
  web.headers.forEach((value, name) => {
    headers[name] = value;
  });
  response.writeHead(web.status, headers);
  if (web.body === null) {
    response.end();
    return;
  }
  const reader = web.body.getReader();
  const cancel = () => {
    reader.cancel().catch(onError);
  };
  response.once('close', cancel);
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!response.write(chunk.value)) await drainedOrClosed(response);
      if (response.destroyed) return;
    }
    response.end();
  } finally {
    response.off('close', cancel);
  }
};

export function createHttpEndpoint(options: HttpEndpointOptions): HttpEndpoint {
  const now = options.now ?? Date.now;
  const throttle = failureThrottle(now);
  const maxToolInputElements = options.maxToolInputElements ?? DEFAULT_MAX_TOOL_INPUT_ELEMENTS;
  const handler = createMcpHandler(
    () => createMCPServer({ ...options.serverConfig, maxToolInputElements }),
    {
      maxSubscriptions: MAXIMUM_SUBSCRIPTION_STREAMS,
      ...(options.onError === undefined ? {} : { onerror: options.onError }),
    },
  );
  let inFlight = 0;
  const reportError = (error: unknown) => {
    options.onError?.(error);
  };

  const secondLock = options.secondLock;
  const consumedHeaders: ReadonlySet<string> = new Set([
    'authorization',
    ...(secondLock?.consumedHeaders ?? []),
  ]);

  const accessCheck = async (headers: IncomingHttpHeaders): Promise<AccessCheck> => {
    if ((await options.checkBearer(bearerToken(headers))) !== 'accepted') return 'unauthorized';
    if (secondLock === undefined) return 'accepted';
    return secondLockOutcome(await secondLock.check(headers));
  };

  const refuse = (
    response: ServerResponse,
    refusal: HttpRefusal,
    status: number,
    headers?: Record<string, string>,
  ) => {
    options.onRefused?.(refusal);
    writeRefusal(response, status, headers);
  };

  const serve = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const disconnected = new AbortController();
    response.once('close', () => {
      disconnected.abort();
    });
    if (!hostAllowed(request.headers.host, options.allowedHosts, options.listeningPort())) {
      refuse(response, 'host', 403);
      return;
    }
    if (!validateOriginHeader(request.headers.origin, [...options.allowedOrigins]).ok) {
      refuse(response, 'origin', 403);
      return;
    }
    if (throttle.locked()) {
      refuse(response, 'throttled', 429, { 'retry-after': String(LOCKOUT_MS / 1000) });
      return;
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== MCP_HTTP_PATH) {
      refuse(response, 'path', 404);
      return;
    }
    if (!throttle.admits()) {
      refuse(response, 'checking', 503, { 'retry-after': '1' });
      return;
    }
    throttle.begin();
    let check: AccessCheck;
    try {
      check = await accessCheck(request.headers);
    } finally {
      throttle.end();
    }
    if (check === 'second_lock_unavailable') {
      refuse(response, check, 503, {
        'retry-after': String(secondLock?.retryAfterSeconds ?? 1),
      });
      return;
    }
    if (check !== 'accepted') {
      throttle.fail();
      refuse(response, check, 401, { 'www-authenticate': 'Bearer' });
      return;
    }
    if (disconnected.signal.aborted) return;
    const declaredLength = Number(request.headers['content-length'] ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > MAXIMUM_BODY_BYTES) {
      refuse(response, 'too_large', 413);
      return;
    }
    if (inFlight >= MAXIMUM_CONCURRENT_REQUESTS) {
      refuse(response, 'busy', 503, { 'retry-after': '1' });
      return;
    }
    inFlight += 1;
    try {
      const method = request.method ?? 'GET';
      const body =
        method === 'GET' || method === 'HEAD' ? undefined : await readBoundedBody(request);
      if (body === 'closed') {
        refuse(response, 'incomplete', 400);
        return;
      }
      if (body === 'too_large') {
        refuse(response, 'too_large', 413);
        return;
      }
      const web = await handler.fetch(
        new Request(url, {
          method,
          headers: webHeaders(request.headers, consumedHeaders),
          ...(body === undefined ? {} : { body: new Uint8Array(body) }),
          signal: disconnected.signal,
        }),
      );
      await sendWebResponse(web, response, reportError);
    } finally {
      inFlight -= 1;
    }
  };

  return {
    handle: (request, response) => {
      serve(request, response).catch((error: unknown) => {
        reportError(error);
        if (response.headersSent) response.destroy();
        else writeRefusal(response, 500);
      });
    },
    close: () => handler.close(),
  };
}
