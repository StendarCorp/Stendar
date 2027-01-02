import { Buffer } from 'node:buffer';
import { MAX_FRAME_BYTES } from '@stendar/relay-channel';
import type { RelayConnectionUrl } from '@stendar/relay-protocol';
import { WebSocket, type RawData } from 'ws';

export interface RelaySocketEvents {
  readonly onOpen: () => void;
  readonly onText: (text: string) => void;
  readonly onBinary: (bytes: Uint8Array) => void;
  readonly onClose: (code: number) => void;
}

export interface RelaySocket {
  readonly sendText: (text: string) => boolean;
  readonly sendBinary: (bytes: Uint8Array) => boolean;
  readonly close: () => void;
}

export interface RelayTransport {
  readonly connect: (url: RelayConnectionUrl, events: RelaySocketEvents) => RelaySocket;
}

const NORMAL_CLOSURE = 1_000;

const messageBytes = (data: RawData): Buffer =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

export const webSocketRelayTransport: RelayTransport = {
  connect: (url, events) => {
    const socket = new WebSocket(url, {
      maxPayload: MAX_FRAME_BYTES,
      rejectUnauthorized: true,
    });
    socket.binaryType = 'nodebuffer';
    socket.on('open', () => {
      events.onOpen();
    });
    socket.on('message', (data: RawData, isBinary: boolean) => {
      const bytes = messageBytes(data);
      if (isBinary) events.onBinary(new Uint8Array(bytes));
      else events.onText(bytes.toString('utf8'));
    });
    socket.on('error', () => {
      socket.close();
    });
    socket.on('close', (code: number) => {
      events.onClose(code);
    });
    const sendable = (): boolean => socket.readyState === WebSocket.OPEN;
    return {
      sendText: (text) => {
        if (!sendable()) return false;
        socket.send(text);
        return true;
      },
      sendBinary: (bytes) => {
        if (!sendable()) return false;
        socket.send(Uint8Array.from(bytes), { binary: true });
        return true;
      },
      close: () => {
        if (socket.readyState === WebSocket.CONNECTING || sendable()) {
          socket.close(NORMAL_CLOSURE);
        }
      },
    };
  },
};
