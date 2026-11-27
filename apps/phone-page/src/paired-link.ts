import {
  PAIRED_PHONE_PROTOCOL_VERSION,
  pairedPhonePrologue,
  type PhoneRequest,
  type RuntimeMessage,
} from '@stendar/paired-phone-protocol';
import { initiateHandshake, x25519PublicKey, type StaticKey } from '@stendar/relay-channel';
import {
  createRelayRegistration,
  deriveMailboxId,
  hashRelayToken,
  type RelayToken,
  type RelayTokenHash,
} from '@stendar/relay-protocol';

import { openChannelSocket, type ChannelEvent, type ChannelSocket } from './channel-socket.js';
import { schedule } from './clock.js';

export type LinkStatus =
  | 'connecting'
  | 'stendar-offline'
  | 'handshaking'
  | 'connected'
  | 'handshake-failed';

type WithoutEnvelope<Request> = Request extends unknown
  ? Omit<Request, 'version' | 'requestId'>
  : never;

export type PhoneQuestion = WithoutEnvelope<PhoneRequest>;

export type Answer =
  | { readonly kind: 'answered'; readonly message: RuntimeMessage }
  | { readonly kind: 'unanswered' };

export interface LinkTarget {
  readonly relayUrl: string;
  readonly responderKey: Uint8Array;
  readonly deviceToken: RelayToken;
  readonly runtimeTokenHash: RelayTokenHash;
}

export interface LinkTiming {
  readonly answerMilliseconds: number;
  readonly handshakeMilliseconds: number;
  readonly reconnectBaseMilliseconds: number;
  readonly reconnectCapMilliseconds: number;
}

export const LINK_TIMING: LinkTiming = {
  answerMilliseconds: 20_000,
  handshakeMilliseconds: 20_000,
  reconnectBaseMilliseconds: 1_000,
  reconnectCapMilliseconds: 60_000,
};

export interface PairedLink {
  readonly ask: (question: PhoneQuestion) => Promise<Answer>;
  readonly wake: () => void;
  readonly stop: () => void;
}

const MAXIMUM_BACKOFF_EXPONENT = 16;

const unanswered: Answer = { kind: 'unanswered' };

export const openPairedLink = (input: {
  readonly target: LinkTarget;
  readonly staticKey: StaticKey;
  readonly onStatus: (status: LinkStatus) => void;
  readonly onFailure: (error: unknown) => void;
  readonly timing?: LinkTiming;
}): PairedLink => {
  const { target, staticKey } = input;
  const timing = input.timing ?? LINK_TIMING;
  const responderKey = x25519PublicKey(target.responderKey);
  let stopped = false;
  let channel: ChannelSocket | null = null;
  let connected = false;
  let attempt = 0;
  let cancelRetry: (() => void) | null = null;
  let lastRequest = 0;
  const pending = new Map<string, (answer: Answer) => void>();
  const prepared = (async () => {
    const registration = await createRelayRegistration({
      role: 'device',
      token: target.deviceToken,
      peerTokenHash: target.runtimeTokenHash,
    });
    const mailboxId = await deriveMailboxId({
      runtimeTokenHash: target.runtimeTokenHash,
      deviceTokenHash: await hashRelayToken(target.deviceToken),
    });
    return { registration, prologue: pairedPhonePrologue(mailboxId) };
  })();

  const status = (next: LinkStatus): void => {
    if (!stopped) input.onStatus(next);
  };

  const dropPending = (): void => {
    for (const settle of [...pending.values()]) settle(unanswered);
  };

  const disconnect = (): void => {
    connected = false;
    channel?.close();
    channel = null;
    dropPending();
  };

  const stop = (): void => {
    stopped = true;
    cancelRetry?.();
    cancelRetry = null;
    disconnect();
  };

  const failWith = (error: unknown): void => {
    if (stopped) return;
    stop();
    input.onFailure(error);
  };

  const retryLater = (): void => {
    if (stopped || cancelRetry !== null) return;
    const ceiling = Math.min(
      timing.reconnectCapMilliseconds,
      timing.reconnectBaseMilliseconds * 2 ** Math.min(attempt, MAXIMUM_BACKOFF_EXPONENT),
    );
    attempt += 1;
    cancelRetry = schedule(Math.floor(Math.random() * ceiling), () => {
      cancelRetry = null;
      connect();
    });
  };

  const restart = (next: LinkStatus): void => {
    disconnect();
    status(next);
    retryLater();
  };

  const handle = (from: ChannelSocket, event: ChannelEvent): void => {
    if (from !== channel) return;
    switch (event.kind) {
      case 'peer-offline':
        connected = false;
        dropPending();
        status('stendar-offline');
        return;
      case 'handshaking':
        connected = false;
        dropPending();
        status('handshaking');
        return;
      case 'established':
        connected = true;
        attempt = 0;
        status('connected');
        return;
      case 'handshake-failed':
        restart('handshake-failed');
        return;
      case 'handshake-unanswered':
      case 'frame-rejected':
        restart('connecting');
        return;
      case 'message-unreadable':
        return;
      case 'message': {
        const { message } = event;
        if ('requestId' in message && message.requestId !== null) {
          pending.get(message.requestId)?.({ kind: 'answered', message });
        }
        return;
      }
      case 'closed':
        restart(event.refusal === 'MAILBOX_NOT_OPEN' ? 'stendar-offline' : 'connecting');
        return;
      case 'failed':
        if (event.error instanceof DOMException) restart('connecting');
        else failWith(event.error);
        return;
    }
  };

  const connect = (): void => {
    if (stopped) return;
    status('connecting');
    prepared
      .then(({ registration, prologue }) => {
        if (stopped) return;
        const opened = openChannelSocket({
          url: target.relayUrl,
          registration,
          initiate: () => initiateHandshake({ prologue, staticKey, responderKey }),
          handshakeMilliseconds: timing.handshakeMilliseconds,
          onEvent: (event) => {
            handle(opened, event);
          },
        });
        channel = opened;
      })
      .catch(failWith);
  };

  connect();

  return {
    ask: async (question) => {
      const current = channel;
      if (current === null || !connected) return unanswered;
      lastRequest += 1;
      const requestId = `r${String(lastRequest)}`;
      const answer = new Promise<Answer>((settle) => {
        const cancelTimeout = schedule(timing.answerMilliseconds, () => {
          if (pending.has(requestId) && current === channel) restart('connecting');
        });
        pending.set(requestId, (result) => {
          cancelTimeout();
          pending.delete(requestId);
          settle(result);
        });
      });
      const request: PhoneRequest = {
        ...question,
        version: PAIRED_PHONE_PROTOCOL_VERSION,
        requestId,
      };
      const sent = await current.send(request);
      if (sent === 'seal-failed' && current === channel) restart('connecting');
      else if (sent !== 'sent') pending.get(requestId)?.(unanswered);
      return answer;
    },
    wake: () => {
      if (cancelRetry === null) return;
      cancelRetry();
      cancelRetry = null;
      attempt = 0;
      connect();
    },
    stop,
  };
};
