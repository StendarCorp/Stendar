import { describe, expect, it } from 'vitest';
import {
  createPairingResponder,
  frameKind,
  initiateHandshake,
  initiatePairingHandshake,
  MAX_PLAINTEXT_BYTES,
  respondToHandshake,
  StaticKey,
  x25519PublicKey,
  type PairingResponder,
  type Session,
  type SessionCloseReason,
} from '../src/index.js';
import {
  commitment,
  FRAME_HEADER_BYTES,
  frameHeader,
  pairingPrologue,
  REVEAL_NONCE_BYTES,
  shortAuthenticationString,
  type HandshakeFrameKind,
} from '../src/channel.js';
import { concat, startInitiator, webCryptoDh, type KeyPair } from '../src/noise.js';
import { matching } from '../../../tests/matchers.js';

const text = (value: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(value);
const read = (value: Uint8Array): string => new TextDecoder().decode(value);
const prologue = text('mailbox 7f3a');

const expectKind: <T extends { readonly kind: string }, K extends T['kind']>(
  value: T,
  kind: K,
) => asserts value is Extract<T, { readonly kind: K }> = (value, kind) => {
  expect(value).toMatchObject({ kind });
  if (value.kind !== kind) throw new Error(`expected ${kind}, got ${value.kind}`);
};

const pairedKeys = async () => ({
  phone: await StaticKey.generate(),
  stendar: await StaticKey.generate(),
});

const establish = async (): Promise<{ readonly phone: Session; readonly stendar: Session }> => {
  const { phone, stendar } = await pairedKeys();
  const started = await initiateHandshake({
    prologue,
    staticKey: phone,
    responderKey: stendar.publicKey,
  });
  const responded = await respondToHandshake({
    frame: started.frame,
    prologue,
    staticKey: stendar,
    initiatorKey: phone.publicKey,
  });
  expectKind(responded, 'awaiting-completion');
  const phoneSide = await started.readResponse(responded.frame);
  expectKind(phoneSide, 'established');
  const stendarSide = await responded.readCompletion(phoneSide.frame);
  expectKind(stendarSide, 'established');
  return { phone: phoneSide.session, stendar: stendarSide.session };
};

const seal = async (session: Session, value: string): Promise<Uint8Array<ArrayBuffer>> => {
  const sealed = await session.seal(text(value));
  expectKind(sealed, 'sealed');
  return sealed.frame;
};

const openText = async (session: Session, frame: Uint8Array): Promise<string> => {
  const opened = await session.open(frame);
  expectKind(opened, 'opened');
  return read(opened.plaintext);
};

describe('static keys', () => {
  it('generates a static key whose private key cannot be exported', async () => {
    const key = await StaticKey.generate();

    expect(key.privateKey.extractable).toBe(false);
    await expect(globalThis.crypto.subtle.exportKey('pkcs8', key.privateKey)).rejects.toThrow();
  });

  it('rebuilds a static key from its private key alone with the public key that WebCrypto exports for the pair', async () => {
    const pair = await globalThis.crypto.subtle.generateKey({ name: 'X25519' }, false, [
      'deriveBits',
    ]);

    const key = await StaticKey.fromPrivateKey(pair.privateKey);

    expect(key.publicKey).toEqual(
      new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', pair.publicKey)),
    );
  });

  it('refuses to build a static key from a key that is not an X25519 private key for deriveBits', async () => {
    const pair = await globalThis.crypto.subtle.generateKey({ name: 'X25519' }, true, [
      'deriveBits',
    ]);
    const aesKey = await globalThis.crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );

    await expect(StaticKey.fromPrivateKey(pair.publicKey)).rejects.toThrow(TypeError);
    await expect(StaticKey.fromPrivateKey(aesKey)).rejects.toThrow(TypeError);
  });

  it('refuses to build a static key from an extractable private key, whose bytes a page could export', async () => {
    const pair = await globalThis.crypto.subtle.generateKey({ name: 'X25519' }, true, [
      'deriveBits',
    ]);

    await expect(StaticKey.fromPrivateKey(pair.privateKey)).rejects.toThrow(TypeError);
  });

  it.each([31, 33])('refuses a %d-byte public key', (length) => {
    expect(() => x25519PublicKey(new Uint8Array(length))).toThrow(RangeError);
  });
});

describe('a phone and the daemon that pinned it', () => {
  it('establish a session in which each side opens the frames the other side sealed, in order', async () => {
    const { phone, stendar } = await establish();

    const first = await seal(phone, 'approve 41');
    const second = await seal(phone, 'reject 42');
    const reply = await seal(stendar, 'proposal 43');

    expect([await openText(stendar, first), await openText(stendar, second)]).toEqual([
      'approve 41',
      'reject 42',
    ]);
    expect(await openText(phone, reply)).toBe('proposal 43');
  });

  it('fail on the phone when the response comes from a static key other than the one the pairing code pinned, before the phone writes a completion', async () => {
    const { phone, stendar } = await pairedKeys();
    const impostor = await StaticKey.generate();
    const started = await initiateHandshake({
      prologue,
      staticKey: phone,
      responderKey: stendar.publicKey,
    });
    const responded = await respondToHandshake({
      frame: started.frame,
      prologue,
      staticKey: impostor,
      initiatorKey: phone.publicKey,
    });
    expectKind(responded, 'awaiting-completion');

    expect(await started.readResponse(responded.frame)).toEqual({
      kind: 'failed',
      reason: 'responder-key-mismatch',
    });
  });

  it('fail on the daemon when the completion comes from a static key other than the paired phone key', async () => {
    const { phone, stendar } = await pairedKeys();
    const otherPhone = await StaticKey.generate();
    const started = await initiateHandshake({
      prologue,
      staticKey: otherPhone,
      responderKey: stendar.publicKey,
    });
    const responded = await respondToHandshake({
      frame: started.frame,
      prologue,
      staticKey: stendar,
      initiatorKey: phone.publicKey,
    });
    expectKind(responded, 'awaiting-completion');
    const phoneSide = await started.readResponse(responded.frame);
    expectKind(phoneSide, 'established');

    expect(await responded.readCompletion(phoneSide.frame)).toEqual({
      kind: 'failed',
      reason: 'initiator-key-mismatch',
    });
  });

  it('fail the handshake when the two sides bind different prologues', async () => {
    const { phone, stendar } = await pairedKeys();
    const started = await initiateHandshake({
      prologue,
      staticKey: phone,
      responderKey: stendar.publicKey,
    });
    const responded = await respondToHandshake({
      frame: started.frame,
      prologue: text('mailbox 0000'),
      staticKey: stendar,
      initiatorKey: phone.publicKey,
    });
    expectKind(responded, 'awaiting-completion');

    expect(await started.readResponse(responded.frame)).toMatchObject({
      kind: 'failed',
      reason: 'authentication-failed',
    });
  });

  it('refuses an empty prologue on both sides, since a pinned handshake must bind what both sides agreed on', async () => {
    const { phone, stendar } = await pairedKeys();
    const empty = new Uint8Array(0);
    const started = await initiateHandshake({
      prologue,
      staticKey: phone,
      responderKey: stendar.publicKey,
    });

    await expect(
      initiateHandshake({ prologue: empty, staticKey: phone, responderKey: stendar.publicKey }),
    ).rejects.toThrow(RangeError);
    await expect(
      respondToHandshake({
        frame: started.frame,
        prologue: empty,
        staticKey: stendar,
        initiatorKey: phone.publicKey,
      }),
    ).rejects.toThrow(RangeError);
  });
});

const withByte = (frame: Uint8Array, index: number, value: number): Uint8Array => {
  const changed = Uint8Array.from(frame);
  changed[index] = value;
  return changed;
};

const flipped = (frame: Uint8Array, index: number): Uint8Array =>
  withByte(frame, index, (frame[index] ?? 0) ^ 0x01);

const newPairingSecret = (): Uint8Array<ArrayBuffer> =>
  globalThis.crypto.getRandomValues(new Uint8Array(32));

const showPairingCode = async () => {
  const daemonKey = await StaticKey.generate();
  const pairingSecret = newPairingSecret();
  return {
    code: { responderKey: daemonKey.publicKey, pairingSecret },
    responder: createPairingResponder({ pairingSecret, staticKey: daemonKey }),
  };
};

type PairingCode = Awaited<ReturnType<typeof showPairingCode>>['code'];

const runPairing = async (options: {
  readonly phone: StaticKey;
  readonly code: PairingCode;
  readonly responder: PairingResponder;
}) => {
  const started = await initiatePairingHandshake({ ...options.code, staticKey: options.phone });
  const responded = await options.responder.readInitiation(started.frame);
  expectKind(responded, 'awaiting-completion');
  const phoneSide = await started.readResponse(responded.frame);
  expectKind(phoneSide, 'established');
  const candidate = await responded.readCompletion(phoneSide.frame);
  expectKind(candidate, 'pairing-candidate');
  return { phoneSide, candidate };
};

const playDishonestInitiator = async (keys: {
  readonly committedKey: KeyPair;
  readonly completingKey: KeyPair;
}) => {
  const daemon = await showPairingCode();
  const revealNonce = globalThis.crypto.getRandomValues(new Uint8Array(REVEAL_NONCE_BYTES));
  const initiation = await startInitiator(
    {
      prologue: pairingPrologue(daemon.code.pairingSecret),
      s: keys.completingKey,
      dh: webCryptoDh,
    },
    await commitment({ staticPublicKey: keys.committedKey.publicKey, revealNonce }),
  );
  const responded = await daemon.responder.readInitiation(
    concat(frameHeader('initiation'), initiation.message),
  );
  expectKind(responded, 'awaiting-completion');
  const response = await initiation.readResponse(responded.frame.slice(FRAME_HEADER_BYTES));
  const completion = await response.writeCompletion(revealNonce);
  return responded.readCompletion(concat(frameHeader('completion'), completion.message));
};

describe('pairing a phone with the daemon', () => {
  it('shows the phone static key and the same six digits on both sides, and opens the session only on confirmation', async () => {
    const phone = await StaticKey.generate();
    const daemon = await showPairingCode();

    const { phoneSide, candidate } = await runPairing({ phone, ...daemon });

    expect(phoneSide.sas).toMatch(/^\d{6}$/u);
    expect(candidate.sas).toBe(phoneSide.sas);
    expect(candidate.initiatorKey).toEqual(phone.publicKey);
    const session = candidate.confirm();
    expect(await openText(session, await seal(phoneSide.session, 'paired'))).toBe('paired');
  });

  it.each([
    {
      initiation: 'a pairing secret other than the one in the pairing code',
      start: (code: PairingCode, staticKey: StaticKey) =>
        initiatePairingHandshake({ ...code, pairingSecret: newPairingSecret(), staticKey }),
    },
    {
      initiation: 'a pinned handshake, which carries no pairing secret',
      start: (code: PairingCode, staticKey: StaticKey) =>
        initiateHandshake({ prologue, responderKey: code.responderKey, staticKey }),
    },
    {
      initiation: 'the pairing secret passed as the prologue of a pinned handshake',
      start: (code: PairingCode, staticKey: StaticKey) =>
        initiateHandshake({
          prologue: code.pairingSecret,
          responderKey: code.responderKey,
          staticKey,
        }),
    },
  ])(
    'fails on the phone before it writes a completion when it initiates with $initiation',
    async ({ start }) => {
      const daemon = await showPairingCode();
      const started = await start(daemon.code, await StaticKey.generate());
      const responded = await daemon.responder.readInitiation(started.frame);
      expectKind(responded, 'awaiting-completion');

      expect(await started.readResponse(responded.frame)).toMatchObject({
        kind: 'failed',
        reason: 'authentication-failed',
      });
    },
  );

  it.each([
    { first: 'an accepted initiation', edit: (frame: Uint8Array) => frame },
    { first: 'a refused initiation', edit: (frame: Uint8Array) => frame.slice(0, -1) },
  ])(
    'refuses every initiation after $first on the same pairing responder, so a pairing code allows one handshake',
    async ({ edit }) => {
      const daemon = await showPairingCode();
      const first = await initiatePairingHandshake({
        ...daemon.code,
        staticKey: await StaticKey.generate(),
      });
      const second = await initiatePairingHandshake({
        ...daemon.code,
        staticKey: await StaticKey.generate(),
      });
      await daemon.responder.readInitiation(edit(first.frame));

      expect(await daemon.responder.readInitiation(second.frame)).toEqual({
        kind: 'failed',
        reason: 'step-already-taken',
      });
    },
  );

  it('refuses a pairing secret shorter than 16 bytes on both sides', async () => {
    const daemon = await StaticKey.generate();
    const pairingSecret = new Uint8Array(15);

    expect(() => createPairingResponder({ pairingSecret, staticKey: daemon })).toThrow(RangeError);
    await expect(
      initiatePairingHandshake({
        pairingSecret,
        staticKey: await StaticKey.generate(),
        responderKey: daemon.publicKey,
      }),
    ).rejects.toThrow(RangeError);
  });

  it('fails the completion of a dishonest initiator, played by the test, that committed to one static key and completed with another, so an initiator cannot choose its key after seeing the response', async () => {
    const committedKey = await webCryptoDh.generateKeyPair();
    const otherKey = await webCryptoDh.generateKeyPair();

    expect(await playDishonestInitiator({ committedKey, completingKey: otherKey })).toEqual({
      kind: 'failed',
      reason: 'commitment-mismatch',
    });
    expect(
      await playDishonestInitiator({ committedKey, completingKey: committedKey }),
    ).toMatchObject({ kind: 'pairing-candidate', initiatorKey: committedKey.publicKey });
  });

  it('derives the six digits as HMAC-SHA-256 of the handshake hash over stendar-sas-v1, the first eight bytes big-endian modulo one million, zero padded', async () => {
    const hashes = [
      'fcfce2a1362a253e422821176afa7ec0569e5a8763eb4380044d93de64eee21e',
      '1b7aefb1125762aa21a252890d00af54519638b76437444538f9a52f21e2e0dc',
    ].map((hex) => Uint8Array.from(hex.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16)));

    expect(await Promise.all(hashes.map(shortAuthenticationString))).toEqual(['005342', '092793']);
  });
});

const pairThroughRelay = async (
  carry: (kind: HandshakeFrameKind, frame: Uint8Array) => Uint8Array,
) => {
  const daemon = await showPairingCode();
  const started = await initiatePairingHandshake({
    ...daemon.code,
    staticKey: await StaticKey.generate(),
  });
  const responded = await daemon.responder.readInitiation(carry('initiation', started.frame));
  if (responded.kind === 'failed') return { side: 'daemon', result: responded };
  const phoneSide = await started.readResponse(carry('response', responded.frame));
  if (phoneSide.kind === 'failed') return { side: 'phone', result: phoneSide };
  return {
    side: 'daemon',
    result: await responded.readCompletion(carry('completion', phoneSide.frame)),
  };
};

describe('a man in the middle on the relay', () => {
  it.each([
    {
      answer: 'its own response under its own key',
      reason: 'responder-key-mismatch',
      respond: (own: Uint8Array) => own,
    },
    {
      answer: "the daemon's response to the relay's own initiation",
      reason: 'authentication-failed',
      respond: (_own: Uint8Array, daemons: Uint8Array) => daemons,
    },
  ])(
    'fails the phone that pinned the daemon key when the relay, knowing the pairing secret, answers with $answer',
    async ({ reason, respond }) => {
      const phone = await StaticKey.generate();
      const daemon = await showPairingCode();
      const relayKey = await StaticKey.generate();
      const fromPhone = await initiatePairingHandshake({ ...daemon.code, staticKey: phone });
      const towardPhone = await createPairingResponder({
        pairingSecret: daemon.code.pairingSecret,
        staticKey: relayKey,
      }).readInitiation(fromPhone.frame);
      expectKind(towardPhone, 'awaiting-completion');
      const towardDaemon = await initiatePairingHandshake({ ...daemon.code, staticKey: relayKey });
      const fromDaemon = await daemon.responder.readInitiation(towardDaemon.frame);
      expectKind(fromDaemon, 'awaiting-completion');

      expect(
        await fromPhone.readResponse(respond(towardPhone.frame, fromDaemon.frame)),
      ).toMatchObject({ kind: 'failed', reason });
    },
  );

  it('leaves different digits on the phone and on the daemon when the relay gives the phone its own pairing code and pairs with the daemon under its real one', async () => {
    const phone = await StaticKey.generate();
    const daemon = await showPairingCode();
    const relay = await showPairingCode();
    const relayKey = await StaticKey.generate();

    const phoneLeg = await runPairing({ phone, ...relay });
    const daemonLeg = await runPairing({ phone: relayKey, ...daemon });

    expect(daemonLeg.candidate.initiatorKey).toEqual(relayKey.publicKey);
    expect(daemonLeg.candidate.sas).not.toBe(phoneLeg.phoneSide.sas);
  });

  it.each([
    { kind: 'initiation', index: 10, side: 'phone' },
    { kind: 'response', index: 40, side: 'phone' },
    { kind: 'completion', index: 10, side: 'daemon' },
    { kind: 'completion', index: 70, side: 'daemon' },
  ] as const)(
    'fails the handshake on the $side when the relay changes byte $index of the $kind it carries',
    async ({ kind, index, side }) => {
      const outcome = await pairThroughRelay((carried, frame) =>
        carried === kind ? flipped(frame, index) : frame,
      );

      expect(outcome).toMatchObject({
        side,
        result: { kind: 'failed', reason: 'authentication-failed' },
      });
    },
  );
});

const expectClosedForGood = async (session: Session, reason: SessionCloseReason): Promise<void> => {
  const closed = { kind: 'closed', reason };
  expect(await session.seal(text('after the close'))).toMatchObject(closed);
  expect(await session.open(new Uint8Array(18))).toMatchObject(closed);
};

describe('a session on the relay channel', () => {
  it('closes for good when a frame arrives with one ciphertext bit changed, and opens no later frame', async () => {
    const { phone, stendar } = await establish();
    const changed = await seal(phone, 'approve 41');
    const next = await seal(phone, 'approve 42');
    changed[5] = (changed[5] ?? 0) ^ 0x01;

    expect(await stendar.open(changed)).toMatchObject({
      kind: 'closed',
      reason: 'authentication-failed',
    });
    expect(await stendar.open(next)).toMatchObject({
      kind: 'closed',
      reason: 'authentication-failed',
    });
    await expectClosedForGood(stendar, 'authentication-failed');
  });

  it('keeps the error that closed it as the cause of the close', async () => {
    const { phone, stendar } = await establish();
    const changed = flipped(await seal(phone, 'approve 41'), 5);

    expect(await stendar.open(changed)).toMatchObject({
      kind: 'closed',
      reason: 'authentication-failed',
      cause: matching.any(Error),
    });
  });

  it('closes for good when a frame it already opened arrives again', async () => {
    const { phone, stendar } = await establish();
    const frame = await seal(phone, 'approve 41');

    expect(await openText(stendar, frame)).toBe('approve 41');
    expect(await stendar.open(frame)).toMatchObject({
      kind: 'closed',
      reason: 'authentication-failed',
    });
    await expectClosedForGood(stendar, 'authentication-failed');
  });

  it('closes for good when a frame arrives before the frame sealed ahead of it', async () => {
    const { phone, stendar } = await establish();
    const first = await seal(phone, 'approve 41');
    const second = await seal(phone, 'approve 42');

    expect(await stendar.open(second)).toMatchObject({
      kind: 'closed',
      reason: 'authentication-failed',
    });
    expect(await stendar.open(first)).toMatchObject({
      kind: 'closed',
      reason: 'authentication-failed',
    });
  });

  it('answers frames opened without waiting in the order they arrived, so a replay among them still closes the session', async () => {
    const { phone, stendar } = await establish();
    const first = await seal(phone, 'approve 41');
    const second = await seal(phone, 'approve 42');

    const results = await Promise.all([
      stendar.open(first),
      stendar.open(second),
      stendar.open(second),
      stendar.open(first),
    ]);

    expect(
      results.map((result) => (result.kind === 'opened' ? read(result.plaintext) : result)),
    ).toMatchObject([
      'approve 41',
      'approve 42',
      { kind: 'closed', reason: 'authentication-failed' },
      { kind: 'closed', reason: 'authentication-failed' },
    ]);
  });

  it.each([
    { change: 'an unsupported version byte', header: [2, 4], reason: 'unsupported-version' },
    { change: 'an unknown message type', header: [1, 9], reason: 'unexpected-frame-type' },
    { change: 'a handshake message type', header: [1, 1], reason: 'unexpected-frame-type' },
  ] satisfies readonly {
    readonly change: string;
    readonly header: readonly number[];
    readonly reason: SessionCloseReason;
  }[])('closes for good when a frame arrives with $change', async ({ header, reason }) => {
    const { phone, stendar } = await establish();
    const frame = await seal(phone, 'approve 41');
    frame.set(header, 0);

    expect(await stendar.open(frame)).toEqual({ kind: 'closed', reason });
    await expectClosedForGood(stendar, reason);
  });
});

describe('the kind of a frame', () => {
  it('names each frame of a handshake and a session by its header, and no frame of another version or type', async () => {
    const { phone, stendar } = await pairedKeys();
    const started = await initiateHandshake({
      prologue,
      staticKey: phone,
      responderKey: stendar.publicKey,
    });
    const responded = await respondToHandshake({
      frame: started.frame,
      prologue,
      staticKey: stendar,
      initiatorKey: phone.publicKey,
    });
    expectKind(responded, 'awaiting-completion');
    const phoneSide = await started.readResponse(responded.frame);
    expectKind(phoneSide, 'established');

    expect(
      [started.frame, responded.frame, phoneSide.frame, await seal(phoneSide.session, 'hello')].map(
        frameKind,
      ),
    ).toEqual(['initiation', 'response', 'completion', 'transport']);
    expect(
      [withByte(started.frame, 0, 2), withByte(started.frame, 1, 5), new Uint8Array()].map(
        frameKind,
      ),
    ).toEqual([undefined, undefined, undefined]);
  });
});

describe('the frames of a handshake', () => {
  it.each([
    {
      change: 'an unsupported version byte',
      edit: (frame: Uint8Array) => withByte(frame, 0, 2),
      reason: 'unsupported-version',
    },
    {
      change: 'the response message type',
      edit: (frame: Uint8Array) => withByte(frame, 1, 2),
      reason: 'unexpected-frame-type',
    },
    {
      change: 'a missing last byte',
      edit: (frame: Uint8Array) => frame.slice(0, -1),
      reason: 'malformed-frame',
    },
    {
      change: 'an extra byte',
      edit: (frame: Uint8Array) => concat(frame, Uint8Array.of(0)),
      reason: 'malformed-frame',
    },
  ])('refuse an initiation with $change', async ({ edit, reason }) => {
    const { phone, stendar } = await pairedKeys();
    const started = await initiateHandshake({
      prologue,
      staticKey: phone,
      responderKey: stendar.publicKey,
    });

    expect(
      await respondToHandshake({
        frame: edit(started.frame),
        prologue,
        staticKey: stendar,
        initiatorKey: phone.publicKey,
      }),
    ).toEqual({ kind: 'failed', reason });
  });

  it.each([
    {
      change: 'an unsupported version byte',
      edit: (frame: Uint8Array) => withByte(frame, 0, 2),
      reason: 'unsupported-version',
    },
    {
      change: 'the completion message type',
      edit: (frame: Uint8Array) => withByte(frame, 1, 3),
      reason: 'unexpected-frame-type',
    },
    {
      change: 'a missing last byte',
      edit: (frame: Uint8Array) => frame.slice(0, -1),
      reason: 'malformed-frame',
    },
    {
      change: 'one changed bit in the encrypted static key',
      edit: (frame: Uint8Array) => flipped(frame, 40),
      reason: 'authentication-failed',
    },
    {
      change: 'one changed bit in the ephemeral key',
      edit: (frame: Uint8Array) => flipped(frame, 3),
      reason: 'authentication-failed',
    },
    {
      change: 'the low-order point zero as its ephemeral key',
      edit: (frame: Uint8Array) => concat(frame.slice(0, 2), new Uint8Array(32), frame.slice(34)),
      reason: 'invalid-public-key',
    },
  ])('fail on the phone for a response with $change', async ({ edit, reason }) => {
    const { phone, stendar } = await pairedKeys();
    const started = await initiateHandshake({
      prologue,
      staticKey: phone,
      responderKey: stendar.publicKey,
    });
    const responded = await respondToHandshake({
      frame: started.frame,
      prologue,
      staticKey: stendar,
      initiatorKey: phone.publicKey,
    });
    expectKind(responded, 'awaiting-completion');

    expect(await started.readResponse(edit(responded.frame))).toMatchObject({
      kind: 'failed',
      reason,
    });
  });

  it('keep the error that failed a step as the cause of the failure', async () => {
    const { phone, stendar } = await pairedKeys();
    const started = await initiateHandshake({
      prologue,
      staticKey: phone,
      responderKey: stendar.publicKey,
    });
    const responded = await respondToHandshake({
      frame: started.frame,
      prologue,
      staticKey: stendar,
      initiatorKey: phone.publicKey,
    });
    expectKind(responded, 'awaiting-completion');

    expect(await started.readResponse(flipped(responded.frame, 40))).toMatchObject({
      kind: 'failed',
      reason: 'authentication-failed',
      cause: matching.any(Error),
    });
  });

  it('fail a second reading of a response or a completion, so a failed or finished step cannot be retried with other bytes', async () => {
    const { phone, stendar } = await pairedKeys();
    const started = await initiateHandshake({
      prologue,
      staticKey: phone,
      responderKey: stendar.publicKey,
    });
    const responded = await respondToHandshake({
      frame: started.frame,
      prologue,
      staticKey: stendar,
      initiatorKey: phone.publicKey,
    });
    expectKind(responded, 'awaiting-completion');

    expect(await started.readResponse(flipped(responded.frame, 40))).toMatchObject({
      kind: 'failed',
    });
    expect(await started.readResponse(responded.frame)).toEqual({
      kind: 'failed',
      reason: 'step-already-taken',
    });
    expect(await responded.readCompletion(new Uint8Array(98))).toMatchObject({ kind: 'failed' });
    expect(await responded.readCompletion(new Uint8Array(98))).toEqual({
      kind: 'failed',
      reason: 'step-already-taken',
    });
  });
});

describe('the size limits of a session', () => {
  it('seals its largest plaintext into a frame of exactly 65535 bytes, header included, so a relay that carries 65535-byte frames carries every frame', async () => {
    const { phone, stendar } = await establish();
    const plaintext = new Uint8Array(MAX_PLAINTEXT_BYTES).fill(7);

    const sealed = await phone.seal(plaintext);
    expectKind(sealed, 'sealed');
    const opened = await stendar.open(sealed.frame);

    expect(MAX_PLAINTEXT_BYTES).toBe(65_517);
    expect(sealed.frame.length).toBe(65_535);
    expect(opened).toEqual({ kind: 'opened', plaintext });
  });

  it('throws RangeError for a plaintext above its application limit and stays open for the next seal, since the caller made the mistake', async () => {
    const keys = await pairedKeys();
    const started = await initiateHandshake({
      prologue,
      staticKey: keys.phone,
      responderKey: keys.stendar.publicKey,
      maxPlaintextBytes: 16,
    });
    const responded = await respondToHandshake({
      frame: started.frame,
      prologue,
      staticKey: keys.stendar,
      initiatorKey: keys.phone.publicKey,
    });
    expectKind(responded, 'awaiting-completion');
    const phoneSide = await started.readResponse(responded.frame);
    expectKind(phoneSide, 'established');
    const stendarSide = await responded.readCompletion(phoneSide.frame);
    expectKind(stendarSide, 'established');

    await expect(phoneSide.session.seal(new Uint8Array(17))).rejects.toThrow(RangeError);
    expect(await openText(stendarSide.session, await seal(phoneSide.session, 'approve 41'))).toBe(
      'approve 41',
    );
  });

  it('closes for good when a frame arrives above its application limit', async () => {
    const keys = await pairedKeys();
    const started = await initiateHandshake({
      prologue,
      staticKey: keys.phone,
      responderKey: keys.stendar.publicKey,
    });
    const responded = await respondToHandshake({
      frame: started.frame,
      prologue,
      staticKey: keys.stendar,
      initiatorKey: keys.phone.publicKey,
      maxPlaintextBytes: 16,
    });
    expectKind(responded, 'awaiting-completion');
    const phoneSide = await started.readResponse(responded.frame);
    expectKind(phoneSide, 'established');
    const stendarSide = await responded.readCompletion(phoneSide.frame);
    expectKind(stendarSide, 'established');
    const sealed = await phoneSide.session.seal(new Uint8Array(17));
    expectKind(sealed, 'sealed');

    expect(await stendarSide.session.open(sealed.frame)).toEqual({
      kind: 'closed',
      reason: 'frame-too-large',
    });
    await expectClosedForGood(stendarSide.session, 'frame-too-large');
  });

  it.each([65_518, -1, 1.5])(
    'refuses an application limit of %d, which is not a whole number of bytes within the Noise limit',
    async (maxPlaintextBytes) => {
      const keys = await pairedKeys();

      await expect(
        initiateHandshake({
          prologue,
          staticKey: keys.phone,
          responderKey: keys.stendar.publicKey,
          maxPlaintextBytes,
        }),
      ).rejects.toThrow(RangeError);
    },
  );
});
