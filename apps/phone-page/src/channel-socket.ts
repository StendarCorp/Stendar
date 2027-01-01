import {
  encodePhoneMessage,
  parseRuntimeMessage,
  type PhoneRequest,
  type RuntimeMessage,
} from '@stendar/paired-phone-protocol';
import type { AwaitingResponse, ChannelBinding, Session } from '@stendar/relay-channel';
import type { RelayRefusalCode, RelayRegistration } from '@stendar/relay-protocol';

import { schedule } from './clock.js';
import { openRelaySocket, type RelayEvent } from './relay-socket.js';

export type ChannelEvent =
  | { readonly kind: 'peer-offline' }
  | { readonly kind: 'handshaking' }
  | { readonly kind: 'established'; readonly binding: ChannelBinding }
  | { readonly kind: 'handshake-failed' }
  | { readonly kind: 'handshake-unanswered' }
  | { readonly kind: 'message'; readonly message: RuntimeMessage }
  | { readonly kind: 'frame-rejected' }
  | { readonly kind: 'message-unreadable' }
  | { readonly kind: 'closed'; readonly refusal: RelayRefusalCode | null }
  | { readonly kind: 'failed'; readonly error: unknown };

type Sent = 'sent' | 'no-session' | 'seal-failed';

export interface ChannelSocket {
  readonly send: (request: PhoneRequest) => Promise<Sent>;
  readonly sendText: (text: string) => Promise<Sent>;
  readonly close: () => void;
}

type Channel =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'handshaking';
      readonly readResponse: AwaitingResponse['readResponse'];
      readonly cancelDeadline: () => void;
    }
  | { readonly kind: 'established'; readonly session: Session };

const none: Channel = { kind: 'none' };

export const openChannelSocket = (input: {
  readonly relayUrl: string;
  readonly registration: RelayRegistration;
  readonly initiate: () => Promise<AwaitingResponse>;
  readonly handshakeMilliseconds: number;
  readonly onEvent: (event: ChannelEvent) => void;
}): ChannelSocket => {
  let channel: Channel = none;
  let ended = false;
  let work = Promise.resolve();

  const emit = (event: ChannelEvent): void => {
    if (!ended) input.onEvent(event);
  };

  const drop = (): void => {
    if (channel.kind === 'handshaking') channel.cancelDeadline();
    channel = none;
  };

  const serially = (task: () => Promise<void> | void): void => {
    work = work.then(task).catch((error: unknown) => {
      drop();
      emit({ kind: 'failed', error });
    });
  };

  const startHandshake = async (): Promise<void> => {
    emit({ kind: 'handshaking' });
    const started = await input.initiate();
    if (ended) return;
    const handshaking: Channel = {
      kind: 'handshaking',
      readResponse: started.readResponse,
      cancelDeadline: schedule(input.handshakeMilliseconds, () => {
        serially(() => {
          if (channel !== handshaking) return;
          channel = none;
          emit({ kind: 'handshake-unanswered' });
        });
      }),
    };
    channel = handshaking;
    socket.send(started.frame);
  };

  const readFrame = async (frame: Uint8Array): Promise<void> => {
    const current = channel;
    switch (current.kind) {
      case 'none':
        return;
      case 'handshaking': {
        current.cancelDeadline();
        const established = await current.readResponse(frame);
        if (established.kind === 'failed') {
          channel = none;
          emit({ kind: 'handshake-failed' });
          return;
        }
        socket.send(established.frame);
        channel = { kind: 'established', session: established.session };
        emit({ kind: 'established', binding: established.session.binding });
        return;
      }
      case 'established': {
        const opened = await current.session.open(frame);
        if (opened.kind !== 'opened') {
          emit({ kind: 'frame-rejected' });
          return;
        }
        const parsed = parseRuntimeMessage(new TextDecoder().decode(opened.plaintext));
        emit(
          parsed.kind === 'message'
            ? { kind: 'message', message: parsed.message }
            : { kind: 'message-unreadable' },
        );
        return;
      }
    }
  };

  const handle = async (event: RelayEvent): Promise<void> => {
    switch (event.kind) {
      case 'peer':
        drop();
        if (event.online) await startHandshake();
        else emit({ kind: 'peer-offline' });
        return;
      case 'frame':
        await readFrame(event.frame);
        return;
      case 'closed':
        drop();
        emit({ kind: 'closed', refusal: event.refusal });
        return;
    }
  };

  const socket = openRelaySocket({
    relayUrl: input.relayUrl,
    registration: input.registration,
    onEvent: (event) => {
      serially(() => handle(event));
    },
  });

  const sendText = async (text: string): Promise<Sent> => {
    if (channel.kind !== 'established') return 'no-session';
    const sealed = await channel.session.seal(new TextEncoder().encode(text));
    if (sealed.kind !== 'sealed') return 'seal-failed';
    socket.send(sealed.frame);
    return 'sent';
  };

  return {
    send: (request) => sendText(encodePhoneMessage(request)),
    sendText,
    close: () => {
      ended = true;
      drop();
      socket.close();
    },
  };
};
