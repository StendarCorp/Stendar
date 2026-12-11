import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { Socket } from 'node:net';
import type {
  CoinbaseExchange,
  CoinbaseExchangeRequest,
} from '@stendar/verification-venue/coinbase';

import { fakeCoinbaseRoute } from './routing.js';

const fakeCoinbaseRequestMaximumBytes = 65_536;

export interface FakeCoinbaseDiagnostic {
  readonly outcome: 'answered' | 'held' | 'reset' | 'refused';
  readonly host: string;
  readonly method: string;
  readonly path: string;
  readonly status: number | null;
  readonly detail?: string;
}

export interface BoundFakeCoinbase {
  readonly port: number;
  readonly answerFrom: (input: {
    readonly exchange: CoinbaseExchange;
    readonly onDiagnostic: (diagnostic: FakeCoinbaseDiagnostic) => void;
  }) => void;
  readonly close: () => Promise<void>;
}

const headerValues = (incoming: IncomingMessage): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (typeof value === 'string') headers[name] = value;
    if (Array.isArray(value)) headers[name] = value.join(', ');
  }
  return headers;
};

const servedMethod = (method: string | undefined): CoinbaseExchangeRequest['method'] | null =>
  method === 'GET' || method === 'POST' ? method : null;

const readBody = (incoming: IncomingMessage): Promise<string | null> =>
  new Promise<string | null>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    incoming.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > fakeCoinbaseRequestMaximumBytes) {
        incoming.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    incoming.once('end', () => {
      resolve(chunks.length === 0 ? null : Buffer.concat(chunks).toString('utf8'));
    });
    incoming.once('error', (cause) => {
      reject(cause);
    });
  });

const refuse = (input: {
  readonly response: ServerResponse;
  readonly diagnostic: FakeCoinbaseDiagnostic;
  readonly onDiagnostic: (diagnostic: FakeCoinbaseDiagnostic) => void;
}): void => {
  input.onDiagnostic(input.diagnostic);
  input.response.writeHead(input.diagnostic.status ?? 502, { 'content-type': 'text/plain' });
  input.response.end(`${input.diagnostic.detail ?? 'the fake Coinbase exchange refused'}\n`);
};

export const bindFakeCoinbase = async (input: {
  readonly bindAddress: string;
  readonly port: number;
  readonly certificatePem: string;
  readonly privateKeyPem: string;
}): Promise<BoundFakeCoinbase> => {
  const sockets = new Set<Socket>();
  const server: Server = createServer({
    cert: input.certificatePem,
    key: input.privateKeyPem,
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(input.port, input.bindAddress, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    throw new Error('the fake Coinbase exchange did not bind a port');
  }
  return {
    port: address.port,
    answerFrom: ({ exchange, onDiagnostic }) => {
      server.on('request', (incoming: IncomingMessage, response: ServerResponse) => {
        void (async () => {
          const host = (incoming.headers.host ?? '').toLowerCase();
          const target = new URL(incoming.url ?? '/', 'https://fake-coinbase.invalid');
          const method = servedMethod(incoming.method);
          const route = fakeCoinbaseRoute({ host, path: target.pathname });
          const body = await readBody(incoming);
          if (method === null || route.kind === 'unroutable') {
            refuse({
              response,
              onDiagnostic,
              diagnostic: {
                outcome: 'refused',
                host,
                method: incoming.method ?? '',
                path: target.pathname,
                status: 502,
                detail:
                  route.kind === 'unroutable'
                    ? route.detail
                    : `${incoming.method ?? ''} is not a method the Coinbase API uses`,
              },
            });
            return;
          }
          if (body === null && incoming.headers['content-length'] !== undefined) {
            refuse({
              response,
              onDiagnostic,
              diagnostic: {
                outcome: 'refused',
                host,
                method,
                path: target.pathname,
                status: 413,
                detail: `a request body over ${fakeCoinbaseRequestMaximumBytes} bytes`,
              },
            });
            return;
          }
          const reply = exchange.serve({
            host,
            method,
            path: route.path,
            query: [...target.searchParams],
            headers: headerValues(incoming),
            body,
          });
          switch (reply.kind) {
            case 'respond':
              onDiagnostic({
                outcome: 'answered',
                host,
                method,
                path: target.pathname,
                status: reply.response.status,
              });
              response.writeHead(reply.response.status, { ...reply.response.headers });
              response.end(reply.response.body);
              return;
            case 'hold':
              onDiagnostic({
                outcome: 'held',
                host,
                method,
                path: target.pathname,
                status: null,
              });
              return;
            case 'reset':
              onDiagnostic({
                outcome: 'reset',
                host,
                method,
                path: target.pathname,
                status: null,
                detail: reply.fault,
              });
              incoming.socket.destroy();
              return;
          }
        })();
      });
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
};
