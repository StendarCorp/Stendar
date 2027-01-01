import { randomBytes } from 'node:crypto';
import { request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { connect as connectTcp, type Socket } from 'node:net';

import {
  RELAY_PATH,
  createRelayRegistration,
  createRelayToken,
  hashRelayToken,
  parseRelayNotice,
  relayConnectionUrl,
  type RelayNotice,
  type RelayRegistration,
} from '@stendar/relay-protocol';
import { afterEach } from 'vitest';
import { WebSocket } from 'ws';

import {
  parseRelayConfig,
  relayLogger,
  startRelay,
  type AdmissionCheck,
  type RelayClock,
  type RunningRelay,
} from '../src/index.js';

export const testEdgeSecret = randomBytes(32).toString('base64url');
export const testEdgeHeader = `x-relay-edge-secret: ${testEdgeSecret}`;

const edgeHeaders = (headers: Record<string, string> | undefined) => ({
  'x-relay-edge-secret': testEdgeSecret,
  ...headers,
});

interface ManualClock extends RelayClock {
  readonly advance: (milliseconds: number) => void;
}

const manualClock = (): ManualClock => {
  let now = 0;
  const timers = new Set<{ readonly at: number; readonly run: () => void }>();
  return {
    now: () => now,
    schedule: (delayMilliseconds, run) => {
      const timer = { at: now + delayMilliseconds, run };
      timers.add(timer);
      return () => {
        timers.delete(timer);
      };
    },
    advance: (milliseconds) => {
      const target = now + milliseconds;
      for (;;) {
        const due = [...timers]
          .filter((timer) => timer.at <= target)
          .toSorted((left, right) => left.at - right.at)[0];
        if (due === undefined) break;
        timers.delete(due);
        now = due.at;
        due.run();
      }
      now = target;
    },
  };
};

const queue = <Item>() => {
  const items: Item[] = [];
  const waiters: ((item: Item) => void)[] = [];
  return {
    push: (item: Item) => {
      const waiter = waiters.shift();
      if (waiter === undefined) items.push(item);
      else waiter(item);
    },
    next: (): Promise<Item> => {
      const item = items.shift();
      return item === undefined
        ? new Promise((resolve) => {
            waiters.push(resolve);
          })
        : Promise.resolve(item);
    },
  };
};

interface Closed {
  readonly code: number;
  readonly reason: string;
}

export interface TestPeer {
  readonly socket: WebSocket;
  readonly nextNotice: () => Promise<RelayNotice>;
  readonly nextFrame: () => Promise<Buffer>;
  readonly closed: Promise<Closed>;
  readonly send: (data: string | Buffer) => void;
  readonly register: (registration: RelayRegistration | object) => Promise<RelayNotice>;
}

const peerOf = (socket: WebSocket): TestPeer => {
  const notices = queue<RelayNotice>();
  const frames = queue<Buffer>();
  socket.on('message', (data, isBinary) => {
    const bytes = Buffer.isBuffer(data)
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data);
    if (isBinary) {
      frames.push(bytes);
      return;
    }
    const parsed = parseRelayNotice(bytes.toString('utf8'));
    if (parsed.kind === 'invalid') throw new Error('the relay sent text that is not a notice');
    notices.push(parsed.notice);
  });
  const closed = new Promise<Closed>((resolve) => {
    socket.on('close', (code, reason) => {
      resolve({ code, reason: reason.toString('utf8') });
    });
  });
  const send = (data: string | Buffer) => {
    socket.send(data, { binary: typeof data !== 'string' });
  };
  return {
    socket,
    nextNotice: notices.next,
    nextFrame: frames.next,
    closed,
    send,
    register: (registration) => {
      send(JSON.stringify(registration));
      return notices.next();
    },
  };
};

export const openPeer = (url: string, headers: Record<string, string> = {}): Promise<TestPeer> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: edgeHeaders(headers) });
    socket.once('open', () => {
      resolve(peerOf(socket));
    });
    socket.once('error', reject);
  });

export const refusedUpgradeStatus = (
  url: string,
  headers: Record<string, string> = {},
): Promise<number> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers: edgeHeaders(headers) });
    socket.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0);
      socket.terminate();
    });
    socket.once('open', () => {
      reject(new Error('the relay accepted a connection it should refuse'));
    });
    socket.on('error', () => {});
  });

const rawSockets = new Set<Socket>();
const pageResponses = new Set<IncomingMessage>();

export const upgradeRequest = (
  target: string,
  headers: Record<string, string> = {},
  edgeHeaderLines: readonly string[] = [testEdgeHeader],
): string =>
  [
    `GET ${target} HTTP/1.1`,
    'Host: relay.test',
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
    ...edgeHeaderLines,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '',
    '',
  ].join('\r\n');

export interface RawSocket {
  readonly socket: Socket;
  readonly received: () => string;
  readonly ended: Promise<string>;
  readonly closed: Promise<string>;
}

export const openRawSocket = (
  port: number,
  options: { readonly allowHalfOpen?: boolean } = {},
): Promise<RawSocket> =>
  new Promise((resolve, reject) => {
    const socket = connectTcp({
      port,
      host: '127.0.0.1',
      allowHalfOpen: options.allowHalfOpen ?? false,
    });
    let text = '';
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('latin1');
    });
    const ended = new Promise<string>((resolveEnded) => {
      socket.on('end', () => {
        resolveEnded(text);
      });
    });
    const closed = new Promise<string>((resolveClosed) => {
      socket.on('close', () => {
        resolveClosed(text);
      });
    });
    socket.on('error', () => {});
    socket.once('connect', () => {
      rawSockets.add(socket);
      resolve({ socket, received: () => text, ended, closed });
    });
    socket.once('error', reject);
  });

export const openHalfOpenSocket = (port: number): Promise<RawSocket> =>
  openRawSocket(port, { allowHalfOpen: true });

export const openHalfOpenSockets = (port: number, count: number): Promise<RawSocket[]> =>
  Promise.all(Array.from({ length: count }, () => openHalfOpenSocket(port)));

export const rawExchange = async (port: number, request: string): Promise<string> => {
  const raw = await openRawSocket(port);
  raw.socket.write(request);
  return raw.closed;
};

export interface PageResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export const requestPage = (
  port: number,
  path: string,
  options: { readonly method?: string; readonly headers?: Record<string, string> } = {},
): Promise<PageResponse> =>
  new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: edgeHeaders(options.headers),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });

export const openPageResponse = (
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const outgoing = request(
      { host: '127.0.0.1', port, path, headers: edgeHeaders(headers), agent: false },
      (response) => {
        pageResponses.add(response);
        resolve(response);
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });

export const pairing = async () => {
  const runtimeToken = createRelayToken();
  const deviceToken = createRelayToken();
  const runtimeTokenHash = await hashRelayToken(runtimeToken);
  const deviceTokenHash = await hashRelayToken(deviceToken);
  return {
    runtimeToken,
    deviceToken,
    runtimeTokenHash,
    deviceTokenHash,
    runtime: await createRelayRegistration({
      role: 'runtime',
      token: runtimeToken,
      peerTokenHash: deviceTokenHash,
    }),
    device: await createRelayRegistration({
      role: 'device',
      token: deviceToken,
      peerTokenHash: runtimeTokenHash,
    }),
  };
};

const running = new Set<RunningRelay>();
const peers = new Set<WebSocket>();

afterEach(async () => {
  for (const socket of peers) socket.terminate();
  peers.clear();
  for (const socket of rawSockets) socket.destroy();
  rawSockets.clear();
  for (const response of pageResponses) response.destroy();
  pageResponses.clear();
  await Promise.all([...running].map((relay) => relay.stop()));
  running.clear();
});

export interface TestRelay {
  readonly relay: RunningRelay;
  readonly clock: ManualClock;
  readonly logLines: string[];
  readonly url: string;
  readonly connect: (headers?: Record<string, string>, query?: string) => Promise<TestPeer>;
  readonly connectFor: (
    registration: Pick<RelayRegistration, 'mailboxId'>,
    headers?: Record<string, string>,
  ) => Promise<TestPeer>;
}

export const startTestRelay = async (
  options: {
    readonly env?: Record<string, string | undefined>;
    readonly admissionCheck?: AdmissionCheck;
    readonly logLines?: string[];
  } = {},
): Promise<TestRelay> => {
  const logLines = options.logLines ?? [];
  const clock = manualClock();
  const relay = await startRelay({
    config: parseRelayConfig({
      STENDAR_RELAY_PORT: '0',
      RELAY_EDGE_SECRET: testEdgeSecret,
      ...options.env,
    }),
    logger: relayLogger((_level, payload) => {
      logLines.push(payload);
    }),
    clock,
    ...(options.admissionCheck === undefined ? {} : { admissionCheck: options.admissionCheck }),
  });
  running.add(relay);
  const url = `ws://127.0.0.1:${String(relay.port)}${RELAY_PATH}`;
  const open = async (address: string, headers?: Record<string, string>): Promise<TestPeer> => {
    const peer = await openPeer(address, headers);
    peers.add(peer.socket);
    return peer;
  };
  return {
    relay,
    clock,
    logLines,
    url,
    connect: (headers, query = '') => open(`${url}${query}`, headers),
    connectFor: (registration, headers) => open(relayConnectionUrl(url, registration), headers),
  };
};
