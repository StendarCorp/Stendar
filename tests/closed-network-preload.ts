import type { LookupAddress } from 'node:dns';
import { BlockList, isIP, isIPv6, type LookupFunction, Socket } from 'node:net';
import { networkInterfaces } from 'node:os';

const thisComputer = new BlockList();
thisComputer.addSubnet('127.0.0.0', 8, 'ipv4');
thisComputer.addAddress('0.0.0.0', 'ipv4');
thisComputer.addAddress('::', 'ipv6');
thisComputer.addAddress('::1', 'ipv6');

const isThisComputer = (host: string): boolean =>
  isIP(host) === 0
    ? host === 'localhost' || host.endsWith('.localhost')
    : thisComputer.check(host, isIPv6(host) ? 'ipv6' : 'ipv4') ||
      Object.values(networkInterfaces()).some((found) =>
        found?.some(({ address }) => address === host),
      );

interface Target {
  readonly host?: unknown;
  readonly port?: unknown;
  readonly path?: unknown;
  readonly lookup?: unknown;
}

const isTarget = (value: unknown): value is Target => typeof value === 'object' && value !== null;

const refusalOf = (host: string, port: unknown): Error =>
  new Error(
    `This test tried to reach ${host}:${String(port)}, but tests have no outside network. Answer from a server on 127.0.0.1, or make a pinned tool ready in tests/pinned-tools.ts.`,
  );

const targetOf = (args: readonly unknown[]): Target => {
  const [first, second] = args;
  if (isTarget(first)) return first;
  return typeof first === 'number' ? { port: first, host: second } : { path: first };
};

const isLookup = (value: unknown): value is LookupFunction => typeof value === 'function';

const closedLookup =
  (lookup: LookupFunction, port: unknown): LookupFunction =>
  (host, options, answer) => {
    lookup(host, options, (failure, found: string | LookupAddress[], family) => {
      const addresses = Array.isArray(found) ? found.map(({ address }) => address) : [found];
      if (failure || addresses.every(isThisComputer)) answer(failure, found, family);
      else answer(refusalOf(host, port), found, family);
    });
  };

const connect: unknown = Reflect.get(Socket.prototype, 'connect');
if (typeof connect !== 'function') throw new Error('Node sockets have no connect method');

Reflect.set(
  Socket.prototype,
  'connect',
  function closedConnect(this: Socket, ...given: unknown[]): Socket {
    const args: unknown[] = Array.isArray(given[0]) ? given[0] : given;
    const target = targetOf(args);
    const { host, port, path, lookup } = target;
    if (typeof host === 'string' && typeof path !== 'string') {
      if (isLookup(lookup) && isIP(host) === 0) {
        args[0] = { ...target, lookup: closedLookup(lookup, port) };
      } else if (!isThisComputer(host)) {
        process.nextTick(() => this.destroy(refusalOf(host, port)));
        return this;
      }
    }
    Reflect.apply(connect, this, given);
    return this;
  },
);
