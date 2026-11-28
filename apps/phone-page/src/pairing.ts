import {
  encodeTerminalCodeEntry,
  PAIRED_PHONE_PROTOCOL_VERSION,
  TERMINAL_CODE_ATTEMPTS,
  type PairingCode,
  type TerminalCode,
} from '@stendar/paired-phone-protocol';
import { initiatePairingHandshake, x25519PublicKey, type StaticKey } from '@stendar/relay-channel';
import {
  createRelayRegistration,
  type RelayToken,
  type RelayTokenHash,
} from '@stendar/relay-protocol';

import { openChannelSocket, type ChannelEvent, type ChannelSocket } from './channel-socket.js';

export const PAIRING_HANDSHAKE_MILLISECONDS = 20_000;

export type PairingProgress =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'waiting-for-stendar' }
  | {
      readonly kind: 'enter-code';
      readonly attemptsLeft: number;
      readonly entry: 'ready' | 'checking' | 'wrong';
    };

export type PairingFailure =
  | 'code-not-open'
  | 'handshake-failed'
  | 'wrong-code'
  | 'no-answer'
  | 'ended-by-stendar'
  | 'connection-lost'
  | 'relay-refused';

export type PairingOutcome =
  | {
      readonly kind: 'paired';
      readonly deviceToken: RelayToken;
      readonly runtimeTokenHash: RelayTokenHash;
    }
  | { readonly kind: 'failed'; readonly reason: PairingFailure };

type Step =
  | { readonly kind: 'joining' | 'handshaking' | 'checking' | 'over' }
  | { readonly kind: 'entering'; readonly attemptsLeft: number };

export interface Pairing {
  readonly outcome: Promise<PairingOutcome>;
  readonly enterCode: (code: TerminalCode) => void;
}

export const pairWithCode = (input: {
  readonly code: PairingCode;
  readonly staticKey: StaticKey;
  readonly onProgress: (progress: PairingProgress) => void;
  readonly handshakeMilliseconds?: number;
}): Pairing => {
  const { code, staticKey, onProgress } = input;
  let enterCode: (entered: TerminalCode) => void = () => {};
  const outcome = new Promise<PairingOutcome>((settle, fail) => {
    let step: Step = { kind: 'joining' };

    const end = (ended: PairingOutcome): void => {
      step = { kind: 'over' };
      channel?.close();
      settle(ended);
    };
    const failed = (reason: PairingFailure): void => {
      end({ kind: 'failed', reason });
    };

    const broke = (error: unknown): void => {
      step = { kind: 'over' };
      channel?.close();
      fail(error instanceof Error ? error : new Error(String(error)));
    };

    const awaitCode = (attemptsLeft: number, entry: 'ready' | 'wrong'): void => {
      step = { kind: 'entering', attemptsLeft };
      onProgress({ kind: 'enter-code', attemptsLeft, entry });
    };

    const sendCode = async (entered: TerminalCode, attemptsLeft: number): Promise<void> => {
      if (channel === null) return;
      step = { kind: 'checking' };
      onProgress({ kind: 'enter-code', attemptsLeft, entry: 'checking' });
      const sent = await channel.sendText(
        encodeTerminalCodeEntry({
          version: PAIRED_PHONE_PROTOCOL_VERSION,
          type: 'terminal-code',
          code: entered,
        }),
      );
      if (sent !== 'sent' && step.kind === 'checking') failed('connection-lost');
    };

    enterCode = (entered) => {
      if (step.kind !== 'entering') return;
      sendCode(entered, step.attemptsLeft).catch(broke);
    };

    const received = (message: Extract<ChannelEvent, { readonly kind: 'message' }>['message']) => {
      if (step.kind !== 'checking') {
        failed('handshake-failed');
        return;
      }
      switch (message.type) {
        case 'terminal-code-refused':
          if (message.attemptsLeft === 0) failed('wrong-code');
          else awaitCode(message.attemptsLeft, 'wrong');
          return;
        case 'mailbox-assignment':
          end({
            kind: 'paired',
            deviceToken: message.deviceToken,
            runtimeTokenHash: message.runtimeTokenHash,
          });
          return;
        default:
          failed('handshake-failed');
      }
    };

    const handle = (event: ChannelEvent): void => {
      if (step.kind === 'over') return;
      switch (event.kind) {
        case 'peer-offline':
          if (step.kind === 'joining') onProgress({ kind: 'waiting-for-stendar' });
          else failed('ended-by-stendar');
          return;
        case 'handshaking':
          step = { kind: 'handshaking' };
          return;
        case 'established':
          awaitCode(TERMINAL_CODE_ATTEMPTS, 'ready');
          return;
        case 'handshake-failed':
        case 'frame-rejected':
        case 'message-unreadable':
          failed('handshake-failed');
          return;
        case 'handshake-unanswered':
          failed('no-answer');
          return;
        case 'message':
          received(event.message);
          return;
        case 'closed':
          if (event.refusal === 'MAILBOX_NOT_OPEN') failed('code-not-open');
          else failed(event.refusal === null ? 'connection-lost' : 'relay-refused');
          return;
        case 'failed':
          broke(event.error);
          return;
      }
    };

    let channel: ChannelSocket | null = null;
    onProgress({ kind: 'connecting' });
    createRelayRegistration({
      role: 'device',
      token: code.deviceToken,
      peerTokenHash: code.runtimeTokenHash,
    })
      .then((registration) => {
        channel = openChannelSocket({
          url: code.relayUrl,
          registration,
          initiate: () =>
            initiatePairingHandshake({
              pairingSecret: code.pairingSecret,
              staticKey,
              responderKey: x25519PublicKey(code.responderKey),
            }),
          handshakeMilliseconds: input.handshakeMilliseconds ?? PAIRING_HANDSHAKE_MILLISECONDS,
          onEvent: handle,
        });
      })
      .catch(broke);
  });
  return {
    outcome,
    enterCode: (entered) => {
      enterCode(entered);
    },
  };
};
