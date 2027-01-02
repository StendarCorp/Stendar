import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { MAX_FRAME_BYTES } from '@stendar/relay-channel';
import {
  createRelayRegistration,
  createRelayToken,
  hashRelayToken,
  relayConnectionUrl,
  type RelayConnectionUrl,
} from '@stendar/relay-protocol';
import { webSocketRelayTransport } from '../../src/adapters/relay-websocket.js';
import { tlsIdentity, type TlsIdentity } from '../../../../tests/tls-identity.js';

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const relayThatSends = async (
  messages: readonly (string | Uint8Array)[],
  identity?: TlsIdentity,
): Promise<{ readonly url: RelayConnectionUrl; readonly connections: () => number }> => {
  const server = identity === undefined ? createHttpServer() : createHttpsServer(identity);
  const relay = new WebSocketServer({ server });
  closers.push(async () => {
    for (const client of relay.clients) client.terminate();
    relay.close();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeAllConnections();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  let connections = 0;
  relay.on('connection', (socket) => {
    connections += 1;
    for (const message of messages) {
      if (typeof message === 'string') socket.send(message);
      else socket.send(message, { binary: true });
    }
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the test relay did not open a port');
  }
  const registration = await createRelayRegistration({
    role: 'runtime',
    token: createRelayToken(),
    peerTokenHash: await hashRelayToken(createRelayToken()),
  });
  const scheme = identity === undefined ? 'ws' : 'wss';
  return {
    url: relayConnectionUrl(`${scheme}://127.0.0.1:${String(address.port)}/relay`, registration),
    connections: () => connections,
  };
};

describe('the relay WebSocket transport', () => {
  it('takes a notice and a frame at the protocol frame limit, and closes the connection on a larger message without reading it', async () => {
    const { url } = await relayThatSends([
      'a notice',
      new Uint8Array(MAX_FRAME_BYTES).fill(7),
      new Uint8Array(MAX_FRAME_BYTES + 1).fill(9),
    ]);
    const texts: string[] = [];
    const frames: number[] = [];
    const closes: number[] = [];
    const socket = webSocketRelayTransport.connect(url, {
      onOpen: () => {},
      onText: (text) => {
        texts.push(text);
      },
      onBinary: (bytes) => {
        frames.push(bytes.length);
      },
      onClose: (code) => {
        closes.push(code);
      },
    });

    await vi.waitFor(() => {
      expect(closes).toHaveLength(1);
    });

    expect(texts).toEqual(['a notice']);
    expect(frames).toEqual([MAX_FRAME_BYTES]);
    socket.close();
  });

  it('closes without opening when the certificate of the relay is not trusted', async () => {
    const identity = tlsIdentity('IP:127.0.0.1');
    const { url, connections } = await relayThatSends(['a notice'], identity);
    const seen: unknown[] = [];
    const socket = webSocketRelayTransport.connect(url, {
      onOpen: () => {
        seen.push('open');
      },
      onText: (text) => {
        seen.push(text);
      },
      onBinary: (bytes) => {
        seen.push(bytes);
      },
      onClose: (code) => {
        seen.push({ closed: code });
      },
    });

    await vi.waitFor(() => {
      expect(seen).not.toEqual([]);
    });

    expect(socket.sendText('a message')).toBe(false);
    expect(seen).toEqual([{ closed: 1_006 }]);
    expect(connections()).toBe(0);

    const trusting = new WebSocket(url, { ca: identity.cert, rejectUnauthorized: true });
    const notice = await new Promise<unknown>((resolve, reject) => {
      trusting.once('message', resolve);
      trusting.once('error', reject);
    });
    expect(notice).toEqual(Buffer.from('a notice'));
    expect(connections()).toBe(1);
  });
});
