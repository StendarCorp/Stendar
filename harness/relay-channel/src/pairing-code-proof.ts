import type { ChannelBinding } from './channel.js';
import { calculateGenerator, intermediateKey, lvCat, sampleShare, sharedSecret } from './cpace.js';
import { hmacSha512, verifyHmacSha512, webCryptoDh, type Bytes } from './noise.js';

const encoder = new TextEncoder();
const CHANNEL_LABEL = encoder.encode('stendar-pairing-cpace-v1');
const PHONE_KEY_LABEL = encoder.encode('stendar-pairing-confirm-phone');
const DAEMON_KEY_LABEL = encoder.encode('stendar-pairing-confirm-daemon');
const PHONE_ROLE = encoder.encode('phone');
const DAEMON_ROLE = encoder.encode('daemon');
const NO_ASSOCIATED_DATA = new Uint8Array(0);

export interface InvalidShare {
  readonly kind: 'invalid-share';
}

export interface CodeConfirmation {
  readonly kind: 'confirmation';
  readonly tag: Bytes;
  readonly answerConfirms: (tag: Uint8Array) => Promise<boolean>;
}

export interface CodeOffer {
  readonly share: Bytes;
  readonly confirm: (answer: Uint8Array) => Promise<CodeConfirmation | InvalidShare>;
}

export type CodeCheck =
  | { readonly kind: 'matched'; readonly tag: Bytes }
  | { readonly kind: 'mismatched' };

export interface CodeAnswer {
  readonly kind: 'answer';
  readonly share: Bytes;
  readonly check: (tag: Uint8Array) => Promise<CodeCheck>;
}

export interface CodeVerifier {
  readonly answer: (share: Uint8Array) => Promise<CodeAnswer | InvalidShare>;
}

const generatorFor = (code: string, binding: ChannelBinding): Promise<Bytes> =>
  calculateGenerator({
    prs: encoder.encode(code),
    ci: lvCat(CHANNEL_LABEL, binding.initiatorKey, binding.responderKey),
    sid: binding.handshakeHash,
  });

interface Confirmations {
  readonly phoneTag: () => Promise<Bytes>;
  readonly daemonTag: () => Promise<Bytes>;
  readonly phoneTagMatches: (tag: Uint8Array) => Promise<boolean>;
  readonly daemonTagMatches: (tag: Uint8Array) => Promise<boolean>;
}

const confirmations = async (input: {
  readonly binding: ChannelBinding;
  readonly k: Bytes;
  readonly phoneShare: Uint8Array;
  readonly daemonShare: Uint8Array;
}): Promise<Confirmations> => {
  const isk = await intermediateKey({
    sid: input.binding.handshakeHash,
    k: input.k,
    ya: input.phoneShare,
    ada: NO_ASSOCIATED_DATA,
    yb: input.daemonShare,
    adb: NO_ASSOCIATED_DATA,
  });
  const phoneKey = await hmacSha512({ key: isk, data: PHONE_KEY_LABEL });
  const daemonKey = await hmacSha512({ key: isk, data: DAEMON_KEY_LABEL });
  const phoneInput = lvCat(PHONE_ROLE, input.phoneShare, input.daemonShare);
  const daemonInput = lvCat(DAEMON_ROLE, input.phoneShare, input.daemonShare);
  return {
    phoneTag: () => hmacSha512({ key: phoneKey, data: phoneInput }),
    daemonTag: () => hmacSha512({ key: daemonKey, data: daemonInput }),
    phoneTagMatches: (tag) =>
      verifyHmacSha512({ key: phoneKey, data: phoneInput, tag: Uint8Array.from(tag) }),
    daemonTagMatches: (tag) =>
      verifyHmacSha512({ key: daemonKey, data: daemonInput, tag: Uint8Array.from(tag) }),
  };
};

const onceOnly = <Input, Output>(
  step: (input: Input) => Promise<Output>,
): ((input: Input) => Promise<Output>) => {
  let taken = false;
  return (input) => {
    if (taken) return Promise.reject(new Error('This step of the code proof already ran.'));
    taken = true;
    return step(input);
  };
};

export const offerCode = async (input: {
  readonly code: string;
  readonly binding: ChannelBinding;
}): Promise<CodeOffer> => {
  const own = await sampleShare(webCryptoDh, await generatorFor(input.code, input.binding));
  return {
    share: own.share,
    confirm: onceOnly(async (answer) => {
      const shared = await sharedSecret({ dh: webCryptoDh, scalar: own.scalar, peerShare: answer });
      if (shared.kind === 'invalid-share') return shared;
      const confirmed = await confirmations({
        binding: input.binding,
        k: shared.k,
        phoneShare: own.share,
        daemonShare: answer,
      });
      return {
        kind: 'confirmation',
        tag: await confirmed.phoneTag(),
        answerConfirms: onceOnly(confirmed.daemonTagMatches),
      };
    }),
  };
};

export const createCodeVerifier = async (input: {
  readonly code: string;
  readonly binding: ChannelBinding;
}): Promise<CodeVerifier> => {
  const generator = await generatorFor(input.code, input.binding);
  return {
    answer: async (phoneShare) => {
      const own = await sampleShare(webCryptoDh, generator);
      const shared = await sharedSecret({
        dh: webCryptoDh,
        scalar: own.scalar,
        peerShare: phoneShare,
      });
      if (shared.kind === 'invalid-share') return shared;
      const confirmed = await confirmations({
        binding: input.binding,
        k: shared.k,
        phoneShare,
        daemonShare: own.share,
      });
      return {
        kind: 'answer',
        share: own.share,
        check: onceOnly(async (tag) =>
          (await confirmed.phoneTagMatches(tag))
            ? { kind: 'matched', tag: await confirmed.daemonTag() }
            : { kind: 'mismatched' },
        ),
      };
    },
  };
};
