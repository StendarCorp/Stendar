import { BlockList, isIP, isIPv6, Socket } from 'node:net';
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

const targetOf = (args: readonly unknown[]): Target => {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (isTarget(first)) return first;
  return typeof first === 'number' ? { port: first, host: second } : { path: first };
};

const connect: unknown = Reflect.get(Socket.prototype, 'connect');
if (typeof connect !== 'function') throw new Error('Node sockets have no connect method');

Reflect.set(
  Socket.prototype,
  'connect',
  function closedConnect(this: Socket, ...args: unknown[]): Socket {
    const { host, port, path, lookup } = targetOf(args);
    if (
      typeof host !== 'string' ||
      typeof path === 'string' ||
      typeof lookup === 'function' ||
      isThisComputer(host)
    ) {
      Reflect.apply(connect, this, args);
      return this;
    }
    const refusal = new Error(
      `This test tried to reach ${host}:${String(port)}, but tests have no outside network. Answer from a server on 127.0.0.1, or make a pinned tool ready in tests/pinned-tools.ts.`,
    );
    process.nextTick(() => this.destroy(refusal));
    return this;
  },
);
