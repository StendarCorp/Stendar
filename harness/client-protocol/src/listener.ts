import { connect } from 'node:net';
import { ClientProtocolTransportNotSent, nothingListensAt } from './index.js';

export type ListenerObservation =
  | { readonly kind: 'answers' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unknown'; readonly detail: string };

export const observeListenerAt = (
  socketPath: string,
  signal: AbortSignal,
): Promise<ListenerObservation> =>
  new Promise((resolve) => {
    const socket = connect({ path: socketPath, signal });
    socket.once('connect', () => {
      socket.destroy();
      resolve({ kind: 'answers' });
    });
    socket.once('error', (cause) => {
      resolve(
        nothingListensAt(
          socketPath,
          new ClientProtocolTransportNotSent({ reason: 'connect', cause }),
        )
          ? { kind: 'absent' }
          : { kind: 'unknown', detail: cause.message },
      );
    });
  });
