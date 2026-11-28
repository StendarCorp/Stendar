import { describe, expect, it } from 'vitest';
import {
  createCodeVerifier,
  createPairingResponder,
  initiatePairingHandshake,
  offerCode,
  StaticKey,
  type ChannelBinding,
  type CodeConfirmation,
} from '../src/index.js';

const SHOWN_CODE = '418273';

const pairingSession = async (): Promise<{
  readonly phone: ChannelBinding;
  readonly daemon: ChannelBinding;
}> => {
  const daemonKey = await StaticKey.generate();
  const pairingSecret = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const responder = createPairingResponder({ pairingSecret, staticKey: daemonKey });
  const started = await initiatePairingHandshake({
    pairingSecret,
    responderKey: daemonKey.publicKey,
    staticKey: await StaticKey.generate(),
  });
  const responded = await responder.readInitiation(started.frame);
  if (responded.kind !== 'awaiting-completion') throw new Error(responded.reason);
  const phoneSide = await started.readResponse(responded.frame);
  if (phoneSide.kind !== 'established') throw new Error(phoneSide.reason);
  const candidate = await responded.readCompletion(phoneSide.frame);
  if (candidate.kind !== 'pairing-candidate') throw new Error(candidate.reason);
  return { phone: phoneSide.session.binding, daemon: candidate.session().binding };
};

const phoneConfirms = async (input: {
  readonly code: string;
  readonly binding: ChannelBinding;
  readonly answer: (share: Uint8Array) => Promise<Uint8Array>;
}): Promise<CodeConfirmation> => {
  const offer = await offerCode({ code: input.code, binding: input.binding });
  const confirmation = await offer.confirm(await input.answer(offer.share));
  if (confirmation.kind !== 'confirmation') throw new Error(confirmation.kind);
  return confirmation;
};

describe('proving the pairing code inside a pairing session', () => {
  it('gives both ends of one session the same binding, naming the phone and the daemon keys', async () => {
    const { phone, daemon } = await pairingSession();

    expect(daemon).toEqual(phone);
    expect(phone.initiatorKey).not.toEqual(phone.responderKey);
  });

  it('matches when both ends hold the shown code, and the phone accepts the daemon confirmation', async () => {
    const session = await pairingSession();
    const verifier = await createCodeVerifier({ code: SHOWN_CODE, binding: session.daemon });
    const offer = await offerCode({ code: SHOWN_CODE, binding: session.phone });
    const answer = await verifier.answer(offer.share);
    if (answer.kind !== 'answer') throw new Error(answer.kind);
    const confirmation = await offer.confirm(answer.share);
    if (confirmation.kind !== 'confirmation') throw new Error(confirmation.kind);
    const check = await answer.check(confirmation.tag);
    if (check.kind !== 'matched') throw new Error(check.kind);

    expect(await confirmation.answerConfirms(check.tag)).toBe(true);
  });

  it('does not match when the phone was given a different code', async () => {
    const session = await pairingSession();
    const verifier = await createCodeVerifier({ code: SHOWN_CODE, binding: session.daemon });
    const offer = await offerCode({ code: '418274', binding: session.phone });
    const answer = await verifier.answer(offer.share);
    if (answer.kind !== 'answer') throw new Error(answer.kind);
    const confirmation = await offer.confirm(answer.share);
    if (confirmation.kind !== 'confirmation') throw new Error(confirmation.kind);

    expect(await answer.check(confirmation.tag)).toEqual({ kind: 'mismatched' });
  });

  it('does not match a code relayed by a middleman that holds one session with the phone and another with the daemon', async () => {
    const towardPhone = await pairingSession();
    const towardDaemon = await pairingSession();
    const daemon = await createCodeVerifier({ code: SHOWN_CODE, binding: towardDaemon.daemon });
    const offer = await offerCode({ code: SHOWN_CODE, binding: towardPhone.phone });
    const relayed = await daemon.answer(offer.share);
    if (relayed.kind !== 'answer') throw new Error(relayed.kind);
    const confirmation = await offer.confirm(relayed.share);
    if (confirmation.kind !== 'confirmation') throw new Error(confirmation.kind);

    expect(await relayed.check(confirmation.tag)).toEqual({ kind: 'mismatched' });
  });

  it('refuses a daemon confirmation from a peer that guessed the code wrong, and the phone tag reflected back', async () => {
    const session = await pairingSession();
    const guesser = await createCodeVerifier({ code: '000000', binding: session.daemon });
    const offer = await offerCode({ code: SHOWN_CODE, binding: session.phone });
    const answer = await guesser.answer(offer.share);
    if (answer.kind !== 'answer') throw new Error(answer.kind);
    const confirmation = await offer.confirm(answer.share);
    if (confirmation.kind !== 'confirmation') throw new Error(confirmation.kind);

    expect(await answer.check(confirmation.tag)).toEqual({ kind: 'mismatched' });
    expect(await confirmation.answerConfirms(confirmation.tag)).toBe(false);
  });

  it('does not accept the phone confirmation from one attempt in a later attempt of the same session', async () => {
    const session = await pairingSession();
    const verifier = await createCodeVerifier({ code: SHOWN_CODE, binding: session.daemon });
    const first = await phoneConfirms({
      code: SHOWN_CODE,
      binding: session.phone,
      answer: async (share) => {
        const answer = await verifier.answer(share);
        if (answer.kind !== 'answer') throw new Error(answer.kind);
        return answer.share;
      },
    });
    const later = await verifier.answer(
      (await offerCode({ code: SHOWN_CODE, binding: session.phone })).share,
    );
    if (later.kind !== 'answer') throw new Error(later.kind);

    expect(await later.check(first.tag)).toEqual({ kind: 'mismatched' });
  });

  it('refuses a low-order share from either end', async () => {
    const session = await pairingSession();
    const verifier = await createCodeVerifier({ code: SHOWN_CODE, binding: session.daemon });
    const offer = await offerCode({ code: SHOWN_CODE, binding: session.phone });
    const zero = new Uint8Array(32);

    expect([await verifier.answer(zero), await offer.confirm(zero)]).toEqual([
      { kind: 'invalid-share' },
      { kind: 'invalid-share' },
    ]);
  });
});
