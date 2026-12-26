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
  failuresAfter,
  forRunningTest,
  owned,
  ownedNow,
  temporaryDirectory,
  throwEach,
  wasStopped,
  type OwningTest,
} from '../../../../../tests/owned-resources.js';
import {
  connectToLocalIpc,
  fetchOver,
  startTlsLocalIpcTestListenerIn,
  type LocalIpcRequestInit,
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

export const elapsed = (test: OwningTest, milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    openTimer(test, resolve, milliseconds);
  });

export const within = async <T>(
  test: OwningTest,
  milliseconds: number,
  work: Promise<T>,
): Promise<T | undefined> => {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<undefined>((resolve) => {
    timer = openTimer(
      test,
      () => {
        resolve(undefined);
      },
      milliseconds,
    );
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
};

export const withinTurns = async <T>(turns: number, work: Promise<T>): Promise<T | undefined> => {
  const ended = new AbortController();
  const limit = async (): Promise<undefined> => {
    for (let turn = 0; turn < turns && !ended.signal.aborted; turn += 1) await eventLoopTurn();
    return undefined;
  };
  try {
    return await Promise.race([work, limit()]);
  } finally {
    ended.abort();
  }
};

interface Closable {
  readonly close: () => Promise<void>;
}

const ownedByTest = Symbol('owned by a test');

type Owned<T extends Closable> = T & { readonly [ownedByTest]: OwningTest };

const isClosed = (failure: unknown): boolean =>
  failure instanceof Error && 'code' in failure && failure.code === 'ERR_SERVER_NOT_RUNNING';

const failuresIn = (results: readonly PromiseSettledResult<void>[]): readonly unknown[] =>
  results.filter((result) => result.status === 'rejected').map(({ reason }): unknown => reason);

const releasable = <T extends Closable>(
  test: OwningTest,
  resource: T,
): { readonly closable: Owned<T>; readonly release: () => Promise<void> } => {
  const closes: Promise<void>[] = [];
  const lateFailures: Promise<readonly unknown[]>[] = [];
  const release = async (): Promise<void> => {
    const closesFirst = closes.length === 0;
    if (closesFirst) closes.push(resource.close());
    const settled = await Promise.allSettled(closes);
    const isReleased = settled.some(({ status }) => status === 'fulfilled');
    const again = isReleased ? [] : await Promise.allSettled([resource.close()]);
    throwEach([
      ...(closesFirst ? failuresIn(settled) : (await Promise.all(lateFailures)).flat()),
      ...failuresIn(again).filter((failure) => !isClosed(failure)),
    ]);
  };
  const close = (): Promise<void> =>
    forRunningTest(test, () => {
      const closing = resource.close();
      closes.push(closing);
      lateFailures.push(failuresAfter(test, closing));
      return closing;
    });
  return { closable: { ...resource, close, [ownedByTest]: test }, release };
};

export const openClosable = async <T extends Closable>(
  test: OwningTest,
  open: (testFinished: AbortSignal) => Promise<T>,
): Promise<Owned<T>> => {
  const { closable } = await owned(
    test,
    async (testFinished) => releasable(test, await open(testFinished)),
    ({ release }) => release(),
  );
  return closable;
};

export const openClient = (
  test: OwningTest,
  ...target: Parameters<typeof connectToLocalIpc>
): TLSSocket =>
  ownedNow(
    test,
    () => connectToLocalIpc(...target),
    (client) => {
      client.destroy();
    },
  );

export const fetchOverLocalIpc = (
  test: OwningTest,
  socketPath: string,
  path: string,
  init?: LocalIpcRequestInit,
): Promise<Response> =>
  forRunningTest(test, () => fetchOver(() => openClient(test, socketPath), path, init));

const transportOf = (
  test: OwningTest,
  transport: ClientProtocolTransport,
): ClientProtocolTransport => ({
  request: (request) => forRunningTest(test, () => transport.request(request)),
});

export const openTransport = (
  test: OwningTest,
  ...target: Parameters<typeof createPinnedLocalIpcClientProtocolTransport>
): ClientProtocolTransport =>
  transportOf(test, createPinnedLocalIpcClientProtocolTransport(...target));

export const openListener = (
  test: OwningTest,
  options: Parameters<typeof startTlsLocalIpcTestListenerIn>[1],
): Promise<Owned<TlsLocalIpcTestListener>> =>
  forRunningTest(test, async () => {
    const root = await temporaryDirectory(test, 'stendar-ipc-listener-');
    return openClosable(test, async () => {
      const listener = await startTlsLocalIpcTestListenerIn(root, options);
      return {
        ...listener,
        transport: (credential) => transportOf(test, listener.transport(credential)),
        connect: () => openClient(test, listener.socketPath),
        fetch: (path: string, init?: LocalIpcRequestInit) =>
          fetchOverLocalIpc(test, listener.socketPath, path, init),
      };
    });
  });

type OwnedListener = Owned<TlsLocalIpcClientProtocolListener>;

export const openListenerAt = (
  test: OwningTest,
  options: TlsLocalIpcClientProtocolListenerOptions,
): Promise<OwnedListener> =>
  openClosable(test, () => createTlsLocalIpcClientProtocolListener(options));

const startOnceFree = async (
  options: TlsLocalIpcClientProtocolListenerOptions,
  testFinished: AbortSignal,
): Promise<TlsLocalIpcClientProtocolListener> => {
  for (;;) {
    testFinished.throwIfAborted();
    try {
      return await createTlsLocalIpcClientProtocolListener(options);
    } catch (cause) {
      if (!(cause instanceof LocalIpcStartupOccupied || cause instanceof LocalIpcSocketOccupied))
        throw cause;
    }
  }
};

export const replaceListener = (
  test: OwningTest,
  running: Owned<Closable>,
  options: TlsLocalIpcClientProtocolListenerOptions,
): Promise<OwnedListener> =>
  forRunningTest(test, async () => {
    const failures: unknown[] = [];
    test.onTestFinished(() => {
      throwEach(failures.slice(1));
    });
    const failed = new AbortController();
    const observed = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await work;
      } catch (cause) {
        if (!wasStopped(cause)) failures.push(cause);
        failed.abort();
        throw cause;
      }
    };
    const [, replacement] = await Promise.all([
      observed(running.close()),
      observed(
        openClosable(test, (testFinished) =>
          startOnceFree(options, AbortSignal.any([testFinished, failed.signal])),
        ),
      ),
    ]);
    return replacement;
  });
