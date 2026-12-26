import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { Socket } from 'node:net';
import { Server } from 'node:tls';
import { CeremonyMethodSchema } from '@stendar/client-protocol';
import type { ClientProtocolListenerOptions } from '../../../src/adapters/client-protocol-listener.js';
import {
  createFixtureProtocolDispatcher,
  fixtureContractArtifact,
  fixtureOperation,
  fixturePrincipal,
} from './client-protocol-fixture.js';

const protocolDispatcher = createFixtureProtocolDispatcher();

export const listenerTestOptions = (
  overrides: Partial<ClientProtocolListenerOptions> = {},
): ClientProtocolListenerOptions => ({
  authenticate: (credential) =>
    credential.kind === 'non-human-credential' && credential.secret === 'fixture-token'
      ? fixturePrincipal
      : undefined,
  protocolMajor: 1,
  catalogRevision: 'catalog_2026_09_19',
  requestBytes: 2048,
  responseBytes: 2048,
  maximumWaitMs: 5000,
  facilities: ['describe', 'invoke', 'query', 'recover', 'wait'],
  ceremonyMethods: CeremonyMethodSchema.options,
  ceremony: async (request) => ({
    kind: 'ceremony-result',
    method: request.method,
    payload: request.payload,
  }),
  describe: (operationId) =>
    operationId === fixtureOperation.operationId
      ? {
          contract: fixtureOperation,
          artifact: fixtureContractArtifact,
        }
      : undefined,
  invocationExecutionShape: protocolDispatcher.invocationExecutionShape,
  invocationOutcome: protocolDispatcher.invocationOutcome,
  invoke: protocolDispatcher.invoke,
  query: protocolDispatcher.query,
  recover: protocolDispatcher.recover,
  wait: protocolDispatcher.wait,
  requestTimeoutMs: 6000,
  handlerDeadlineMs: 12000,
  maximumRequestsPerWindow: 100,
  rateLimitWindowMs: 1000,
  ...overrides,
});

const largeAnswerBytes = 63_000;

export const largeAnswerFill = (): string => 'a'.repeat(largeAnswerBytes);

export const largeAnswerOverrides = (
  requestTimeoutMs: number,
  beforeAnswer: () => Promise<void>,
): Partial<ClientProtocolListenerOptions> => ({
  requestTimeoutMs,
  maximumWaitMs: 50,
  handlerDeadlineMs: 60_000,
  responseBytes: 65_536,
  maximumRequestsPerWindow: 1000,
  ceremony: async (request) => {
    await beforeAnswer();
    return {
      kind: 'ceremony-result',
      method: request.method,
      payload: { fill: largeAnswerFill() },
    };
  },
});

export interface ReceivedAnswer {
  readonly status: number;
  readonly text: string;
}

export const answersIn = (received: string): readonly ReceivedAnswer[] => {
  const starts = [...received.matchAll(/HTTP\/1\.1 (\d{3}) /g)];
  return starts.map((match, index) => ({
    status: Number(match[1]),
    text: received.slice(match.index, starts[index + 1]?.index ?? received.length),
  }));
};

export const statusCodesIn = (received: string): number[] =>
  answersIn(received).map((answer) => answer.status);

interface WatchedServerConnections {
  readonly closedAt: readonly number[];
  readonly firstClosedAt: Promise<number>;
}

export const startWatchingServerConnections = (): WatchedServerConnections & {
  readonly serverConnections: () => number;
  readonly stop: () => void;
} => {
  const serverSockets = new Set<Socket>();
  const closedAt: number[] = [];
  let firstClosed = (_at: number): void => undefined;
  const firstClosedAt = new Promise<number>((resolve) => {
    firstClosed = resolve;
  });
  const onRequestStart = (message: unknown): void => {
    if (
      typeof message === 'object' &&
      message !== null &&
      'socket' in message &&
      message.socket instanceof Socket &&
      !serverSockets.has(message.socket)
    ) {
      serverSockets.add(message.socket);
      message.socket.once('close', () => {
        const at = Date.now();
        closedAt.push(at);
        firstClosed(at);
      });
    }
  };
  subscribe('http.server.request.start', onRequestStart);
  return {
    closedAt,
    firstClosedAt,
    serverConnections: () => serverSockets.size,
    stop: () => {
      unsubscribe('http.server.request.start', onRequestStart);
    },
  };
};

export const watchServerConnections = async <T>(
  operation: (watched: WatchedServerConnections) => Promise<T>,
  watched = startWatchingServerConnections(),
): Promise<{ readonly result: T; readonly serverConnections: number }> => {
  try {
    return { result: await operation(watched), serverConnections: watched.serverConnections() };
  } finally {
    watched.stop();
  }
};

export const watchClosingStarts = (): {
  readonly started: Promise<void>;
  readonly startedAt: () => number;
  readonly stop: () => void;
} => {
  let closingStarted = (): void => undefined;
  let startedAt = 0;
  const started = new Promise<void>((resolve) => {
    closingStarted = resolve;
  });
  const watched = new Set<Server>();
  const onClientError = (error: Error): void => {
    if (!('code' in error) || error.code !== 'ERR_HTTP_REQUEST_TIMEOUT' || startedAt !== 0) return;
    startedAt = Date.now();
    closingStarted();
  };
  const onRequestStart = (message: unknown): void => {
    if (
      typeof message !== 'object' ||
      message === null ||
      !('server' in message) ||
      !(message.server instanceof Server) ||
      watched.has(message.server)
    ) {
      return;
    }
    watched.add(message.server);
    message.server.on('clientError', onClientError);
  };
  subscribe('http.server.request.start', onRequestStart);
  return {
    started,
    startedAt: () => startedAt,
    stop: () => {
      unsubscribe('http.server.request.start', onRequestStart);
      for (const server of watched) server.off('clientError', onClientError);
    },
  };
};
