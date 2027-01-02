import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { MAX_FRAME_BYTES } from '@stendar/relay-channel';
import {
  createRelayRegistration,
  createRelayToken,
  hashRelayToken,
  relayConnectionUrl,
  type RelayConnectionUrl,
} from '@stendar/relay-protocol';
import { webSocketRelayTransport } from '../../src/adapters/relay-websocket.js';

const servers: WebSocketServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
});

const relayThatSends = async (
  messages: readonly (string | Uint8Array)[],
): Promise<RelayConnectionUrl> => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.once('listening', () => {
      resolve();
    });
  });
  server.on('connection', (socket) => {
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
  return relayConnectionUrl(`ws://127.0.0.1:${String(address.port)}/relay`, registration);
};

describe('the relay WebSocket transport', () => {
  it('takes a notice and a frame at the protocol frame limit, and closes the connection on a larger message without reading it', async () => {
    const url = await relayThatSends([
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

  it('reaches a relay by its host name', async () => {
    const url = await relayThatSends(['a notice']);
    const texts: string[] = [];
    const socket = webSocketRelayTransport.connect(url.replace('127.0.0.1', 'localhost'), {
      onOpen: () => {},
      onText: (text) => {
        texts.push(text);
      },
      onBinary: () => {},
      onClose: () => {},
    });

    await vi.waitFor(() => {
      expect(texts).toEqual(['a notice']);
    });
    socket.close();
  });

  it('closes a connection to a host that does not exist without opening it', async () => {
    const events: string[] = [];
    webSocketRelayTransport.connect('ws://absent.invalid/relay', {
      onOpen: () => {
        events.push('open');
      },
      onText: () => {},
      onBinary: () => {},
      onClose: (code) => {
        events.push(`closed ${String(code)}`);
      },
    });

    await vi.waitFor(() => {
      expect(events).toEqual(['closed 1006']);
    });
  });
});
