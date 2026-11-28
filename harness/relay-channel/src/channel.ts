import {
  CipherFailure,
  concat,
  DHLEN,
  HandshakeMessageFailure,
  keyPairFromPrivateKey,
  sha256,
  startInitiator,
  startResponder,
  TAGLEN,
  webCryptoDh,
  type Bytes,
  type CipherFailureReason,
  type HandshakeMessageFailureReason,
  type HandshakeStart,
  type KeyPair,
  type TransportCiphers,
} from './noise.js';

export type X25519PublicKey = Bytes & { readonly __brand: 'X25519PublicKey' };

const isX25519PublicKey = (value: Bytes): value is X25519PublicKey => value.length === DHLEN;

export const x25519PublicKey = (bytes: Uint8Array): X25519PublicKey => {
  const key = Uint8Array.from(bytes);
  if (!isX25519PublicKey(key)) {
    throw new RangeError(
      `An X25519 public key is ${String(DHLEN)} bytes, not ${String(key.length)}.`,
    );
  }
  return key;
};

export class StaticKey {
  readonly privateKey: CryptoKey;
  readonly #publicKey: X25519PublicKey;

  private constructor(keyPair: KeyPair) {
    this.privateKey = keyPair.privateKey;
    this.#publicKey = x25519PublicKey(keyPair.publicKey);
  }

  static async generate(): Promise<StaticKey> {
    return new StaticKey(await webCryptoDh.generateKeyPair());
  }

  static async fromPrivateKey(privateKey: CryptoKey): Promise<StaticKey> {
    return new StaticKey(await keyPairFromPrivateKey(privateKey));
  }

  get publicKey(): X25519PublicKey {
    return x25519PublicKey(this.#publicKey);
  }
}

const FRAME_VERSION = 1;
export const FRAME_HEADER_BYTES = 2;
export const MAX_FRAME_BYTES = 65_535;
export const MAX_PLAINTEXT_BYTES = MAX_FRAME_BYTES - FRAME_HEADER_BYTES - TAGLEN;
const COMMITMENT_BYTES = 32;
export const REVEAL_NONCE_BYTES = 32;
const MIN_PAIRING_SECRET_BYTES = 16;

const frameTypes = { initiation: 1, response: 2, completion: 3, transport: 4 } as const;

export type FrameKind = keyof typeof frameTypes;

const FRAME_KINDS: readonly FrameKind[] = ['initiation', 'response', 'completion', 'transport'];

export const frameKind = (frame: Uint8Array): FrameKind | undefined =>
  frame[0] === FRAME_VERSION
    ? FRAME_KINDS.find((kind) => frameTypes[kind] === frame[1])
    : undefined;

export type HandshakeFrameKind = Exclude<FrameKind, 'transport'>;

const handshakeFrameBytes: Readonly<Record<HandshakeFrameKind, number>> = {
  initiation: FRAME_HEADER_BYTES + DHLEN + COMMITMENT_BYTES,
  response: FRAME_HEADER_BYTES + DHLEN + DHLEN + TAGLEN + TAGLEN,
  completion: FRAME_HEADER_BYTES + DHLEN + TAGLEN + REVEAL_NONCE_BYTES + TAGLEN,
};

const encoder = new TextEncoder();
const PINNED_PROLOGUE_LABEL = encoder.encode('stendar-relay-channel-v1-pinned');
const PAIRING_PROLOGUE_LABEL = encoder.encode('stendar-relay-channel-v1-pairing');
const COMMITMENT_LABEL = encoder.encode('stendar-relay-channel-commitment-v1');

export const frameHeader = (kind: FrameKind): Bytes =>
  Uint8Array.of(FRAME_VERSION, frameTypes[kind]);

const TRANSPORT_HEADER = frameHeader('transport');

const equalBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

type FrameRefusal = 'unsupported-version' | 'unexpected-frame-type';

const frameRefusal = (frame: Uint8Array, kind: FrameKind): FrameRefusal | undefined => {
  if (frame[0] !== FRAME_VERSION) return 'unsupported-version';
  if (frame[1] !== frameTypes[kind]) return 'unexpected-frame-type';
  return undefined;
};

export const commitment = async (input: {
  readonly staticPublicKey: Bytes;
  readonly revealNonce: Bytes;
}): Promise<Bytes> => sha256(concat(COMMITMENT_LABEL, input.staticPublicKey, input.revealNonce));

export type SessionCloseReason = CipherFailureReason | FrameRefusal | 'frame-too-large';

export interface SessionClosed {
  readonly kind: 'closed';
  readonly reason: SessionCloseReason;
  readonly cause?: Error;
}

export interface Sealed {
  readonly kind: 'sealed';
  readonly frame: Bytes;
}

export interface Opened {
  readonly kind: 'opened';
  readonly plaintext: Bytes;
}

export interface ChannelBinding {
  readonly handshakeHash: Bytes;
  readonly initiatorKey: X25519PublicKey;
  readonly responderKey: X25519PublicKey;
}

export interface Session {
  readonly binding: ChannelBinding;
  seal(plaintext: Uint8Array): Promise<Sealed | SessionClosed>;
  open(frame: Uint8Array): Promise<Opened | SessionClosed>;
}

type SessionState = ({ readonly kind: 'open' } & TransportCiphers) | SessionClosed;

const taskQueue = (): (<T>(task: () => Promise<T>) => Promise<T>) => {
  let previous: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const current = previous.then(task);
    previous = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  };
};

class ChannelSession implements Session {
  readonly binding: ChannelBinding;
  #state: SessionState;
  readonly #maxPlaintextBytes: number;
  readonly #sealQueue = taskQueue();
  readonly #openQueue = taskQueue();

  constructor(options: {
    readonly ciphers: TransportCiphers;
    readonly binding: ChannelBinding;
    readonly maxPlaintextBytes: number;
  }) {
    this.binding = options.binding;
    this.#state = { kind: 'open', ...options.ciphers };
    this.#maxPlaintextBytes = options.maxPlaintextBytes;
  }

  async seal(plaintext: Uint8Array): Promise<Sealed | SessionClosed> {
    if (plaintext.length > this.#maxPlaintextBytes) {
      throw new RangeError(
        `This session seals at most ${String(this.#maxPlaintextBytes)} plaintext bytes, not ${String(plaintext.length)}.`,
      );
    }
    const input = Uint8Array.from(plaintext);
    return this.#sealQueue(() => this.#seal(input));
  }

  open(frame: Uint8Array): Promise<Opened | SessionClosed> {
    const input = Uint8Array.from(frame);
    return this.#openQueue(() => this.#open(input));
  }

  async #seal(plaintext: Bytes): Promise<Sealed | SessionClosed> {
    const state = this.#state;
    if (state.kind === 'closed') return state;
    let ciphertext: Bytes;
    try {
      ciphertext = await state.send.encryptWithAd({ ad: TRANSPORT_HEADER, plaintext });
    } catch (error) {
      if (error instanceof CipherFailure) return this.#close(error.reason, error);
      throw error;
    }
    return this.#unlessClosed({ kind: 'sealed', frame: concat(TRANSPORT_HEADER, ciphertext) });
  }

  async #open(frame: Bytes): Promise<Opened | SessionClosed> {
    const state = this.#state;
    if (state.kind === 'closed') return state;
    const refusal = frameRefusal(frame, 'transport');
    if (refusal !== undefined) return this.#close(refusal);
    if (frame.length > FRAME_HEADER_BYTES + TAGLEN + this.#maxPlaintextBytes) {
      return this.#close('frame-too-large');
    }
    let plaintext: Bytes;
    try {
      plaintext = await state.receive.decryptWithAd({
        ad: frame.slice(0, FRAME_HEADER_BYTES),
        ciphertext: frame.slice(FRAME_HEADER_BYTES),
      });
    } catch (error) {
      if (error instanceof CipherFailure) return this.#close(error.reason, error);
      throw error;
    }
    return this.#unlessClosed({ kind: 'opened', plaintext });
  }

  #unlessClosed<T>(result: T): T | SessionClosed {
    const state = this.#state;
    return state.kind === 'closed' ? state : result;
  }

  #close(reason: SessionCloseReason, cause?: Error): SessionClosed {
    const state = this.#state;
    if (state.kind === 'closed') return state;
    const closed: SessionClosed =
      cause === undefined ? { kind: 'closed', reason } : { kind: 'closed', reason, cause };
    this.#state = closed;
    return closed;
  }
}

export type HandshakeFailureReason =
  | CipherFailureReason
  | HandshakeMessageFailureReason
  | FrameRefusal
  | 'malformed-frame'
  | 'responder-key-mismatch'
  | 'initiator-key-mismatch'
  | 'commitment-mismatch'
  | 'step-already-taken';

export interface HandshakeFailed {
  readonly kind: 'failed';
  readonly reason: HandshakeFailureReason;
  readonly cause?: Error;
}

const failed = (reason: HandshakeFailureReason, cause?: Error): HandshakeFailed =>
  cause === undefined ? { kind: 'failed', reason } : { kind: 'failed', reason, cause };

const readHandshakeFrame = async <T>(
  kind: HandshakeFrameKind,
  received: Uint8Array,
  read: (body: Bytes) => Promise<T | HandshakeFailed>,
): Promise<T | HandshakeFailed> => {
  const frame = Uint8Array.from(received);
  const refusal =
    frameRefusal(frame, kind) ??
    (frame.length === handshakeFrameBytes[kind] ? undefined : 'malformed-frame');
  if (refusal !== undefined) return failed(refusal);
  try {
    return await read(frame.slice(FRAME_HEADER_BYTES));
  } catch (error) {
    if (error instanceof CipherFailure || error instanceof HandshakeMessageFailure) {
      return failed(error.reason, error);
    }
    throw error;
  }
};

const once = <T>(
  step: (frame: Uint8Array) => Promise<T | HandshakeFailed>,
): ((frame: Uint8Array) => Promise<T | HandshakeFailed>) => {
  let taken = false;
  return async (frame) => {
    if (taken) return failed('step-already-taken');
    taken = true;
    return step(frame);
  };
};

const plaintextLimit = (maxPlaintextBytes: number | undefined): number => {
  const limit = maxPlaintextBytes ?? MAX_PLAINTEXT_BYTES;
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_PLAINTEXT_BYTES) {
    throw new RangeError(
      `maxPlaintextBytes must be a whole number from 0 to ${String(MAX_PLAINTEXT_BYTES)}.`,
    );
  }
  return limit;
};

const pinnedPrologue = (prologue: Uint8Array): Bytes => {
  if (prologue.length === 0) throw new RangeError('A pinned handshake needs a non-empty prologue.');
  return concat(PINNED_PROLOGUE_LABEL, prologue);
};

export const pairingPrologue = (pairingSecret: Uint8Array): Bytes => {
  if (pairingSecret.length < MIN_PAIRING_SECRET_BYTES) {
    throw new RangeError(
      `A pairing secret is at least ${String(MIN_PAIRING_SECRET_BYTES)} bytes, not ${String(pairingSecret.length)}.`,
    );
  }
  return concat(PAIRING_PROLOGUE_LABEL, pairingSecret);
};

const handshakeStart = (staticKey: StaticKey, prologue: Bytes): HandshakeStart => ({
  prologue,
  s: { privateKey: staticKey.privateKey, publicKey: staticKey.publicKey },
  dh: webCryptoDh,
});

export interface HandshakeOptions {
  readonly staticKey: StaticKey;
  readonly maxPlaintextBytes?: number;
}

export interface InitiatorEstablished {
  readonly kind: 'established';
  readonly frame: Bytes;
  readonly session: Session;
}

export interface AwaitingResponse {
  readonly kind: 'awaiting-response';
  readonly frame: Bytes;
  readonly readResponse: (frame: Uint8Array) => Promise<InitiatorEstablished | HandshakeFailed>;
}

const initiate = async (options: {
  readonly start: HandshakeStart;
  readonly responderKey: X25519PublicKey;
  readonly limit: number;
}): Promise<AwaitingResponse> => {
  const revealNonce = globalThis.crypto.getRandomValues(new Uint8Array(REVEAL_NONCE_BYTES));
  const initiation = await startInitiator(
    options.start,
    await commitment({ staticPublicKey: options.start.s.publicKey, revealNonce }),
  );
  return {
    kind: 'awaiting-response',
    frame: concat(frameHeader('initiation'), initiation.message),
    readResponse: once((frame) =>
      readHandshakeFrame('response', frame, async (body) => {
        const response = await initiation.readResponse(body);
        if (!equalBytes(response.remoteStaticKey, options.responderKey)) {
          return failed('responder-key-mismatch');
        }
        const completion = await response.writeCompletion(revealNonce);
        return {
          kind: 'established',
          frame: concat(frameHeader('completion'), completion.message),
          session: new ChannelSession({
            ciphers: completion.ciphers,
            binding: {
              handshakeHash: completion.handshakeHash,
              initiatorKey: x25519PublicKey(options.start.s.publicKey),
              responderKey: options.responderKey,
            },
            maxPlaintextBytes: options.limit,
          }),
        };
      }),
    ),
  };
};

export const initiateHandshake = async (
  options: HandshakeOptions & {
    readonly prologue: Uint8Array;
    readonly responderKey: X25519PublicKey;
  },
): Promise<AwaitingResponse> =>
  initiate({
    start: handshakeStart(options.staticKey, pinnedPrologue(options.prologue)),
    responderKey: x25519PublicKey(options.responderKey),
    limit: plaintextLimit(options.maxPlaintextBytes),
  });

export const initiatePairingHandshake = async (
  options: HandshakeOptions & {
    readonly pairingSecret: Uint8Array;
    readonly responderKey: X25519PublicKey;
  },
): Promise<AwaitingResponse> =>
  initiate({
    start: handshakeStart(options.staticKey, pairingPrologue(options.pairingSecret)),
    responderKey: x25519PublicKey(options.responderKey),
    limit: plaintextLimit(options.maxPlaintextBytes),
  });

export interface AwaitingCompletion<Outcome> {
  readonly kind: 'awaiting-completion';
  readonly frame: Bytes;
  readonly readCompletion: (frame: Uint8Array) => Promise<Outcome | HandshakeFailed>;
}

interface CompletedHandshake {
  readonly initiatorKey: X25519PublicKey;
  readonly session: Session;
}

const answerInitiation = async <Outcome>(
  options: { readonly start: HandshakeStart; readonly frame: Uint8Array; readonly limit: number },
  finish: (completed: CompletedHandshake) => Outcome | HandshakeFailed,
): Promise<AwaitingCompletion<Outcome> | HandshakeFailed> =>
  readHandshakeFrame('initiation', options.frame, async (body) => {
    const initiation = await startResponder(options.start, body);
    const response = await initiation.writeResponse(new Uint8Array(0));
    return {
      kind: 'awaiting-completion',
      frame: concat(frameHeader('response'), response.message),
      readCompletion: once((frame) =>
        readHandshakeFrame('completion', frame, async (completionBody) => {
          const completion = await response.readCompletion(completionBody);
          const initiatorKey = x25519PublicKey(completion.remoteStaticKey);
          const revealed = await commitment({
            staticPublicKey: initiatorKey,
            revealNonce: completion.payload,
          });
          if (!equalBytes(revealed, initiation.payload)) return failed('commitment-mismatch');
          return finish({
            initiatorKey,
            session: new ChannelSession({
              ciphers: completion.ciphers,
              binding: {
                handshakeHash: completion.handshakeHash,
                initiatorKey,
                responderKey: x25519PublicKey(options.start.s.publicKey),
              },
              maxPlaintextBytes: options.limit,
            }),
          });
        }),
      ),
    };
  });

export interface ResponderEstablished {
  readonly kind: 'established';
  readonly session: Session;
}

export const respondToHandshake = async (
  options: HandshakeOptions & {
    readonly frame: Uint8Array;
    readonly prologue: Uint8Array;
    readonly initiatorKey: X25519PublicKey;
  },
): Promise<AwaitingCompletion<ResponderEstablished> | HandshakeFailed> => {
  const pinnedInitiatorKey = x25519PublicKey(options.initiatorKey);
  return answerInitiation(
    {
      start: handshakeStart(options.staticKey, pinnedPrologue(options.prologue)),
      frame: options.frame,
      limit: plaintextLimit(options.maxPlaintextBytes),
    },
    (completed) =>
      equalBytes(completed.initiatorKey, pinnedInitiatorKey)
        ? { kind: 'established', session: completed.session }
        : failed('initiator-key-mismatch'),
  );
};

export interface PairingCandidate {
  readonly kind: 'pairing-candidate';
  readonly initiatorKey: X25519PublicKey;
  readonly session: () => Session;
}

export interface PairingResponder {
  readonly readInitiation: (
    frame: Uint8Array,
  ) => Promise<AwaitingCompletion<PairingCandidate> | HandshakeFailed>;
}

export const createPairingResponder = (
  options: HandshakeOptions & { readonly pairingSecret: Uint8Array },
): PairingResponder => {
  const start = handshakeStart(options.staticKey, pairingPrologue(options.pairingSecret));
  const limit = plaintextLimit(options.maxPlaintextBytes);
  return {
    readInitiation: once((frame) =>
      answerInitiation({ start, frame, limit }, (completed) => ({
        kind: 'pairing-candidate',
        initiatorKey: completed.initiatorKey,
        session: () => completed.session,
      })),
    ),
  };
};
