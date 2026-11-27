import {
  PAIRED_PHONE_PROTOCOL_VERSION,
  encodeRuntimeMessage,
  pairedPhonePrologue,
  pairingLink,
  parsePhoneRequest,
  type DecisionMaterial,
  type PairedPhoneErrorCode,
  type PhoneRequest,
  type PhoneRequestType,
  type RuntimeMessage,
  type WaitingProposalSummary,
} from '@stendar/paired-phone-protocol';
import {
  StaticKey,
  createPairingResponder,
  respondToHandshake,
  type HandshakeFailed,
  type PairingCandidate,
  type ResponderEstablished,
  type Session,
  type X25519PublicKey,
} from '@stendar/relay-channel';
import {
  createRelayRegistration,
  createRelayToken,
  deriveMailboxId,
  hashRelayToken,
  type RelayToken,
  type RelayTokenHash,
} from '@stendar/relay-protocol';

import { openRelaySocket, type RelaySocket } from '../src/relay-socket.js';

const initiationFrameType = 1;

export interface WaitingProposal {
  readonly summary: WaitingProposalSummary;
  readonly material: DecisionMaterial;
}

const sockets = new Set<RelaySocket>();

export const closeTestStendars = (): void => {
  for (const socket of sockets) socket.close();
  sockets.clear();
};

const connectRuntime = async (input: {
  readonly relayUrl: string;
  readonly token: RelayToken;
  readonly peerTokenHash: RelayTokenHash;
  readonly onFrame: (frame: Uint8Array) => Promise<void>;
}): Promise<RelaySocket> => {
  const registration = await createRelayRegistration({
    role: 'runtime',
    token: input.token,
    peerTokenHash: input.peerTokenHash,
  });
  let work = Promise.resolve();
  let settleRegistered: () => void = () => {};
  let failRegistered: (error: Error) => void = () => {};
  const registered = new Promise<void>((settle, fail) => {
    settleRegistered = settle;
    failRegistered = fail;
  });
  const socket = openRelaySocket({
    url: input.relayUrl,
    registration,
    onEvent: (event) => {
      switch (event.kind) {
        case 'peer':
          settleRegistered();
          return;
        case 'frame':
          work = work.then(() => input.onFrame(event.frame));
          return;
        case 'closed':
          failRegistered(new Error('the relay closed the test Stendar connection'));
          return;
      }
    },
  });
  sockets.add(socket);
  await registered;
  return socket;
};

export interface ReceivedPasskey {
  readonly credentialId: string;
  readonly publicKey: string;
  readonly algorithm: number;
  readonly origin: string;
}

export interface PairingAttempt {
  readonly link: string;
  readonly candidate: Promise<PairingCandidate>;
  readonly confirm: () => Promise<void>;
  readonly answerInsteadOfAssignment: (message: RuntimeMessage) => Promise<void>;
  readonly decline: () => void;
}

export interface LinkTargetFor {
  readonly relayUrl: string;
  readonly responderKey: Uint8Array;
  readonly deviceToken: RelayToken;
  readonly runtimeTokenHash: RelayTokenHash;
}

export interface TestStendar {
  readonly openPairing: (options?: {
    readonly answersHandshake: boolean;
  }) => Promise<PairingAttempt>;
  readonly openMailboxFor: (phoneKey: X25519PublicKey) => Promise<LinkTargetFor>;
  readonly requests: () => readonly PhoneRequest[];
  readonly passkey: Promise<ReceivedPasskey>;
  readonly pinnedSessions: () => number;
  readonly refuse: (type: PhoneRequestType, code: PairedPhoneErrorCode) => void;
  readonly stopAnswering: () => void;
  readonly stopAnsweringHandshakes: () => void;
  readonly goOffline: () => void;
  readonly comeOnline: () => Promise<void>;
}

type PinnedState =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'handshaking';
      readonly readCompletion: (
        frame: Uint8Array,
      ) => Promise<ResponderEstablished | HandshakeFailed>;
    }
  | { readonly kind: 'established'; readonly session: Session };

interface Mailbox {
  readonly runtimeToken: RelayToken;
  readonly deviceTokenHash: RelayTokenHash;
  readonly prologue: Uint8Array;
  readonly phoneKey: X25519PublicKey;
  socket: RelaySocket | null;
}

const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const sealedFrame = async (session: Session, message: RuntimeMessage): Promise<Uint8Array> => {
  const sealed = await session.seal(new TextEncoder().encode(encodeRuntimeMessage(message)));
  if (sealed.kind !== 'sealed') throw new Error(sealed.reason);
  return sealed.frame;
};

export const startTestStendar = async (input: {
  readonly relayUrl: string;
  readonly pageOrigin: string;
  readonly proposals: readonly WaitingProposal[];
}): Promise<TestStendar> => {
  const staticKey = await StaticKey.generate();
  const requests: PhoneRequest[] = [];
  const refusals = new Map<PhoneRequestType, PairedPhoneErrorCode>();
  const mailboxes: Mailbox[] = [];
  let answering = true;
  let answeringHandshakes = true;
  let pinnedSessions = 0;
  let settlePasskey: (passkey: ReceivedPasskey) => void = () => {};
  const passkey = new Promise<ReceivedPasskey>((settle) => {
    settlePasskey = settle;
  });

  const answer = (request: PhoneRequest): RuntimeMessage => {
    const { requestId } = request;
    const refusal = refusals.get(request.type);
    if (refusal !== undefined) return { version: 1, type: 'error', requestId, code: refusal };
    switch (request.type) {
      case 'list-waiting-proposals':
        return {
          version: PAIRED_PHONE_PROTOCOL_VERSION,
          type: 'waiting-proposals',
          requestId,
          proposals: input.proposals.map((proposal) => proposal.summary),
        };
      case 'read-decision-material': {
        const found = input.proposals.find(
          (proposal) => proposal.summary.actionId === request.actionId,
        );
        return found === undefined
          ? { version: 1, type: 'error', requestId, code: 'not-found' }
          : {
              version: 1,
              type: 'decision-material',
              requestId,
              actionId: request.actionId,
              material: found.material,
            };
      }
      case 'register-passkey':
        if (request.origin !== input.pageOrigin) {
          return { version: 1, type: 'error', requestId, code: 'invalid-request' };
        }
        settlePasskey({
          credentialId: request.credentialId,
          publicKey: request.publicKey,
          algorithm: request.algorithm,
          origin: request.origin,
        });
        return { version: 1, type: 'passkey-registered', requestId };
      case 'list-recent-decisions':
        return { version: 1, type: 'recent-decisions', requestId, decisions: [] };
    }
  };

  const connectMailbox = async (mailbox: Mailbox): Promise<void> => {
    let state: PinnedState = { kind: 'none' };
    const socket = await connectRuntime({
      relayUrl: input.relayUrl,
      token: mailbox.runtimeToken,
      peerTokenHash: mailbox.deviceTokenHash,
      onFrame: async (frame) => {
        if (frame[1] === initiationFrameType) {
          if (!answeringHandshakes) return;
          const answered = await respondToHandshake({
            frame,
            prologue: mailbox.prologue,
            staticKey,
            initiatorKey: mailbox.phoneKey,
          });
          state =
            answered.kind === 'failed'
              ? { kind: 'none' }
              : { kind: 'handshaking', readCompletion: answered.readCompletion };
          if (answered.kind !== 'failed') socket.send(answered.frame);
          return;
        }
        if (state.kind === 'handshaking') {
          const established = await state.readCompletion(frame);
          state =
            established.kind === 'failed'
              ? { kind: 'none' }
              : { kind: 'established', session: established.session };
          if (established.kind !== 'failed') pinnedSessions += 1;
          return;
        }
        if (state.kind !== 'established') return;
        const opened = await state.session.open(frame);
        if (opened.kind !== 'opened') throw new Error(opened.reason);
        const parsed = parsePhoneRequest(textOf(opened.plaintext));
        if (parsed.kind !== 'request') throw new Error(parsed.code);
        requests.push(parsed.request);
        if (!answering) return;
        socket.send(await sealedFrame(state.session, answer(parsed.request)));
      },
    });
    mailbox.socket = socket;
  };

  const openMailboxFor = async (phoneKey: X25519PublicKey): Promise<LinkTargetFor> => {
    const runtimeToken = createRelayToken();
    const deviceToken = createRelayToken();
    const runtimeTokenHash = await hashRelayToken(runtimeToken);
    const deviceTokenHash = await hashRelayToken(deviceToken);
    const mailbox: Mailbox = {
      runtimeToken,
      deviceTokenHash,
      prologue: pairedPhonePrologue(await deriveMailboxId({ runtimeTokenHash, deviceTokenHash })),
      phoneKey,
      socket: null,
    };
    mailboxes.push(mailbox);
    await connectMailbox(mailbox);
    return {
      relayUrl: input.relayUrl,
      responderKey: staticKey.publicKey,
      deviceToken,
      runtimeTokenHash,
    };
  };

  const openPairing = async (
    options: { readonly answersHandshake: boolean } = { answersHandshake: true },
  ): Promise<PairingAttempt> => {
    const pairingRuntimeToken = createRelayToken();
    const pairingDeviceToken = createRelayToken();
    const pairingSecret = globalThis.crypto.getRandomValues(new Uint8Array(32));
    const link = pairingLink({
      relayUrl: input.relayUrl,
      deviceToken: pairingDeviceToken,
      runtimeTokenHash: await hashRelayToken(pairingRuntimeToken),
      responderKey: staticKey.publicKey,
      pairingSecret,
    });
    const responder = createPairingResponder({ pairingSecret, staticKey });
    let pairingCompletion:
      | ((frame: Uint8Array) => Promise<PairingCandidate | HandshakeFailed>)
      | null = null;
    let settleCandidate: (candidate: PairingCandidate) => void = () => {};
    const candidate = new Promise<PairingCandidate>((settle) => {
      settleCandidate = settle;
    });
    const pairingSocket = await connectRuntime({
      relayUrl: input.relayUrl,
      token: pairingRuntimeToken,
      peerTokenHash: await hashRelayToken(pairingDeviceToken),
      onFrame: async (frame) => {
        if (pairingCompletion === null) {
          if (!options.answersHandshake) return;
          const answered = await responder.readInitiation(frame);
          if (answered.kind === 'failed') throw new Error(answered.reason);
          pairingCompletion = answered.readCompletion;
          pairingSocket.send(answered.frame);
          return;
        }
        const completed = await pairingCompletion(frame);
        if (completed.kind === 'failed') throw new Error(completed.reason);
        settleCandidate(completed);
      },
    });
    const answerOnPairing = async (
      message: (paired: PairingCandidate) => Promise<RuntimeMessage>,
    ) => {
      const paired = await candidate;
      const session = paired.confirm();
      pairingSocket.send(await sealedFrame(session, await message(paired)));
      pairingSocket.close();
    };
    return {
      link,
      candidate,
      confirm: () =>
        answerOnPairing(async (paired) => {
          const target = await openMailboxFor(paired.initiatorKey);
          return {
            version: PAIRED_PHONE_PROTOCOL_VERSION,
            type: 'mailbox-assignment',
            deviceToken: target.deviceToken,
            runtimeTokenHash: target.runtimeTokenHash,
          };
        }),
      answerInsteadOfAssignment: (message) => answerOnPairing(() => Promise.resolve(message)),
      decline: () => {
        pairingSocket.close();
      },
    };
  };

  return {
    openPairing,
    openMailboxFor,
    requests: () => [...requests],
    passkey,
    pinnedSessions: () => pinnedSessions,
    refuse: (type, code) => {
      refusals.set(type, code);
    },
    stopAnswering: () => {
      answering = false;
    },
    stopAnsweringHandshakes: () => {
      answeringHandshakes = false;
    },
    goOffline: () => {
      for (const mailbox of mailboxes) {
        if (mailbox.socket !== null) sockets.delete(mailbox.socket);
        mailbox.socket?.close();
        mailbox.socket = null;
      }
    },
    comeOnline: async () => {
      await Promise.all(mailboxes.map(connectMailbox));
    },
  };
};
