import { addAbortListener } from 'node:events';
import { setImmediate as eventLoopTurn } from 'node:timers/promises';
import type { TLSSocket } from 'node:tls';
import {
  createPinnedLocalIpcClientProtocolTransport,
  type ClientProtocolTransport,
} from '@stendar/client-protocol';
import {
  createTlsLocalIpcClientProtocolListener,
  LocalIpcSocketOccupied,
  LocalIpcStartupOccupied,
  type TlsLocalIpcClientProtocolListener,
  type TlsLocalIpcClientProtocolListenerOptions,
} from '../../../src/adapters/client-protocol-listener.js';
import {
  openSocket,
  owned,
  ownedNow,
  temporaryDirectory,
  type OwningTest,
} from '../../../../../tests/owned-resources.js';
import {
  startWatchingServerConnections,
  watchClosingStarts,
  watchServerConnections,
} from './client-protocol-listener.js';
import {
  connectToLocalIpc,
  fetchOver,
  startTlsLocalIpcTestListenerIn,
  type LocalIpcRequestInit,
  type PinnedTransportTarget,
  type TlsLocalIpcTestListener,
} from './tls-local-ipc-listener.js';

export const openTimer = (
  test: OwningTest,
  run: () => void,
  milliseconds: number,
): NodeJS.Timeout => ownedNow(test, () => setTimeout(run, milliseconds), clearTimeout);

export const openInterval = (
  test: OwningTest,
  run: () => void,
  milliseconds: number,
): NodeJS.Timeout => ownedNow(test, () => setInterval(run, milliseconds), clearInterval);

const timePasses = (milliseconds: number, stopped: AbortSignal): Promise<undefined> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds, undefined);
    addAbortListener(stopped, () => {
      clearTimeout(timer);
      reject(stopped.reason);
    });
  });

const turnsPass = async (turns: number, stopped: AbortSignal): Promise<undefined> => {
  for (let turn = 0; turn < turns; turn += 1) {
    await eventLoopTurn();
    stopped.throwIfAborted();
  }
};

export const elapsed = (test: OwningTest, milliseconds: number): Promise<void> =>
  owned(
    test,
    (stopped) => timePasses(milliseconds, stopped),
    () => undefined,
  );

const collectFailures = (test: OwningTest): ((failure: unknown) => void) => {
  const failures: unknown[] = [];
  let areReported = false;
  ownedNow(
    test,
    () => undefined,
    () => {
      areReported = true;
      if (failures.length > 0) throw new AggregateError(failures);
    },
  );
  return (failure) => {
    if (areReported) throw failure;
    failures.push(failure);
  };
};

const beforeLimit = async <T>(
  test: OwningTest,
  work: () => Promise<T>,
  limit: (stopped: AbortSignal) => Promise<undefined>,
): Promise<T | undefined> => {
  const failsLate = collectFailures(test);
  const stopping = new AbortController();
  return owned(
    test,
    (stopped) =>
      new Promise<T | undefined>((resolve, reject) => {
        void work().then(
          (value) => {
            stopping.abort();
            resolve(value);
          },
          (cause: unknown) => {
            if (stopping.signal.aborted) failsLate(cause);
            stopping.abort();
            reject(cause);
          },
        );
        void limit(stopped).then((passed) => {
          stopping.abort();
          resolve(passed);
        }, reject);
      }),
    () => undefined,
    stopping,
  );
};

export const within = <T>(
  test: OwningTest,
  milliseconds: number,
  work: () => Promise<T>,
): Promise<T | undefined> =>
  beforeLimit(test, work, (stopped) => timePasses(milliseconds, stopped));

export const withinTurns = <T>(
  test: OwningTest,
  turns: number,
  work: () => Promise<T>,
): Promise<T | undefined> => beforeLimit(test, work, (stopped) => turnsPass(turns, stopped));

interface Closable {
  readonly close: () => Promise<void>;
}

const ownedByTest = Symbol('owned by a test');

type Owned<T extends Closable> = T & { readonly [ownedByTest]: OwningTest };

const membersOf = (group: unknown): readonly unknown[] =>
  group instanceof AggregateError ? group.errors : [group];

const isClosed = (failure: unknown): boolean =>
  failure instanceof Error && 'code' in failure && failure.code === 'ERR_SERVER_NOT_RUNNING';

const releasable = <T extends Closable>(
  test: OwningTest,
  resource: T,
  fails: (failure: unknown) => void,
): { readonly closable: Owned<T>; readonly release: () => Promise<void> } => {
  let isClosing = false;
  let isReleased = false;
  const closeEnds: (() => void | Promise<void>)[] = [];
  const untilRelease: OwningTest = {
    task: test.task,
    onTestFinished: (closeEnd) => {
      closeEnds.unshift(closeEnd);
    },
  };
  const closeOnce = async (): Promise<void> => {
    isClosing = true;
    await resource.close();
    isReleased = true;
  };
  const reported = async (
    closing: () => void | Promise<void>,
    failuresIn = (cause: unknown): readonly unknown[] => [cause],
  ): Promise<void> => {
    try {
      await closing();
    } catch (cause) {
      for (const failure of failuresIn(cause)) fails(failure);
    }
  };
  const closeAgain = async (): Promise<void> => {
    try {
      await closeOnce();
    } catch (cause) {
      if (!isClosed(cause)) throw cause;
    }
  };
  const release = async (): Promise<void> => {
    await Promise.all(closeEnds.map((closeEnd) => reported(closeEnd, membersOf)));
    if (!isClosing) await reported(closeOnce);
    if (!isReleased) await reported(closeAgain);
  };
  const close = (): Promise<void> => owned(untilRelease, closeOnce, () => undefined);
  return { closable: { ...resource, close, [ownedByTest]: test }, release };
};

export const openClosable = async <T extends Closable>(
  test: OwningTest,
  open: (stopped: AbortSignal) => Promise<T>,
  stopping?: AbortController,
): Promise<Owned<T>> => {
  const fails = collectFailures(test);
  const { closable } = await owned(
    test,
    async (stopped) => releasable(test, await open(stopped), fails),
    ({ release }) => release(),
    stopping,
  );
  return closable;
};

export const openClient = (
  test: OwningTest,
  ...target: Parameters<typeof connectToLocalIpc>
): TLSSocket => openSocket(test, () => connectToLocalIpc(...target));

const withSignal = (stopped: AbortSignal, signal: AbortSignal | undefined): AbortSignal =>
  signal === undefined ? stopped : AbortSignal.any([stopped, signal]);

export const fetchOverLocalIpc = async (
  test: OwningTest,
  socketPath: string,
  path: string,
  init: LocalIpcRequestInit = {},
): Promise<Response> => {
  const client = openClient(test, socketPath);
  return owned(
    test,
    (stopped) =>
      fetchOver(() => client, path, { ...init, signal: withSignal(stopped, init.signal) }),
    () => undefined,
  );
};

export const openTransport = (
  test: OwningTest,
  target: PinnedTransportTarget,
): ClientProtocolTransport => ({
  request: (message) =>
    owned(
      test,
      (stopped) =>
        createPinnedLocalIpcClientProtocolTransport({
          ...target,
          signal: withSignal(stopped, target.signal),
        }).request(message),
      () => undefined,
    ),
});

export const openListener = async (
  test: OwningTest,
  options: Parameters<typeof startTlsLocalIpcTestListenerIn>[1],
): Promise<Owned<TlsLocalIpcTestListener>> => {
  const root = await temporaryDirectory(test, 'stendar-ipc-listener-');
  return openClosable(test, async () => {
    const listener = await startTlsLocalIpcTestListenerIn(root, options);
    return {
      ...listener,
      transport: (credential) =>
        openTransport(test, {
          ...listener.pinned,
          ...(credential === undefined ? {} : { credential }),
        }),
      connect: () => openClient(test, listener.socketPath),
      fetch: (path: string, init?: LocalIpcRequestInit) =>
        fetchOverLocalIpc(test, listener.socketPath, path, init),
    };
  });
};

type OwnedListener = Owned<TlsLocalIpcClientProtocolListener>;

export const openListenerAt = (
  test: OwningTest,
  options: TlsLocalIpcClientProtocolListenerOptions,
): Promise<OwnedListener> =>
  openClosable(test, () => createTlsLocalIpcClientProtocolListener(options));

const startOnceFree = async (
  options: TlsLocalIpcClientProtocolListenerOptions,
  stopped: AbortSignal,
): Promise<TlsLocalIpcClientProtocolListener> => {
  for (;;) {
    stopped.throwIfAborted();
    try {
      return await createTlsLocalIpcClientProtocolListener(options);
    } catch (cause) {
      if (!(cause instanceof LocalIpcStartupOccupied || cause instanceof LocalIpcSocketOccupied))
        throw cause;
    }
  }
};

export const replaceListener = async (
  test: OwningTest,
  running: Owned<Closable>,
  options: TlsLocalIpcClientProtocolListenerOptions,
): Promise<OwnedListener> => {
  const stopping = new AbortController();
  const failsLate = collectFailures(test);
  const observed = async <T>(side: Promise<T>): Promise<T> => {
    try {
      return await side;
    } catch (cause) {
      if (stopping.signal.aborted && cause !== stopping.signal.reason) failsLate(cause);
      stopping.abort();
      throw cause;
    }
  };
  const [, replacement] = await Promise.all([
    observed(running.close()),
    observed(openClosable(test, (stopped) => startOnceFree(options, stopped), stopping)),
  ]);
  return replacement;
};

export const openClosingWatch = (test: OwningTest): ReturnType<typeof watchClosingStarts> =>
  ownedNow(test, watchClosingStarts, (closing) => {
    closing.stop();
  });

export const watchConnections = async <T>(
  test: OwningTest,
  operation: Parameters<typeof watchServerConnections<T>>[0],
): ReturnType<typeof watchServerConnections<T>> =>
  watchServerConnections(
    operation,
    ownedNow(test, startWatchingServerConnections, ({ stop }) => {
      stop();
    }),
  );
