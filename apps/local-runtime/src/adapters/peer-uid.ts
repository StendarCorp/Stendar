import { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Data } from 'effect';

export type PeerAccount =
  | { readonly kind: 'account'; readonly uid: number }
  | { readonly kind: 'unknown' };

export type PeerUidReader = (socket: Socket) => number;

export class PeerUidUnavailable extends Data.TaggedError('PeerUidUnavailable')<{
  readonly reason: string;
  readonly cause?: Error;
}> {}

export const peerUidAddonPath = (): string =>
  fileURLToPath(new URL('../../dist/native/peer-uid.node', import.meta.url));

const isUid = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4_294_967_295;

const descriptorOf = (socket: Socket): number => {
  const handle: unknown = Reflect.get(socket, '_handle');
  const fd: unknown =
    typeof handle === 'object' && handle !== null ? Reflect.get(handle, 'fd') : undefined;
  if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0) {
    throw new PeerUidUnavailable({ reason: 'the accepted connection has no socket descriptor' });
  }
  return fd;
};

export const loadPeerUidReader = (addonPath: string = peerUidAddonPath()): PeerUidReader => {
  const addon: { exports: unknown } = { exports: {} };
  try {
    process.dlopen(addon, addonPath);
  } catch (cause) {
    throw new PeerUidUnavailable({
      reason: `the account check addon at ${addonPath} did not load`,
      cause: cause instanceof Error ? cause : new Error(String(cause)),
    });
  }
  const peerUid: unknown =
    typeof addon.exports === 'object' && addon.exports !== null
      ? Reflect.get(addon.exports, 'peerUid')
      : undefined;
  if (typeof peerUid !== 'function') {
    throw new PeerUidUnavailable({ reason: `the addon at ${addonPath} exports no peerUid` });
  }
  return (socket) => {
    const uid: unknown = Reflect.apply(peerUid, undefined, [descriptorOf(socket)]);
    if (!isUid(uid)) {
      throw new PeerUidUnavailable({ reason: 'the addon returned no account number' });
    }
    return uid;
  };
};

export interface PeerAccounts {
  readonly accept: (socket: Socket) => void;
  readonly of: (socket: Socket) => PeerAccount;
}

export const peerAccounts = (reader: PeerUidReader): PeerAccounts => {
  const accepted = new WeakMap<Socket, number>();
  return {
    accept: (socket) => {
      try {
        accepted.set(socket, reader(socket));
      } catch {
        accepted.delete(socket);
      }
    },
    of: (socket) => {
      const transport: unknown = Reflect.get(socket, '_parent');
      const uid = transport instanceof Socket ? accepted.get(transport) : undefined;
      return uid === undefined ? { kind: 'unknown' } : { kind: 'account', uid };
    },
  };
};
