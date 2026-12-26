import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, Socket, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer, type TLSSocket, type TlsOptions } from 'node:tls';
import { vi, type TestContext } from 'vitest';

type Release<T> = (resource: T) => void | Promise<void>;

export type OwningTest = Pick<TestContext, 'onTestFinished' | 'task'>;

const stillRuns = (test: OwningTest): boolean => test.task.result?.state === 'run';

const inRunningTest = (test: OwningTest): void => {
  if (!stillRuns(test))
    throw new Error(
      'Do this in the body of a running test that has not failed, so that the test can clean it up.',
    );
};

export const forRunningTest = <T>(test: OwningTest, start: () => Promise<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    inRunningTest(test);
    start().then(resolve, (cause: unknown) => {
      if (stillRuns(test)) reject(cause);
    });
  });

export const wasStopped = (failure: unknown): boolean =>
  failure instanceof Error && failure.name === 'AbortError';

export const failuresAfter = (
  test: OwningTest,
  work: Promise<unknown>,
): Promise<readonly unknown[]> =>
  work.then(
    () => [],
    (cause: unknown) => (stillRuns(test) || wasStopped(cause) ? [] : [cause]),
  );

export const throwEach = (failures: readonly unknown[]): void => {
  if (failures.length > 0) throw new AggregateError(failures);
};

export const owned = <T>(
  test: OwningTest,
  open: (testFinished: AbortSignal) => Promise<T>,
  release: Release<T>,
): Promise<T> =>
  forRunningTest(test, () => {
    const finished = new AbortController();
    let releaseOpened = async (): Promise<void> => undefined;
    test.onTestFinished(async () => {
      finished.abort();
      await releaseOpened();
    });
    const opening = open(finished.signal);
    const lateFailures = failuresAfter(test, opening);
    releaseOpened = () => opening.then(release, async () => throwEach(await lateFailures));
    return opening;
  });

export const ownedNow = <T>(test: OwningTest, open: () => T, release: Release<T>): T => {
  inRunningTest(test);
  let releaseOpened: () => void | Promise<void> = () => undefined;
  test.onTestFinished(() => releaseOpened());
  const resource = open();
  releaseOpened = () => release(resource);
  return resource;
};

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
  return {
    advance: (milliseconds) => {
      inRunningTest(test);
      vi.advanceTimersByTime(milliseconds);
    },
    set: (time) => {
      inRunningTest(test);
      vi.setSystemTime(time);
    },
    restore: () => {
      inRunningTest(test);
      vi.useRealTimers();
    },
  };
};

export const openConnection = (test: OwningTest, path: string): Socket =>
  ownedNow(
    test,
    () => new Socket().connect(path),
    (socket) => {
      socket.destroy();
    },
  );
