import type { TLSSocket } from 'node:tls';
import {
  createTlsLocalIpcClientProtocolListener,
  LocalIpcSocketOccupied,
  LocalIpcStartupOccupied,
  type TlsLocalIpcClientProtocolListener,
  type TlsLocalIpcClientProtocolListenerOptions,
} from '../../../src/adapters/client-protocol-listener.js';
import { owned, ownedNow, temporaryDirectory } from '../../../../../tests/owned-resources.js';
import {
  connectToLocalIpc,
  fetchOver,
  startTlsLocalIpcTestListenerIn,
  type LocalIpcRequestInit,
  type TlsLocalIpcTestListener,
} from './tls-local-ipc-listener.js';

interface Closable {
  readonly close: () => Promise<void>;
}

type Releasable<T extends Closable> = T & { readonly release: () => Promise<void> };

const closedOnce = <T extends Closable>(resource: T): Releasable<T> => {
  let firstClose: Promise<void> | undefined;
  const close = (): Promise<void> => {
    const closing = resource.close();
    firstClose ??= closing;
    return closing;
  };
  return { ...resource, close, release: () => firstClose ?? close() };
};

export const openClosable = <T extends Closable>(
  open: (testFinished: AbortSignal) => Promise<T>,
): Promise<Releasable<T>> =>
  owned(
    async (testFinished) => closedOnce(await open(testFinished)),
    (resource) => resource.release(),
  );

export const openClient = (...target: Parameters<typeof connectToLocalIpc>): TLSSocket =>
  ownedNow(
    () => connectToLocalIpc(...target),
    (client) => {
      client.destroy();
    },
  );

export const fetchOverLocalIpc = (
  socketPath: string,
  path: string,
  init?: LocalIpcRequestInit,
): Promise<Response> => {
  const answering = fetchOver(() => openClient(socketPath), path, init);
  void answering.catch(() => undefined);
  return answering;
};

export const openListener = async (
  options: Parameters<typeof startTlsLocalIpcTestListenerIn>[1],
): Promise<Releasable<TlsLocalIpcTestListener>> => {
  const root = await temporaryDirectory('stendar-ipc-listener-');
  return openClosable(async () => {
    const listener = await startTlsLocalIpcTestListenerIn(root, options);
    return {
      ...listener,
      connect: () => openClient(listener.socketPath),
      fetch: (path: string, init?: LocalIpcRequestInit) =>
        fetchOverLocalIpc(listener.socketPath, path, init),
    };
  });
};

type OwnedListener = Releasable<TlsLocalIpcClientProtocolListener>;

export const openListenerAt = (
  options: TlsLocalIpcClientProtocolListenerOptions,
): Promise<OwnedListener> => openClosable(() => createTlsLocalIpcClientProtocolListener(options));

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

export const replaceListener = async (
  running: Closable,
  options: TlsLocalIpcClientProtocolListenerOptions,
): Promise<OwnedListener> => {
  const [, replacement] = await Promise.all([
    running.close(),
    openClosable((testFinished) => startOnceFree(options, testFinished)),
  ]);
  return replacement;
};
