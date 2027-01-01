import {
  parseRelayNotice,
  relayConnectionUrl,
  type RelayRefusalCode,
  type RelayRegistration,
} from '@stendar/relay-protocol';

export type RelayEvent =
  | { readonly kind: 'peer'; readonly online: boolean }
  | { readonly kind: 'frame'; readonly frame: Uint8Array }
  | { readonly kind: 'closed'; readonly refusal: RelayRefusalCode | null };

export interface RelaySocket {
  readonly send: (frame: Uint8Array) => void;
  readonly close: () => void;
}

export const openRelaySocket = (input: {
  readonly relayUrl: string;
  readonly registration: RelayRegistration;
  readonly onEvent: (event: RelayEvent) => void;
}): RelaySocket => {
  const socket = new WebSocket(relayConnectionUrl(input.relayUrl, input.registration));
  socket.binaryType = 'arraybuffer';
  let registered = false;
  let refusal: RelayRefusalCode | null = null;
  let ended = false;
  const emit = (event: RelayEvent): void => {
    if (!ended) input.onEvent(event);
  };
  socket.addEventListener('open', () => {
    socket.send(JSON.stringify(input.registration));
  });
  socket.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (event.data instanceof ArrayBuffer) {
      if (registered) emit({ kind: 'frame', frame: new Uint8Array(event.data) });
      return;
    }
    if (typeof event.data !== 'string') return;
    const parsed = parseRelayNotice(event.data);
    if (parsed.kind !== 'notice') return;
    const { notice } = parsed;
    switch (notice.type) {
      case 'registered':
        registered = true;
        emit({ kind: 'peer', online: notice.peer === 'online' });
        return;
      case 'peer':
        emit({ kind: 'peer', online: notice.peer === 'online' });
        return;
      case 'error':
        if (notice.code !== 'PEER_OFFLINE') refusal = notice.code;
        return;
    }
  });
  socket.addEventListener('close', () => {
    emit({ kind: 'closed', refusal });
    ended = true;
  });
  return {
    send: (frame) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(Uint8Array.from(frame));
    },
    close: () => {
      ended = true;
      socket.close();
    },
  };
};
