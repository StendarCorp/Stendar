import diagnostics from 'node:diagnostics_channel';
import { Socket } from 'node:net';
import { ConsoleLogger } from '@stendar/core';
import {
  encodePairingProof,
  encodePhoneMessage,
  PAIRED_PHONE_PROTOCOL_VERSION,
  pairedPhonePrologue,
  parsePairingLink,
  parseRuntimeMessage,
  type PairingCode,
  type PhoneRequest,
  type RuntimeMessage,
} from '@stendar/paired-phone-protocol';
import type { RunningRelay } from '@stendar/relay';
import {
  StaticKey,
  initiateHandshake,
  initiatePairingHandshake,
  offerCode,
  x25519PublicKey,
  type CodeConfirmation,
  type Session,
} from '@stendar/relay-channel';
import {
  RELAY_PATH,
  createRelayRegistration,
  deriveMailboxId,
  hashRelayToken,
  parseRelayNotice,
  relayConnectionUrl,
  type RelayNotice,
  type RelayToken,
  type RelayTokenHash,
} from '@stendar/relay-protocol';
import { vi } from 'vitest';

import {
  isRelayEdgeFixtureUpstream,
  startRelayEdgeFixture,
} from '../../../../tooling/verify-stendar/src/relay-edge-fixture.js';

export const relayWait = { timeout: 10_000 } as const;

const queue = <Item>() => {
  const items: Item[] = [];
  const waiters: ((item: Item) => void)[] = [];
  return {
    push: (item: Item) => {
      const waiter = waiters.shift();
      if (waiter === undefined) items.push(item);
      else waiter(item);
    },
    next: (): Promise<Item> => {
      const item = items.shift();
      return item === undefined
        ? new Promise((resolve) => {
            waiters.push(resolve);
          })
        : Promise.resolve(item);
    },
  };
};

const runningRelays = new Set<RunningRelay>();
const openSockets = new Set<WebSocket>();

export const stopRelayHarness = async (): Promise<void> => {
  for (const socket of openSockets) socket.close();
  openSockets.clear();
  await Promise.all([...runningRelays].map((relay) => relay.stop()));
  runningRelays.clear();
};

export interface TestRelay {
  readonly url: string;
  readonly port: number;
  readonly stop: () => Promise<void>;
}

export const startTestRelay = async (env: Record<string, string> = {}): Promise<TestRelay> => {
  const relay = await startRelayEdgeFixture({
    env,
    logger: new ConsoleLogger({}, { write: () => {} }),
  });
  runningRelays.add(relay);
  return {
    url: `ws://127.0.0.1:${String(relay.port)}${RELAY_PATH}`,
    port: relay.port,
    stop: async () => {
      runningRelays.delete(relay);
      await relay.stop();
    },
  };
};

export interface TcpConnection {
  readonly address: string;
  readonly port: number;
}

export const recordTcpConnections = (): {
  readonly connections: () => readonly TcpConnection[];
  readonly stop: () => void;
} => {
  const connections: TcpConnection[] = [];
  const listener = (message: unknown) => {
    const socket =
      typeof message === 'object' &&
      message !== null &&
      'socket' in message &&
      message.socket instanceof Socket
        ? message.socket
        : undefined;
    socket?.once('connect', () => {
      if (
        isRelayEdgeFixtureUpstream(socket) ||
        socket.remotePort === undefined ||
        socket.remoteAddress === undefined
      )
        return;
      connections.push({ address: socket.remoteAddress, port: socket.remotePort });
    });
  };
  diagnostics.subscribe('net.client.socket', listener);
  return {
    connections: () => [...connections],
    stop: () => {
      diagnostics.unsubscribe('net.client.socket', listener);
    },
  };
};

interface PhoneSocket {
  readonly notices: () => Promise<RelayNotice>;
  readonly frames: () => Promise<Uint8Array>;
  readonly closed: Promise<number>;
  readonly send: (data: string | Uint8Array) => void;
  readonly close: () => void;
}

const openPhoneSocket = (url: string): Promise<PhoneSocket> =>
  new Promise((resolve, reject) => {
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
        notices: notices.next,
        frames: frames.next,
        closed,
        send: (data) => {
          socket.send(typeof data === 'string' ? data : Uint8Array.from(data));
        },
        close: () => {
          socket.close();
        },
      });
    });
    socket.addEventListener('error', () => {
      reject(new Error('the phone could not reach the relay'));
    });
  });

export type DeviceRegistration =
  | { readonly kind: 'registered'; readonly socket: PhoneSocket; readonly peer: string }
  | { readonly kind: 'refused'; readonly closeCode: number };

const registerDevice = async (
  relayUrl: string,
  tokens: { readonly token: RelayToken; readonly peerTokenHash: RelayTokenHash },
): Promise<DeviceRegistration> => {
  const registration = await createRelayRegistration({ role: 'device', ...tokens });
  const socket = await openPhoneSocket(relayConnectionUrl(relayUrl, registration));
  socket.send(JSON.stringify(registration));
  const first = await Promise.race([
    socket.notices().then((notice) => ({ kind: 'notice' as const, notice })),
    socket.closed.then((closeCode) => ({ kind: 'closed' as const, closeCode })),
  ]);
  if (first.kind === 'closed') return { kind: 'refused', closeCode: first.closeCode };
  if (first.notice.type !== 'registered') {
    socket.close();
    return { kind: 'refused', closeCode: await socket.closed };
  }
  return { kind: 'registered', socket, peer: first.notice.peer };
};

const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const receiveMessage = async (
  socket: PhoneSocket,
  session: Session,
): Promise<RuntimeMessage | { readonly kind: 'unreadable' }> => {
  const opened = await session.open(await socket.frames());
  if (opened.kind !== 'opened') return { kind: 'unreadable' };
  const parsed = parseRuntimeMessage(textOf(opened.plaintext));
  return parsed.kind === 'message' ? parsed.message : { kind: 'unreadable' };
};

export interface PairingPhone {
  readonly code: PairingCode;
  readonly staticKey: StaticKey;
  readonly socket: PhoneSocket;
  readonly nextMessage: () => Promise<RuntimeMessage | { readonly kind: 'unreadable' }>;
  readonly sendSealed: (text: string) => Promise<void>;
  readonly enterCode: (code: string) => Promise<void>;
  readonly daemonConfirmed: (
    assignment: RuntimeMessage | { readonly kind: 'unreadable' },
  ) => Promise<boolean>;
}

const sealedSender =
  (socket: PhoneSocket, session: Session) =>
  async (text: string): Promise<void> => {
    const sealed = await session.seal(new TextEncoder().encode(text));
    if (sealed.kind !== 'sealed') throw new Error('the pairing session closed');
    socket.send(sealed.frame);
  };

export const pairingCodeOf = (link: string): PairingCode => {
  const parsed = parsePairingLink(link);
  if (parsed.kind !== 'pairing-code')
    throw new Error(`the link holds no pairing code: ${parsed.kind}`);
  return parsed.code;
};

const joinPairingMailboxOnce = (code: PairingCode): Promise<DeviceRegistration> =>
  registerDevice(code.relayUrl, { token: code.deviceToken, peerTokenHash: code.runtimeTokenHash });

export type PairingMailboxTry =
  | { readonly kind: 'refused'; readonly closeCode: number }
  | { readonly kind: 'held-open' };

export const tryPairingMailbox = async (code: PairingCode): Promise<PairingMailboxTry> => {
  const registration = await joinPairingMailboxOnce(code);
  if (registration.kind === 'refused') return registration;
  registration.socket.close();
  return { kind: 'held-open' };
};

export const joinOpenPairingMailbox = (
  code: PairingCode,
): Promise<Extract<DeviceRegistration, { readonly kind: 'registered' }>> =>
  vi.waitFor(async () => {
    const registration = await joinPairingMailboxOnce(code);
    if (registration.kind !== 'registered') {
      throw new Error(`the relay refused the phone with ${String(registration.closeCode)}`);
    }
    return registration;
  }, relayWait);

export const pairPhone = async (
  link: string,
  options: { readonly pairingSecret?: Uint8Array } = {},
): Promise<PairingPhone | { readonly kind: 'handshake-failed' }> => {
  const code = pairingCodeOf(link);
  const registered = await joinOpenPairingMailbox(code);
  const staticKey = await StaticKey.generate();
  const awaiting = await initiatePairingHandshake({
    pairingSecret: options.pairingSecret ?? code.pairingSecret,
    staticKey,
    responderKey: x25519PublicKey(code.responderKey),
  });
  registered.socket.send(awaiting.frame);
  const response = await Promise.race([
    registered.socket.frames(),
    registered.socket.closed.then(() => null),
  ]);
  if (response === null) return { kind: 'handshake-failed' };
  const established = await awaiting.readResponse(response);
  if (established.kind !== 'established') {
    registered.socket.close();
    return { kind: 'handshake-failed' };
  }
  registered.socket.send(established.frame);
  const { session } = established;
  const sendSealed = sealedSender(registered.socket, session);
  const held: (RuntimeMessage | { readonly kind: 'unreadable' })[] = [];
  let confirmation: CodeConfirmation | null = null;
  const nextMessage = () => held.shift() ?? receiveMessage(registered.socket, session);
  return {
    code,
    staticKey,
    socket: registered.socket,
    nextMessage: () => Promise.resolve(nextMessage()),
    sendSealed,
    enterCode: async (entered) => {
      const offer = await offerCode({ code: entered, binding: session.binding });
      await sendSealed(
        encodePairingProof({
          version: PAIRED_PHONE_PROTOCOL_VERSION,
          type: 'code-share',
          share: offer.share,
        }),
      );
      const answer = await nextMessage();
      if (!('type' in answer) || answer.type !== 'code-answer') {
        held.push(answer);
        return;
      }
      const confirmed = await offer.confirm(answer.share);
      if (confirmed.kind !== 'confirmation') throw new Error('the daemon sent an invalid share');
      confirmation = confirmed;
      await sendSealed(
        encodePairingProof({
          version: PAIRED_PHONE_PROTOCOL_VERSION,
          type: 'code-confirmation',
          tag: confirmed.tag,
        }),
      );
    },
    daemonConfirmed: async (assignment) =>
      'type' in assignment &&
      assignment.type === 'mailbox-assignment' &&
      confirmation !== null &&
      confirmation.answerConfirms(assignment.confirmation),
  };
};

export interface PairedPhone {
  readonly socket: PhoneSocket;
  readonly request: (
    request: PhoneRequest | string,
  ) => Promise<RuntimeMessage | { readonly kind: 'unreadable' }>;
}

export const connectPairedPhone = async (input: {
  readonly relayUrl: string;
  readonly staticKey: StaticKey;
  readonly responderKey: Uint8Array;
  readonly deviceToken: RelayToken;
  readonly runtimeTokenHash: RelayTokenHash;
}): Promise<PairedPhone | { readonly kind: 'refused'; readonly closeCode: number }> => {
  const registered = await registerDevice(input.relayUrl, {
    token: input.deviceToken,
    peerTokenHash: input.runtimeTokenHash,
  });
  if (registered.kind !== 'registered') return registered;
  const mailboxId = await deriveMailboxId({
    runtimeTokenHash: input.runtimeTokenHash,
    deviceTokenHash: await hashRelayToken(input.deviceToken),
  });
  const awaiting = await initiateHandshake({
    prologue: pairedPhonePrologue(mailboxId),
    staticKey: input.staticKey,
    responderKey: x25519PublicKey(input.responderKey),
  });
  registered.socket.send(awaiting.frame);
  const established = await awaiting.readResponse(await registered.socket.frames());
  if (established.kind !== 'established') throw new Error('the pinned handshake failed');
  registered.socket.send(established.frame);
  const { session } = established;
  return {
    socket: registered.socket,
    request: async (request) => {
      const sealed = await session.seal(
        new TextEncoder().encode(
          typeof request === 'string' ? request : encodePhoneMessage(request),
        ),
      );
      if (sealed.kind !== 'sealed') throw new Error('the phone session closed');
      registered.socket.send(sealed.frame);
      return receiveMessage(registered.socket, session);
    },
  };
};
