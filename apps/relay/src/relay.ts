import { STATUS_CODES, createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

import { ConsoleLogger, type Logger } from '@stendar/core';
import {
  RELAY_PATH,
  RELAY_REFUSAL_CLOSE_CODES,
  mailboxRoutingKey,
  parseRelayClientMessage,
  readRelayRoutingKey,
  registrationMailboxId,
  relayNoticeText,
  type MailboxId,
  type RelayNotice,
  type RelayRefusalCode,
  type RelayRegistration,
  type RelayRole,
  type RelayRoutingKeyReading,
} from '@stendar/relay-protocol';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';

import { admissionOf, type AdmissionCheck } from './admission.js';
import { systemClock, type RelayClock } from './clock.js';
import type { RelayConfig } from './config.js';
import { connectionLimits } from './connection-limits.js';
import { relayEdgePolicy } from './edge.js';
import { answerHealthCheck } from './health.js';
import { requestPathname, requestQuery, servePage } from './page.js';
import { refusedKeyLog } from './refused-keys.js';

export interface RunningRelay {
  readonly port: number;
  readonly stop: () => Promise<void>;
}

type Membership = { readonly role: RelayRole; readonly mailboxId: MailboxId };

type ConnectionState =
  | { readonly kind: 'awaiting-registration' }
  | { readonly kind: 'registering' }
  | ({ readonly kind: 'registered' } & Membership)
  | { readonly kind: 'ended' };

interface Connection {
  readonly socket: WebSocket;
  readonly routingKey: RelayRoutingKeyReading;
  state: ConnectionState;
  lastActivityAt: number;
  frameAllowance: number;
  frameAllowanceAt: number;
  cancelRegistrationDeadline: () => void;
  cancelIdleWatch: () => void;
}

type HttpRefusal = 400 | 403 | 404 | 429;

const KEEP_ALIVE_TIMEOUT_MILLISECONDS = 5_000;

const STRICT_TRANSPORT_SECURITY = 'max-age=63072000';

const peerRole = (role: RelayRole): RelayRole => (role === 'runtime' ? 'device' : 'runtime');

const frameBytes = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

export const relayLogger = (write: (level: string, payload: string) => void): Logger =>
  new ConsoleLogger({ service: 'stendar-relay' }, { write });

export const startRelay = async (options: {
  readonly config: RelayConfig;
  readonly logger: Logger;
  readonly clock?: RelayClock;
  readonly admissionCheck?: AdmissionCheck;
}): Promise<RunningRelay> => {
  const { config, logger } = options;
  const { limits } = config;
  const clock = options.clock ?? systemClock;
  const admit = admissionOf(config.admission, options.admissionCheck, logger);
  const admitEdge = relayEdgePolicy(config.edgeSecret);
  const mailboxes = new Map<MailboxId, Map<RelayRole, Connection>>();
  const connections = new Set<Connection>();
  const limiter = connectionLimits({ limits, trustedProxies: config.trustedProxies, clock });
  const refusedKeys = refusedKeyLog({ logger, clock });
  const refusedSockets = new WeakSet<Duplex>();

  const refuseSocket = (socket: Duplex, status: HttpRefusal): void => {
    refusedSockets.add(socket);
    socket.end(
      `HTTP/1.1 ${String(status)} ${STATUS_CODES[status] ?? ''}\r\nStrict-Transport-Security: ${STRICT_TRANSPORT_SECURITY}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      () => {
        socket.destroy();
      },
    );
  };

  const notify = (connection: Connection, notice: RelayNotice): void => {
    connection.socket.send(relayNoticeText(notice));
  };

  const touch = (connection: Connection): void => {
    connection.lastActivityAt = clock.now();
  };

  const leave = (connection: Connection, membership: Membership): void => {
    const members = mailboxes.get(membership.mailboxId);
    if (members?.get(membership.role) !== connection) return;
    members.delete(membership.role);
    const peer = members.get(peerRole(membership.role));
    if (peer === undefined) mailboxes.delete(membership.mailboxId);
    else notify(peer, { type: 'peer', peer: 'offline' });
  };

  const end = (connection: Connection): void => {
    const previous = connection.state;
    if (previous.kind === 'ended') return;
    connection.state = { kind: 'ended' };
    connection.cancelRegistrationDeadline();
    connection.cancelIdleWatch();
    if (previous.kind === 'registered') leave(connection, previous);
  };

  const refuse = (connection: Connection, code: RelayRefusalCode): void => {
    if (connection.state.kind === 'ended') return;
    notify(connection, { type: 'error', code });
    end(connection);
    connection.socket.close(RELAY_REFUSAL_CLOSE_CODES[code], code);
  };

  const join = (connection: Connection, registration: RelayRegistration): void => {
    const { role, mailboxId } = registration;
    if (role === 'device' && mailboxes.get(mailboxId)?.get('runtime') === undefined) {
      refuse(connection, 'MAILBOX_NOT_OPEN');
      return;
    }
    const members = mailboxes.get(mailboxId) ?? new Map<RelayRole, Connection>();
    mailboxes.set(mailboxId, members);
    const replaced = members.get(role);
    members.set(role, connection);
    connection.state = { kind: 'registered', role, mailboxId };
    connection.cancelRegistrationDeadline();
    if (replaced !== undefined) refuse(replaced, 'REPLACED');
    const peer = members.get(peerRole(role));
    notify(connection, { type: 'registered', peer: peer === undefined ? 'offline' : 'online' });
    if (peer !== undefined) notify(peer, { type: 'peer', peer: 'online' });
  };

  const settle = (
    connection: Connection,
    registration: RelayRegistration,
    verdict: 'admitted' | RelayRefusalCode,
  ): void => {
    if (connection.state.kind !== 'registering') return;
    if (verdict === 'admitted') join(connection, registration);
    else refuse(connection, verdict);
  };

  const namesMailbox = (reading: RelayRoutingKeyReading, mailboxId: MailboxId): boolean =>
    reading.kind === 'key' && reading.key === mailboxRoutingKey(mailboxId);

  const judge = async (
    connection: Connection,
    registration: RelayRegistration,
  ): Promise<'admitted' | RelayRefusalCode> => {
    if ((await registrationMailboxId(registration)) !== registration.mailboxId) {
      return 'MAILBOX_MISMATCH';
    }
    if (!namesMailbox(connection.routingKey, registration.mailboxId)) {
      if (connection.state.kind === 'registering') refusedKeys.record(connection.routingKey);
      return 'MAILBOX_MISMATCH';
    }
    if (registration.role === 'device') return 'admitted';
    return (await admit(registration.admission)) ? 'admitted' : 'ADMISSION_REFUSED';
  };

  const register = async (connection: Connection, text: string): Promise<void> => {
    const parsed = parseRelayClientMessage(text);
    if (parsed.kind === 'refusal') {
      refuse(connection, parsed.code);
      return;
    }
    connection.state = { kind: 'registering' };
    settle(connection, parsed.registration, await judge(connection, parsed.registration));
  };

  const fail = (connection: Connection): void => {
    if (connection.state.kind === 'ended') return;
    logger.error('relay registration failed');
    end(connection);
    connection.socket.close(1_011);
  };

  const withinFrameRate = (connection: Connection): boolean => {
    const now = clock.now();
    const perSecond = limits.maxFramesPerSecond;
    connection.frameAllowance = Math.min(
      perSecond,
      connection.frameAllowance + ((now - connection.frameAllowanceAt) * perSecond) / 1_000,
    );
    connection.frameAllowanceAt = now;
    if (connection.frameAllowance < 1) return false;
    connection.frameAllowance -= 1;
    return true;
  };

  const forward = (connection: Connection, membership: Membership, data: Buffer): void => {
    if (!withinFrameRate(connection)) {
      refuse(connection, 'RATE_LIMITED');
      return;
    }
    const peer = mailboxes.get(membership.mailboxId)?.get(peerRole(membership.role));
    if (peer !== undefined && peer.socket.bufferedAmount + data.length > limits.maxBufferedBytes) {
      end(peer);
      peer.socket.terminate();
    }
    if (peer === undefined || peer.state.kind === 'ended') {
      notify(connection, { type: 'error', code: 'PEER_OFFLINE' });
      return;
    }
    touch(peer);
    peer.socket.send(data, { binary: true });
  };

  const receive = (connection: Connection, data: RawData, isBinary: boolean): void => {
    const state = connection.state;
    switch (state.kind) {
      case 'awaiting-registration': {
        if (isBinary) refuse(connection, 'INVALID_MESSAGE');
        else
          register(connection, frameBytes(data).toString('utf8')).catch(() => {
            fail(connection);
          });
        return;
      }
      case 'registering': {
        refuse(connection, 'INVALID_MESSAGE');
        return;
      }
      case 'registered': {
        if (isBinary) forward(connection, state, frameBytes(data));
        else refuse(connection, 'INVALID_MESSAGE');
        return;
      }
      case 'ended': {
        return;
      }
    }
  };

  const watchIdle = (connection: Connection): void => {
    const remaining = connection.lastActivityAt + limits.idleTimeoutMilliseconds - clock.now();
    connection.cancelIdleWatch = clock.schedule(Math.max(remaining, 0), () => {
      if (clock.now() - connection.lastActivityAt >= limits.idleTimeoutMilliseconds) {
        refuse(connection, 'IDLE_TIMEOUT');
      } else {
        watchIdle(connection);
      }
    });
  };

  const webSockets = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    maxPayload: limits.maxFrameBytes,
    perMessageDeflate: false,
  });

  const accept = (socket: WebSocket, request: IncomingMessage): void => {
    const now = clock.now();
    const connection: Connection = {
      socket,
      routingKey: readRelayRoutingKey(requestQuery(request)),
      state: { kind: 'awaiting-registration' },
      lastActivityAt: now,
      frameAllowance: limits.maxFramesPerSecond,
      frameAllowanceAt: now,
      cancelRegistrationDeadline: () => {},
      cancelIdleWatch: () => {},
    };
    connection.cancelRegistrationDeadline = clock.schedule(
      limits.registrationTimeoutMilliseconds,
      () => {
        if (connection.state.kind !== 'registered') refuse(connection, 'REGISTRATION_TIMEOUT');
      },
    );
    watchIdle(connection);
    connections.add(connection);
    socket.binaryType = 'nodebuffer';
    socket.on('message', (data, isBinary) => {
      touch(connection);
      receive(connection, data, isBinary);
    });
    socket.on('ping', () => {
      touch(connection);
    });
    socket.on('error', () => {
      end(connection);
    });
    socket.on('close', () => {
      end(connection);
      connections.delete(connection);
    });
  };

  const admitRawRequest = (request: IncomingMessage, socket: Duplex): boolean => {
    socket.on('error', () => {
      socket.destroy();
    });
    if (refusedSockets.has(socket)) return false;
    if (admitEdge(request.headersDistinct)) return true;
    refuseSocket(socket, 403);
    return false;
  };

  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (!admitRawRequest(request, socket)) return;
    const pathname = requestPathname(request);
    if (pathname !== RELAY_PATH) {
      refuseSocket(socket, pathname === undefined ? 400 : 404);
      return;
    }
    if (!limiter.admitRequest(request, socket)) {
      refuseSocket(socket, 429);
      return;
    }
    webSockets.handleUpgrade(request, socket, head, accept);
  };

  const handleHttp = (
    request: IncomingMessage,
    response: ServerResponse,
    expectation?: 'continue' | 'unsupported',
  ): void => {
    if (refusedSockets.has(request.socket)) return;
    response.setHeader('Strict-Transport-Security', STRICT_TRANSPORT_SECURITY);
    if (answerHealthCheck(request, response)) return;
    if (!admitEdge(request.headersDistinct)) {
      response.writeHead(403, { Connection: 'close' }).end();
      return;
    }
    if (expectation === 'unsupported') {
      response.writeHead(417).end();
      return;
    }
    if (expectation === 'continue') response.writeContinue();
    if (!limiter.admitRequest(request, response)) {
      response.writeHead(429, { Connection: 'close' }).end();
      return;
    }
    void servePage(config.pageDirectory, request, response).catch(() => {
      logger.error('relay page read failed');
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  };

  const httpTimeout = limits.httpTimeoutMilliseconds;
  const server = createServer(
    {
      headersTimeout: httpTimeout,
      requestTimeout: httpTimeout,
      keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MILLISECONDS,
      connectionsCheckingInterval: Math.min(httpTimeout, 1_000),
    },
    handleHttp,
  );
  server.timeout = httpTimeout;
  server.maxHeadersCount = 0;
  server.maxConnections = limits.maxConnections;
  server.on('connection', (socket) => {
    if (!limiter.admitSocket(socket)) refuseSocket(socket, 429);
  });
  server.on('upgrade', upgrade);
  server.on('connect', (request, socket) => {
    if (admitRawRequest(request, socket)) socket.destroy();
  });
  server.on('checkContinue', (request, response) => handleHttp(request, response, 'continue'));
  server.on('checkExpectation', (request, response) =>
    handleHttp(request, response, 'unsupported'),
  );

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', () => {
    logger.error('relay server error');
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the relay server is not listening on a TCP port');
  }
  const { port } = address;
  logger.info('relay started', { port });

  const shutDown = async (): Promise<void> => {
    const closing = new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    limiter.stop();
    for (const connection of connections) {
      end(connection);
      connection.socket.close(1_001, 'SHUTTING_DOWN');
    }
    await closing;
    refusedKeys.flush();
    logger.info('relay stopped');
  };
  let stopping: Promise<void> | undefined;

  return {
    port,
    stop: () => {
      stopping ??= shutDown();
      return stopping;
    },
  };
};
