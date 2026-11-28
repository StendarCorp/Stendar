import {
  encodePairingProof,
  PAIRED_PHONE_PROTOCOL_VERSION,
  TERMINAL_CODE_ATTEMPTS,
  type PairingCode,
  type TerminalCode,
} from '@stendar/paired-phone-protocol';
import {
  initiatePairingHandshake,
  offerCode,
  x25519PublicKey,
  type ChannelBinding,
  type CodeConfirmation,
  type CodeOffer,
  type StaticKey,
} from '@stendar/relay-channel';
import {
  createRelayRegistration,
  type RelayToken,
  type RelayTokenHash,
} from '@stendar/relay-protocol';

import { openChannelSocket, type ChannelEvent, type ChannelSocket } from './channel-socket.js';

export const PAIRING_HANDSHAKE_MILLISECONDS = 20_000;

export type CodeEntry = 'ready' | 'checking' | 'wrong';

export type PairingProgress =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'waiting-for-stendar' }
  | { readonly kind: 'enter-code'; readonly attemptsLeft: number; readonly entry: CodeEntry };

export type PairingFailure =
  | 'code-not-open'
  | 'handshake-failed'
  | 'wrong-code'
  | 'not-from-terminal'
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
  | { readonly kind: 'joining' | 'handshaking' | 'over' }
  | { readonly kind: 'entering'; readonly attemptsLeft: number; readonly binding: ChannelBinding }
  | {
      readonly kind: 'offering';
      readonly attemptsLeft: number;
      readonly binding: ChannelBinding;
    }
  | {
      readonly kind: 'sharing';
      readonly attemptsLeft: number;
      readonly binding: ChannelBinding;
      readonly offer: CodeOffer;
    }
  | {
      readonly kind: 'answered';
      readonly attemptsLeft: number;
      readonly binding: ChannelBinding;
      readonly offer: CodeOffer;
    }
  | {
      readonly kind: 'confirming';
      readonly attemptsLeft: number;
      readonly binding: ChannelBinding;
      readonly confirmation: CodeConfirmation;
    };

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

    let entriesLeft = TERMINAL_CODE_ATTEMPTS;

    const awaitCode = (
      attemptsLeft: number,
      binding: ChannelBinding,
      entry: Exclude<CodeEntry, 'checking'>,
    ): void => {
      step = { kind: 'entering', attemptsLeft, binding };
      onProgress({ kind: 'enter-code', attemptsLeft, entry });
    };

    const sendProof = async (text: string): Promise<boolean> =>
      channel !== null && (await channel.sendText(text)) === 'sent';

    const sendShare = async (entered: TerminalCode, offering: Step): Promise<void> => {
      if (offering.kind !== 'offering') return;
      const offer = await offerCode({ code: entered, binding: offering.binding });
      if (step !== offering) return;
      const sharing: Step = { ...offering, kind: 'sharing', offer };
      step = sharing;
      const sent = await sendProof(
        encodePairingProof({
          version: PAIRED_PHONE_PROTOCOL_VERSION,
          type: 'code-share',
          share: offer.share,
        }),
      );
      if (!sent && step === sharing) failed('connection-lost');
    };

    enterCode = (entered) => {
      if (step.kind !== 'entering' || entriesLeft === 0) return;
      entriesLeft -= 1;
      const offering: Step = { ...step, kind: 'offering' };
      step = offering;
      onProgress({ kind: 'enter-code', attemptsLeft: offering.attemptsLeft, entry: 'checking' });
      sendShare(entered, offering).catch(broke);
    };

    const confirmAnswer = async (
      sharing: Extract<Step, { readonly kind: 'sharing' }>,
      share: Uint8Array<ArrayBuffer>,
    ): Promise<void> => {
      const answered: Step = { ...sharing, kind: 'answered' };
      step = answered;
      const confirmation = await sharing.offer.confirm(share);
      if (step !== answered) return;
      if (confirmation.kind === 'invalid-share') {
        failed('handshake-failed');
        return;
      }
      const confirming: Step = {
        kind: 'confirming',
        attemptsLeft: answered.attemptsLeft,
        binding: answered.binding,
        confirmation,
      };
      step = confirming;
      const sent = await sendProof(
        encodePairingProof({
          version: PAIRED_PHONE_PROTOCOL_VERSION,
          type: 'code-confirmation',
          tag: confirmation.tag,
        }),
      );
      if (!sent && step === confirming) failed('connection-lost');
    };

    const confirmAssignment = async (
      confirming: Extract<Step, { readonly kind: 'confirming' }>,
      assignment: Extract<
        Extract<ChannelEvent, { readonly kind: 'message' }>['message'],
        { readonly type: 'mailbox-assignment' }
      >,
    ): Promise<void> => {
      step = { kind: 'over' };
      const confirmed = await confirming.confirmation.answerConfirms(assignment.confirmation);
      if (!confirmed) {
        failed('not-from-terminal');
        return;
      }
      end({
        kind: 'paired',
        deviceToken: assignment.deviceToken,
        runtimeTokenHash: assignment.runtimeTokenHash,
      });
    };

    const received = (message: Extract<ChannelEvent, { readonly kind: 'message' }>['message']) => {
      if (step.kind === 'sharing' && message.type === 'code-answer') {
        confirmAnswer(step, message.share).catch(broke);
        return;
      }
      if (step.kind !== 'confirming') {
        failed('handshake-failed');
        return;
      }
      if (message.type === 'terminal-code-refused') {
        const attemptsLeft = Math.min(message.attemptsLeft, entriesLeft);
        if (attemptsLeft === 0) failed('wrong-code');
        else awaitCode(attemptsLeft, step.binding, 'wrong');
        return;
      }
      if (message.type !== 'mailbox-assignment') {
        failed('handshake-failed');
        return;
      }
      confirmAssignment(step, message).catch(broke);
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
          if (step.kind !== 'handshaking') {
            failed('handshake-failed');
            return;
          }
          awaitCode(entriesLeft, event.binding, 'ready');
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
