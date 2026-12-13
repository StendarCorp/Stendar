import type { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP, type Socket } from 'node:net';

import type { RelayClock } from './clock.js';
import type { RelayLimits, TrustedProxyRange } from './config.js';

export interface ConnectionLimits {
  readonly admitSocket: (socket: Socket) => boolean;
  readonly admitRequest: (request: IncomingMessage, exchange: EventEmitter) => boolean;
  readonly stop: () => void;
}

interface AddressUse {
  open: number;
  startedThisMinute: number;
}

const MINUTE_MILLISECONDS = 60_000;

const familyOf = (address: string): 'ipv4' | 'ipv6' => (isIP(address) === 6 ? 'ipv6' : 'ipv4');

const IPV6_GROUP_COUNT = 8;
const IPV4_MAPPED_MARKER = 0xff_ff;
const BYTE_VALUES = 256;

const hexGroups = (text: string): number[] =>
  text === '' ? [] : text.split(':').map((group) => Number.parseInt(group, 16));

const ipv6Groups = (address: string): number[] => {
  const unzoned = address.split('%', 1)[0] ?? '';
  const quad = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(unzoned);
  const [a = 0, b = 0, c = 0, d = 0] = quad === null ? [] : quad.slice(1).map(Number);
  const hex =
    quad === null
      ? unzoned
      : `${unzoned.slice(0, quad.index)}${(a * BYTE_VALUES + b).toString(16)}:${(c * BYTE_VALUES + d).toString(16)}`;
  const [head = '', tail = ''] = hex.split('::');
  const left = hexGroups(head);
  const right = hexGroups(tail);
  return [
    ...left,
    ...Array.from({ length: IPV6_GROUP_COUNT - left.length - right.length }, () => 0),
    ...right,
  ];
};

const addressKey = (address: string): string => {
  if (isIP(address) !== 6) return address;
  const groups = ipv6Groups(address);
  const [high = 0, low = 0] = groups.slice(6);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === IPV4_MAPPED_MARKER) {
    return [high, low]
      .flatMap((group) => [Math.trunc(group / BYTE_VALUES), group % BYTE_VALUES])
      .join('.');
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`;
};

const isHttpWhitespace = (character: string | undefined): boolean =>
  character === ' ' || character === '\t';

function* forwardedHops(fields: readonly string[]): Generator<string, void> {
  for (let index = fields.length - 1; index >= 0; index -= 1) {
    const field = fields[index] ?? '';
    let end = field.length;
    while (end >= 0) {
      let hopStart = end;
      while (hopStart > 0 && field[hopStart - 1] !== ',') hopStart -= 1;
      let valueStart = hopStart;
      let valueEnd = end;
      while (valueStart < valueEnd && isHttpWhitespace(field[valueStart])) valueStart += 1;
      while (valueStart < valueEnd && isHttpWhitespace(field[valueEnd - 1])) valueEnd -= 1;
      yield field.slice(valueStart, valueEnd);
      end = hopStart - 1;
    }
  }
}

export const connectionLimits = (options: {
  readonly limits: RelayLimits;
  readonly trustedProxies: readonly TrustedProxyRange[];
  readonly clock: RelayClock;
}): ConnectionLimits => {
  const { limits, clock } = options;
  const proxies = new BlockList();
  for (const range of options.trustedProxies) {
    proxies.addSubnet(range.address, range.prefixLength, range.family);
  }
  const isTrustedProxy = (address: string): boolean =>
    isIP(address) !== 0 && proxies.check(address, familyOf(address));

  const uses = new Map<string, AddressUse>();
  const minuteEnds = new Set<() => void>();

  const forgetIdle = (address: string, use: AddressUse): void => {
    if (use.open === 0 && use.startedThisMinute === 0) uses.delete(address);
  };

  const claimAddress = (address: string, ends: readonly EventEmitter[]): boolean => {
    const key = addressKey(address);
    const use = uses.get(key) ?? { open: 0, startedThisMinute: 0 };
    if (
      use.open >= limits.maxConnectionsPerAddress ||
      use.startedThisMinute >= limits.maxNewConnectionsPerAddressPerMinute
    ) {
      return false;
    }
    if (use.startedThisMinute === 0) {
      const cancel = clock.schedule(MINUTE_MILLISECONDS, () => {
        minuteEnds.delete(cancel);
        use.startedThisMinute = 0;
        forgetIdle(key, use);
      });
      minuteEnds.add(cancel);
    }
    use.open += 1;
    use.startedThisMinute += 1;
    uses.set(key, use);
    const release = (): void => {
      for (const end of ends) end.off('close', release);
      use.open -= 1;
      forgetIdle(key, use);
    };
    for (const end of ends) end.on('close', release);
    return true;
  };

  const clientAddress = (request: IncomingMessage): string => {
    const hops = forwardedHops(request.headersDistinct['x-forwarded-for'] ?? []);
    let address = request.socket.remoteAddress ?? '';
    while (isTrustedProxy(address)) {
      const { done, value: hop } = hops.next();
      if (done === true || isIP(hop) === 0 || hop.includes('%')) break;
      address = hop;
    }
    return address;
  };

  return {
    admitSocket: (socket) => {
      const address = socket.remoteAddress ?? '';
      return isTrustedProxy(address) || claimAddress(address, [socket]);
    },
    admitRequest: (request, exchange) =>
      !isTrustedProxy(request.socket.remoteAddress ?? '') ||
      claimAddress(clientAddress(request), [exchange, request.socket]),
    stop: () => {
      for (const cancel of minuteEnds) cancel();
      minuteEnds.clear();
    },
  };
};
