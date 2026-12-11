import { randomBytes } from 'node:crypto';
import { createServer, request, type ClientRequest, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

import { parseRelayConfig, startRelay, type RunningRelay } from '@stendar/relay';

const loopback = '127.0.0.1';
const upstreamSockets = new WeakSet<Socket>();

export const isRelayEdgeFixtureUpstream = (socket: Socket): boolean => upstreamSockets.has(socket);

export const startRelayEdgeFixture = async ({
  port = 0,
  env = {},
  logger,
}: {
  readonly port?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly logger: Parameters<typeof startRelay>[0]['logger'];
}): Promise<RunningRelay> => {
  const secret = randomBytes(32).toString('base64url');
  const relay = await startRelay({
    config: parseRelayConfig({
      ...env,
      STENDAR_RELAY_HOST: loopback,
      STENDAR_RELAY_PORT: '0',
      RELAY_EDGE_SECRET: secret,
    }),
    logger,
  });

  const forward = (incoming: IncomingMessage): ClientRequest | undefined => {
    const path = incoming.url;
    if (path === undefined || !path.startsWith('/')) return undefined;
    const upstream = request({
      hostname: loopback,
      port: relay.port,
      method: incoming.method,
      path,
      agent: false,
      headers: { ...incoming.headers, 'x-relay-edge-secret': secret },
    });
    upstream.once('socket', (socket) => {
      upstreamSockets.add(socket);
    });
    return upstream;
  };

  const edge = createServer((incoming, response) => {
    const upstream = forward(incoming);
    if (upstream === undefined) {
      response.writeHead(400).end();
      return;
    }
    upstream.once('response', (reply) => {
      reply.once('error', () => {
        response.destroy();
      });
      response.writeHead(reply.statusCode ?? 502, reply.rawHeaders);
      reply.pipe(response);
    });
    upstream.once('error', () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    response.once('close', () => {
      upstream.destroy();
    });
    incoming.pipe(upstream);
  });

  edge.on('upgrade', (incoming, client, head) => {
    const upstream = forward(incoming);
    if (upstream === undefined) {
      client.destroy();
      return;
    }
    client.on('error', () => {
      client.destroy();
    });
    client.once('close', () => {
      upstream.destroy();
    });
    upstream.once('error', () => {
      client.destroy();
    });
    upstream.once('response', (reply) => {
      reply.once('error', () => {
        client.destroy();
      });
      reply.resume();
      client.end(
        `HTTP/1.1 ${String(reply.statusCode ?? 502)} ${reply.statusMessage ?? ''}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    });
    upstream.once('upgrade', (reply, socket, firstFrame) => {
      if (client.destroyed) {
        socket.destroy();
        return;
      }
      client.once('close', () => {
        socket.destroy();
      });
      socket.on('error', () => {
        client.destroy();
      });
      socket.once('close', () => {
        client.destroy();
      });
      const headers: string[] = [];
      for (let i = 0; i < reply.rawHeaders.length; i += 2) {
        headers.push(`${reply.rawHeaders[i]}: ${reply.rawHeaders[i + 1]}`);
      }
      client.write(['HTTP/1.1 101 Switching Protocols', ...headers, '', ''].join('\r\n'));
      if (firstFrame.length > 0) client.write(firstFrame);
      if (head.length > 0) socket.write(head);
      client.pipe(socket).pipe(client);
    });
    upstream.end();
  });

  const clients = new Set<Socket>();
  edge.on('connection', (socket) => {
    clients.add(socket);
    socket.once('close', () => {
      clients.delete(socket);
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      edge.once('error', reject);
      edge.listen(port, loopback, () => {
        edge.off('error', reject);
        resolve();
      });
    });
  } catch (cause) {
    await relay.stop();
    throw cause;
  }

  const address = edge.address();
  if (address === null || typeof address === 'string') {
    edge.close();
    await relay.stop();
    throw new Error('the relay edge fixture did not open a loopback port');
  }

  let stopping: Promise<void> | undefined;
  const stop = async (): Promise<void> => {
    const closing = new Promise<void>((resolve) => {
      edge.close(() => resolve());
    });
    for (const client of clients) client.destroy();
    await closing;
    await relay.stop();
  };
  return { port: address.port, stop: () => (stopping ??= stop()) };
};
