import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, Socket, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer, type TLSSocket, type TlsOptions } from 'node:tls';
import { onTestFinished, TestRunner, vi } from 'vitest';

type Release<T> = (resource: T) => void | Promise<void>;

const closeWithTheTest = (close: () => void | Promise<void>): void => {
  if (TestRunner.getCurrentTest()?.result?.state !== 'run')
    throw new Error(
      'Open this in the body of a running test that has not failed, so that the test can close it.',
    );
  onTestFinished(close);
};

export const owned = <T>(
  open: (testFinished: AbortSignal) => Promise<T>,
  release: Release<T>,
): Promise<T> => {
  const finished = new AbortController();
  let releaseOpened = async (): Promise<void> => undefined;
  const start = async (): Promise<T> => {
    closeWithTheTest(async () => {
      finished.abort();
      await releaseOpened();
    });
    return open(finished.signal);
  };
  const opening = start();
  void opening.catch(() => undefined);
  releaseOpened = () => opening.then(release, () => undefined);
  return opening;
};

export const ownedNow = <T>(open: () => T, release: Release<T>): T => {
  let releaseOpened: () => void | Promise<void> = () => undefined;
  closeWithTheTest(() => releaseOpened());
  const resource = open();
  releaseOpened = () => release(resource);
  return resource;
};

export const temporaryDirectory = (prefix: string): Promise<string> =>
  owned(
    () => mkdtemp(join(tmpdir(), prefix)),
    (directory) => rm(directory, { recursive: true, force: true }),
  );

const openAt = (server: Server, path: string): Promise<Server> => {
  const accepted = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    accepted.add(socket);
    socket.once('close', () => {
      accepted.delete(socket);
    });
  });
  return owned(
    async () => {
      server.listen(path);
      await once(server, 'listening');
      return server;
    },
    async () => {
      const closing = server[Symbol.asyncDispose]();
      for (const socket of accepted) socket.destroy();
      await closing;
    },
  );
};

export const openServer = (path: string): Promise<Server> => openAt(createServer(), path);

export const openTlsServer = (
  path: string,
  options: TlsOptions,
  onConnection: (socket: TLSSocket) => void,
): Promise<Server> => openAt(createTlsServer(options, onConnection), path);

export const openFakeClock = (config: Parameters<typeof vi.useFakeTimers>[0]): void => {
  ownedNow(
    () => vi.useFakeTimers(config),
    () => {
      vi.useRealTimers();
    },
  );
};

export const openConnection = (path: string): Socket =>
  ownedNow(
    () => new Socket().connect(path),
    (socket) => {
      socket.destroy();
    },
  );
