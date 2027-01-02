import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, Socket, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer, type TLSSocket, type TlsOptions } from 'node:tls';
import { vi, type TestContext } from 'vitest';

type Release<T> = (resource: T) => void | Promise<void>;

export interface OwningTest {
  readonly task: TestContext['task'];
  readonly onTestFinished: (end: () => void | Promise<void>) => void;
}

const { setImmediate: nextTurn } = globalThis;

const stillRuns = (test: OwningTest): boolean => test.task.result?.state === 'run';

const comesFrom = (failure: unknown, reason: unknown): boolean => {
  const causes = new Set<unknown>();
  let cause = failure;
  while (!causes.has(cause)) {
    causes.add(cause);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return causes.has(reason);
};

const cannotStartAgain = (): never => {
  throw new Error('Open another one instead of starting this one again after its test.');
};

export const ownedNow = <T>(test: OwningTest, open: () => T, release: Release<T>): T => {
  if (test.task.retry || test.task.repeats || test.task.fails) {
    Object.assign(test.task, { fails: false });
    throw new Error('Do this in a test that runs once and has to pass.');
  }
  if (!stillRuns(test))
    throw new Error(
      'Do this in the body of a running test that has not failed, so that the test can clean it up.',
    );
  let releaseOpened: () => void | Promise<void> = () => undefined;
  test.onTestFinished(() => releaseOpened());
  const resource = open();
  releaseOpened = () => release(resource);
  return resource;
};

export const owned = <T>(
  test: OwningTest,
  open: (stopped: AbortSignal) => Promise<T>,
  release: Release<T>,
  stopping = new AbortController(),
): Promise<T> =>
  new Promise((resolve, reject) => {
    const opening = ownedNow(
      test,
      () => open(stopping.signal),
      async (started) => {
        stopping.abort();
        await started.then(release, () => undefined);
        const failure = await lateFailure;
        if (failure !== undefined && !comesFrom(failure.cause, stopping.signal.reason))
          throw new AggregateError([failure.cause]);
      },
    );
    const lateFailure = opening.then(
      (resource) => {
        if (stillRuns(test)) resolve(resource);
        return undefined;
      },
      async (cause: unknown) => {
        await new Promise((turned) => {
          nextTurn(turned);
        });
        if (!stillRuns(test)) return { cause };
        reject(cause);
        return undefined;
      },
    );
  });

export const temporaryDirectory = (test: OwningTest, prefix: string): Promise<string> =>
  owned(
    test,
    () => mkdtemp(join(tmpdir(), prefix)),
    (directory) => rm(directory, { recursive: true, force: true }),
  );

const openAt = (test: OwningTest, server: Server, path: string): Promise<Server> => {
  const accepted = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    accepted.add(socket);
    socket.once('close', () => {
      accepted.delete(socket);
    });
  });
  return owned(
    test,
    async () => {
      server.listen(path);
      await once(server, 'listening');
      return server;
    },
    async () => {
      server.listen = cannotStartAgain;
      const closing = server[Symbol.asyncDispose]();
      for (const socket of accepted) socket.destroy();
      await closing;
    },
  );
};

export const openServer = (test: OwningTest, path: string): Promise<Server> =>
  openAt(test, createServer(), path);

export const openTlsServer = (
  test: OwningTest,
  path: string,
  options: TlsOptions,
  onConnection: (socket: TLSSocket) => void,
): Promise<Server> => openAt(test, createTlsServer(options, onConnection), path);

export interface FakeClock {
  readonly advance: (milliseconds: number) => void;
  readonly set: (time: number) => void;
  readonly restore: () => void;
}

export const openFakeClock = (
  test: OwningTest,
  config: Parameters<typeof vi.useFakeTimers>[0],
): FakeClock => {
  ownedNow(
    test,
    () => vi.useFakeTimers(config),
    () => {
      vi.useRealTimers();
    },
  );
  const step = (change: () => unknown): void => {
    ownedNow(test, change, () => undefined);
  };
  return {
    advance: (milliseconds) => {
      step(() => vi.advanceTimersByTime(milliseconds));
    },
    set: (time) => {
      step(() => vi.setSystemTime(time));
    },
    restore: () => {
      step(() => vi.useRealTimers());
    },
  };
};

export const openSocket = <T extends Socket>(test: OwningTest, connect: () => T): T =>
  ownedNow(test, connect, (socket) => {
    socket.connect = cannotStartAgain;
    socket.destroy();
  });

export const openConnection = (test: OwningTest, path: string): Socket =>
  openSocket(test, () => new Socket().connect(path));
