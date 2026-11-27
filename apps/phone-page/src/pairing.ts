import type { PairingCode } from '@stendar/paired-phone-protocol';
import { initiatePairingHandshake, x25519PublicKey, type StaticKey } from '@stendar/relay-channel';
import {
  createRelayRegistration,
  type RelayToken,
  type RelayTokenHash,
} from '@stendar/relay-protocol';

import { openChannelSocket, type ChannelEvent } from './channel-socket.js';

export const PAIRING_HANDSHAKE_MILLISECONDS = 20_000;

export type PairingProgress =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'waiting-for-stendar' }
  | { readonly kind: 'compare-digits'; readonly sas: string };

export type PairingFailure =
  | 'code-not-open'
  | 'handshake-failed'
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

type Step = 'joining' | 'handshaking' | 'comparing' | 'over';

export const pairWithCode = async (input: {
  readonly code: PairingCode;
  readonly staticKey: StaticKey;
  readonly onProgress: (progress: PairingProgress) => void;
  readonly handshakeMilliseconds?: number;
}): Promise<PairingOutcome> => {
  const { code, staticKey, onProgress } = input;
  const registration = await createRelayRegistration({
    role: 'device',
    token: code.deviceToken,
    peerTokenHash: code.runtimeTokenHash,
  });
  return new Promise<PairingOutcome>((settle, fail) => {
    let step: Step = 'joining';

    const end = (outcome: PairingOutcome): void => {
      step = 'over';
      channel.close();
      settle(outcome);
    };
    const failed = (reason: PairingFailure): void => {
      end({ kind: 'failed', reason });
    };

    const handle = (event: ChannelEvent): void => {
      if (step === 'over') return;
      switch (event.kind) {
        case 'peer-offline':
          if (step === 'joining') onProgress({ kind: 'waiting-for-stendar' });
          else failed('ended-by-stendar');
          return;
        case 'handshaking':
          step = 'handshaking';
          return;
        case 'established':
          step = 'comparing';
          onProgress({ kind: 'compare-digits', sas: event.sas });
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
          if (event.message.type !== 'mailbox-assignment') {
            failed('handshake-failed');
            return;
          }
          end({
            kind: 'paired',
            deviceToken: event.message.deviceToken,
            runtimeTokenHash: event.message.runtimeTokenHash,
          });
          return;
        case 'closed':
          if (event.refusal === 'MAILBOX_NOT_OPEN') failed('code-not-open');
          else failed(event.refusal === null ? 'connection-lost' : 'relay-refused');
          return;
        case 'failed':
          step = 'over';
          channel.close();
          fail(event.error instanceof Error ? event.error : new Error(String(event.error)));
          return;
      }
    };

    onProgress({ kind: 'connecting' });
    const channel = openChannelSocket({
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
  });
};
