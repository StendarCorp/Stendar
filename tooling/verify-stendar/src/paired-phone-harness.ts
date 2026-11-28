import { ConsoleLogger } from '@stendar/core';
import {
  decodeProofBytes,
  encodePairingProof,
  encodePhoneMessage,
  encodeProofBytes,
  PAIRED_PHONE_PROTOCOL_VERSION,
  pairedPhonePrologue,
  parsePairingLink,
  parseRuntimeMessage,
  type PairingCode,
  type PhoneRequest,
  type RuntimeMessage,
} from '@stendar/paired-phone-protocol';
import { parseRelayConfig, startRelay } from '@stendar/relay';
import {
  StaticKey,
  initiateHandshake,
  initiatePairingHandshake,
  offerCode,
  x25519PublicKey,
  type AwaitingResponse,
  type CodeConfirmation,
  type Session,
} from '@stendar/relay-channel';
import {
  RELAY_PATH,
  createRelayRegistration,
  deriveMailboxId,
  hashRelayToken,
  parseRelayNotice,
  type RelayNotice,
  type RelayToken,
  type RelayTokenHash,
} from '@stendar/relay-protocol';

import { delay } from './bounded-io.js';

export const relayRegistrationMilliseconds = 10_000;
export const relayHandshakeMilliseconds = 15_000;
export const relayNoticeMilliseconds = 15_000;
export const relayRequestMilliseconds = 15_000;
export const pairingAssignmentMilliseconds = 60_000;
const relayRegistrationAttempts = 12;
const relayRetryMilliseconds = 500;
const peerNoticeAttempts = 3;

export interface VerifierRelay {
  readonly url: string;
  readonly port: number;
  readonly stop: () => Promise<void>;
}

export const startVerifierRelay = async (): Promise<VerifierRelay> => {
  const relay = await startRelay({
    config: parseRelayConfig({ STENDAR_RELAY_HOST: '127.0.0.1', STENDAR_RELAY_PORT: '0' }),
    logger: new ConsoleLogger({}, { write: () => {} }),
  });
  return {
    url: `ws://127.0.0.1:${String(relay.port)}${RELAY_PATH}`,
    port: relay.port,
    stop: () => relay.stop(),
  };
};

interface Queue<Item> {
  readonly push: (item: Item) => void;
  readonly next: () => Promise<Item>;
}

const queue = <Item>(): Queue<Item> => {
  const items: Item[] = [];
  const waiters: ((item: Item) => void)[] = [];
  return {
    push: (item) => {
      const waiter = waiters.shift();
      if (waiter === undefined) items.push(item);
      else waiter(item);
    },
    next: () => {
      const item = items.shift();
      if (item !== undefined) return Promise.resolve(item);
      return new Promise<Item>((resolve) => {
        waiters.push(resolve);
      });
    },
  };
};

type Timed<Value> =
  | { readonly kind: 'value'; readonly value: Value }
  | { readonly kind: 'timeout' };

export const timed = async <Value>(
  work: Promise<Value>,
  milliseconds: number,
  signal: AbortSignal,
): Promise<Timed<Value>> => {
  const settled = new AbortController();
  const stop = () => settled.abort();
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([
      work.then((value) => ({ kind: 'value' as const, value })),
      delay(milliseconds, settled.signal).then(() => ({ kind: 'timeout' as const })),
    ]);
  } finally {
    settled.abort();
    signal.removeEventListener('abort', stop);
  }
};

export interface PhoneSocket {
  readonly notices: () => Promise<RelayNotice>;
  readonly frames: () => Promise<Uint8Array>;
  readonly closed: Promise<number>;
  readonly send: (data: string | Uint8Array) => void;
  readonly close: () => void;
}

const openSockets = new Set<WebSocket>();

export const closePhoneSockets = (): void => {
  for (const socket of openSockets) socket.close();
  openSockets.clear();
};

type SocketOpening =
  | { readonly kind: 'open'; readonly socket: PhoneSocket }
  | { readonly kind: 'unreachable' };

const openPhoneSocket = (url: string): Promise<SocketOpening> =>
  new Promise((resolve) => {
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    openSockets.add(socket);
    const notices = queue<RelayNotice>();
    const frames = queue<Uint8Array>();
    const closed = new Promise<number>((resolveClosed) => {
      socket.addEventListener('close', (event) => {
        openSockets.delete(socket);
        resolveClosed(event.code);
      });
    });
    socket.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (typeof event.data === 'string') {
        const parsed = parseRelayNotice(event.data);
        if (parsed.kind === 'notice') notices.push(parsed.notice);
        return;
      }
      if (event.data instanceof ArrayBuffer) frames.push(new Uint8Array(event.data));
    });
    socket.addEventListener('open', () => {
      resolve({
        kind: 'open',
        socket: {
          notices: notices.next,
          frames: frames.next,
          closed,
          send: (data) => {
            socket.send(typeof data === 'string' ? data : Uint8Array.from(data));
          },
          close: () => {
            socket.close();
          },
        },
      });
    });
    socket.addEventListener('error', () => {
      resolve({ kind: 'unreachable' });
    });
  });

type SocketEvent =
  | { readonly kind: 'notice'; readonly notice: RelayNotice }
  | { readonly kind: 'closed'; readonly closeCode: number };

const nextSocketEvent = (
  socket: PhoneSocket,
  milliseconds: number,
  signal: AbortSignal,
): Promise<Timed<SocketEvent>> =>
  timed(
    Promise.race<SocketEvent>([
      socket.notices().then((notice) => ({ kind: 'notice' as const, notice })),
      socket.closed.then((closeCode) => ({ kind: 'closed' as const, closeCode })),
    ]),
    milliseconds,
    signal,
  );

const retried = async <Outcome>(input: {
  readonly attempt: () => Promise<Outcome>;
  readonly settled: (outcome: Outcome) => boolean;
  readonly signal: AbortSignal;
}): Promise<Outcome> => {
  let last = await input.attempt();
  for (let tries = 1; tries < relayRegistrationAttempts; tries += 1) {
    if (input.settled(last)) return last;
    await delay(relayRetryMilliseconds, input.signal);
    last = await input.attempt();
  }
  return last;
};

type Handshaken =
  | { readonly kind: 'established'; readonly session: Session }
  | { readonly kind: 'failed'; readonly detail: string };

const completeHandshake = async (input: {
  readonly socket: PhoneSocket;
  readonly awaiting: AwaitingResponse;
  readonly named: string;
  readonly signal: AbortSignal;
}): Promise<Handshaken> => {
  input.socket.send(input.awaiting.frame);
  const response = await timed(input.socket.frames(), relayHandshakeMilliseconds, input.signal);
  if (response.kind === 'timeout') {
    input.socket.close();
    return { kind: 'failed', detail: `the ${input.named} handshake answered no response frame` };
  }
  const established = await input.awaiting.readResponse(response.value);
  if (established.kind !== 'established') {
    input.socket.close();
    return { kind: 'failed', detail: `the ${input.named} handshake ended ${established.reason}` };
  }
  input.socket.send(established.frame);
  return { kind: 'established', session: established.session };
};

export type DeviceRegistration =
  | { readonly kind: 'registered'; readonly socket: PhoneSocket }
  | { readonly kind: 'refused'; readonly closeCode: number }
  | { readonly kind: 'no-answer'; readonly detail: string };

export interface MailboxTokens {
  readonly token: RelayToken;
  readonly peerTokenHash: RelayTokenHash;
}

export const registerDevice = async (
  relayUrl: string,
  tokens: MailboxTokens,
  signal: AbortSignal,
): Promise<DeviceRegistration> => {
  const opening = await openPhoneSocket(relayUrl);
  if (opening.kind !== 'open') {
    return { kind: 'no-answer', detail: 'the phone could not reach the relay' };
  }
  const { socket } = opening;
  socket.send(JSON.stringify(await createRelayRegistration({ role: 'device', ...tokens })));
  const first = await nextSocketEvent(socket, relayRegistrationMilliseconds, signal);
  if (first.kind === 'timeout') {
    socket.close();
    return { kind: 'no-answer', detail: 'the relay answered no registration' };
  }
  if (first.value.kind === 'closed') return { kind: 'refused', closeCode: first.value.closeCode };
  if (first.value.notice.type !== 'registered') {
    socket.close();
    return { kind: 'refused', closeCode: await socket.closed };
  }
  return { kind: 'registered', socket };
};

const registerDeviceUntilOpen = (
  relayUrl: string,
  tokens: MailboxTokens,
  signal: AbortSignal,
): Promise<DeviceRegistration> =>
  retried({
    attempt: () => registerDevice(relayUrl, tokens, signal),
    settled: (outcome) => outcome.kind === 'registered',
    signal,
  });

export type PhoneMessage =
  | { readonly kind: 'message'; readonly message: RuntimeMessage }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'no-message' };

const receiveMessage = async (
  socket: PhoneSocket,
  session: Session,
  milliseconds: number,
  signal: AbortSignal,
): Promise<PhoneMessage> => {
  const frame = await timed(socket.frames(), milliseconds, signal);
  if (frame.kind === 'timeout') return { kind: 'no-message' };
  const opened = await session.open(frame.value);
  if (opened.kind !== 'opened') return { kind: 'unreadable' };
  const parsed = parseRuntimeMessage(new TextDecoder().decode(opened.plaintext));
  return parsed.kind === 'message'
    ? { kind: 'message', message: parsed.message }
    : { kind: 'unreadable' };
};

export interface PairingPhone {
  readonly code: PairingCode;
  readonly staticKey: StaticKey;
  readonly socket: PhoneSocket;
  readonly nextMessage: (milliseconds: number) => Promise<PhoneMessage>;
  readonly enterCode: (code: string) => Promise<boolean>;
  readonly daemonConfirmed: (assignment: RuntimeMessage) => Promise<boolean>;
}

const CODE_ANSWER_MILLISECONDS = 15_000;

export type PairingAttempt =
  | { readonly kind: 'handshaken'; readonly phone: PairingPhone }
  | { readonly kind: 'failed'; readonly detail: string };

export const pairingCodeOf = (
  link: string,
): { readonly kind: 'code'; readonly code: PairingCode } | { readonly kind: 'invalid' } => {
  const parsed = parsePairingLink(link);
  return parsed.kind === 'pairing-code' ? { kind: 'code', code: parsed.code } : { kind: 'invalid' };
};

export const joinPairingMailbox = (
  code: PairingCode,
  signal: AbortSignal,
): Promise<DeviceRegistration> =>
  registerDevice(
    code.relayUrl,
    { token: code.deviceToken, peerTokenHash: code.runtimeTokenHash },
    signal,
  );

export const pairAsPhone = async (input: {
  readonly link: string;
  readonly signal: AbortSignal;
}): Promise<PairingAttempt> => {
  const parsed = pairingCodeOf(input.link);
  if (parsed.kind !== 'code') return { kind: 'failed', detail: 'the link holds no pairing code' };
  const { code } = parsed;
  const registered = await registerDeviceUntilOpen(
    code.relayUrl,
    { token: code.deviceToken, peerTokenHash: code.runtimeTokenHash },
    input.signal,
  );
  if (registered.kind !== 'registered') {
    return {
      kind: 'failed',
      detail:
        registered.kind === 'refused'
          ? `the relay refused the phone with ${String(registered.closeCode)}`
          : registered.detail,
    };
  }
  const { socket } = registered;
  const staticKey = await StaticKey.generate();
  const handshaken = await completeHandshake({
    socket,
    awaiting: await initiatePairingHandshake({
      pairingSecret: code.pairingSecret,
      staticKey,
      responderKey: x25519PublicKey(code.responderKey),
    }),
    named: 'pairing',
    signal: input.signal,
  });
  if (handshaken.kind !== 'established') return { kind: 'failed', detail: handshaken.detail };
  const { session } = handshaken;
  const held: PhoneMessage[] = [];
  let confirmation: CodeConfirmation | null = null;
  const nextMessage = (milliseconds: number): Promise<PhoneMessage> => {
    const waiting = held.shift();
    return waiting === undefined
      ? receiveMessage(socket, session, milliseconds, input.signal)
      : Promise.resolve(waiting);
  };
  const sendSealed = async (text: string): Promise<boolean> => {
    const sealed = await session.seal(new TextEncoder().encode(text));
    if (sealed.kind !== 'sealed') return false;
    socket.send(sealed.frame);
    return true;
  };
  return {
    kind: 'handshaken',
    phone: {
      code,
      staticKey,
      socket,
      nextMessage,
      enterCode: async (entered) => {
        const offer = await offerCode({ code: entered, binding: session.binding });
        const shared = await sendSealed(
          encodePairingProof({
            version: PAIRED_PHONE_PROTOCOL_VERSION,
            type: 'code-share',
            share: encodeProofBytes(offer.share),
          }),
        );
        if (!shared) return false;
        const answer = await nextMessage(CODE_ANSWER_MILLISECONDS);
        if (answer.kind !== 'message' || answer.message.type !== 'code-answer') {
          held.push(answer);
          return true;
        }
        const confirmed = await offer.confirm(decodeProofBytes(answer.message.share));
        if (confirmed.kind !== 'confirmation') return false;
        confirmation = confirmed;
        return sendSealed(
          encodePairingProof({
            version: PAIRED_PHONE_PROTOCOL_VERSION,
            type: 'code-confirmation',
            tag: encodeProofBytes(confirmed.tag),
          }),
        );
      },
      daemonConfirmed: async (assignment) =>
        assignment.type === 'mailbox-assignment' &&
        confirmation !== null &&
        confirmation.answerConfirms(decodeProofBytes(assignment.confirmation)),
    },
  };
};

export interface ConnectedPhone {
  readonly socket: PhoneSocket;
  readonly request: (request: PhoneRequest) => Promise<PhoneMessage>;
}

export type PhoneConnection =
  | { readonly kind: 'connected'; readonly phone: ConnectedPhone }
  | { readonly kind: 'refused'; readonly closeCode: number }
  | { readonly kind: 'failed'; readonly detail: string };

export interface PairedMailbox {
  readonly relayUrl: string;
  readonly staticKey: StaticKey;
  readonly responderKey: Uint8Array;
  readonly deviceToken: RelayToken;
  readonly runtimeTokenHash: RelayTokenHash;
}

export const connectPairedPhone = async (
  mailbox: PairedMailbox,
  signal: AbortSignal,
): Promise<PhoneConnection> => {
  const registered = await registerDevice(
    mailbox.relayUrl,
    { token: mailbox.deviceToken, peerTokenHash: mailbox.runtimeTokenHash },
    signal,
  );
  if (registered.kind === 'refused') return registered;
  if (registered.kind !== 'registered') {
    return { kind: 'failed', detail: registered.detail };
  }
  const { socket } = registered;
  const mailboxId = await deriveMailboxId({
    runtimeTokenHash: mailbox.runtimeTokenHash,
    deviceTokenHash: await hashRelayToken(mailbox.deviceToken),
  });
  const handshaken = await completeHandshake({
    socket,
    awaiting: await initiateHandshake({
      prologue: pairedPhonePrologue(mailboxId),
      staticKey: mailbox.staticKey,
      responderKey: x25519PublicKey(mailbox.responderKey),
    }),
    named: 'pinned',
    signal,
  });
  if (handshaken.kind !== 'established') return { kind: 'failed', detail: handshaken.detail };
  const { session } = handshaken;
  return {
    kind: 'connected',
    phone: {
      socket,
      request: async (request) => {
        const sealed = await session.seal(new TextEncoder().encode(encodePhoneMessage(request)));
        if (sealed.kind !== 'sealed') return { kind: 'unreadable' };
        socket.send(sealed.frame);
        return receiveMessage(socket, session, relayRequestMilliseconds, signal);
      },
    },
  };
};

export const connectPairedPhoneUntilServed = (
  mailbox: PairedMailbox,
  signal: AbortSignal,
): Promise<PhoneConnection> =>
  retried({
    attempt: () => connectPairedPhone(mailbox, signal),
    settled: (outcome) => outcome.kind === 'connected',
    signal,
  });

export const awaitPeerOffline = async (
  socket: PhoneSocket,
  signal: AbortSignal,
): Promise<string> => {
  let last = 'none';
  for (let tries = 0; tries < peerNoticeAttempts; tries += 1) {
    const event = await nextSocketEvent(socket, relayNoticeMilliseconds, signal);
    if (event.kind === 'timeout') return last;
    if (event.value.kind === 'closed') return 'closed';
    const { notice } = event.value;
    last = notice.type === 'peer' ? notice.peer : notice.type;
    if (last === 'offline') return last;
  }
  return last;
};
