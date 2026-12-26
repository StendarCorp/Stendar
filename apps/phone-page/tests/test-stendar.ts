import {
  verifyWebAuthnAssertion,
  verifyWebAuthnRegistration,
  type WebAuthnCredential,
} from '@stendar/control/contracts';
import {
  PAIRED_PHONE_PROTOCOL_VERSION,
  encodeRuntimeMessage,
  pairedPhonePrologue,
  pairingLink,
  parsePairingProof,
  parsePhoneRequest,
  type DecisionMaterial,
  type PairedPhoneErrorCode,
  type PhoneDecisionOutcome,
  type PhonePushSubscription,
  type PhoneRequest,
  type PhoneRequestType,
  type RuntimeMessage,
  type WaitingProposalSummary,
} from '@stendar/paired-phone-protocol';
import {
  StaticKey,
  createCodeVerifier,
  createPairingResponder,
  respondToHandshake,
  type CodeAnswer,
  type CodeCheck,
  type CodeVerifier,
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

type WithheldApproval = NonNullable<
  Extract<RuntimeMessage, { readonly type: 'decision-material' }>['approval']
>;

const refusalOf = { emergency_stop: 'emergency-stop', unavailable: 'unavailable' } as const;

export interface WaitingProposal {
  readonly summary: WaitingProposalSummary;
  readonly material: DecisionMaterial;
  readonly outcomes: readonly PhoneDecisionOutcome[];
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

interface ReceivedPasskey {
  readonly credentialId: string;
  readonly publicKey: string;
  readonly algorithm: number;
  readonly origin: string;
}

interface RecordedDecision {
  readonly actionId: string;
  readonly outcome: 'approved_once' | 'rejected';
}

export const SHOWN_CODE = '042817';

export interface PairingAttempt {
  readonly link: string;
  readonly candidate: Promise<PairingCandidate>;
  readonly nextTry: () => Promise<{ readonly matched: boolean }>;
  readonly acceptCode: () => Promise<void>;
  readonly refuseCode: (attemptsLeft: number) => Promise<void>;
  readonly answerInsteadOfAssignment: (message: RuntimeMessage) => Promise<void>;
  readonly decline: () => void;
}

interface LinkTargetFor {
  readonly relayUrl: string;
  readonly responderKey: Uint8Array;
  readonly deviceToken: RelayToken;
  readonly runtimeTokenHash: RelayTokenHash;
}

export interface TestStendar {
  readonly openPairing: (options?: {
    readonly answersHandshake?: boolean;
    readonly shownCode?: string;
    readonly answersEachShareTwice?: boolean;
  }) => Promise<PairingAttempt>;
  readonly openMailboxFor: (phoneKey: X25519PublicKey) => Promise<LinkTargetFor>;
  readonly requests: () => readonly PhoneRequest[];
  readonly passkey: Promise<ReceivedPasskey>;
  readonly decisions: () => readonly RecordedDecision[];
  readonly stops: () => number;
  readonly isStopped: () => boolean;
  readonly resume: () => void;
  readonly pushServerKey: Uint8Array<ArrayBuffer>;
  readonly pushSubscription: () => PhonePushSubscription | null;
  readonly pinnedSessions: () => number;
  readonly refuse: (type: PhoneRequestType, code: PairedPhoneErrorCode) => void;
  readonly withhold: (actionId: string, approval: WithheldApproval) => void;
  readonly cannotRead: (count: number) => void;
  readonly withholdBefore: (
    type: PhoneRequestType,
    actionId: string,
    approval: WithheldApproval,
  ) => void;
  readonly endElsewhere: (actionId: string, by: 'expiry' | 'stop') => void;
  readonly stopAnswering: () => void;
  readonly loseAnswerAndGoOffline: (type: PhoneRequestType) => void;
  readonly holdAnswer: (type: PhoneRequestType) => void;
  readonly sendHeldAnswer: () => Promise<void>;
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
  const pushServerKey = Uint8Array.of(
    0x04,
    ...globalThis.crypto.getRandomValues(new Uint8Array(64)),
  );
  let pushSubscription: PhonePushSubscription | null = null;
  const mailboxes: Mailbox[] = [];
  let answering = true;
  let answeringHandshakes = true;
  let pinnedSessions = 0;
  let settlePasskey: (passkey: ReceivedPasskey) => void = () => {};
  const passkey = new Promise<ReceivedPasskey>((settle) => {
    settlePasskey = settle;
  });

  const challenges = new Map<
    string,
    {
      readonly purpose: 'registration' | 'decision';
      readonly challenge: string;
      readonly actionId: string;
      readonly outcome: 'approve' | 'reject';
    }
  >();
  const decisions: RecordedDecision[] = [];
  const settled = new Set<string>();
  const stoppedActions = new Set<string>();
  const withheld = new Map<string, WithheldApproval>();
  let unreadable = 0;
  const withheldBefore = new Map<PhoneRequestType, () => void>();
  const endElsewhere = (actionId: string, by: 'expiry' | 'stop'): void => {
    settled.add(actionId);
    if (by === 'stop') stoppedActions.add(actionId);
  };
  let held: WebAuthnCredential | null = null;
  let stops = 0;
  const takenStops = new Map<string, 'in-force' | 'lifted'>();
  const lostAnswers = new Set<PhoneRequestType>();
  const heldAnswers = new Set<PhoneRequestType>();
  let sendHeldAnswer: () => Promise<void> = () => Promise.reject(new Error('no answer is held'));

  const randomBase64url = (): string =>
    btoa(
      Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), (byte) =>
        String.fromCharCode(byte),
      ).join(''),
    )
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/u, '');

  const newChallengeId = (): string =>
    `ppc_${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')}`;

  const expiresAt = (): string => new Date(Date.now() + 120_000).toISOString();

  const refused = (requestId: string, code: PairedPhoneErrorCode): RuntimeMessage => ({
    version: 1,
    type: 'error',
    requestId,
    code,
  });

  const waiting = () =>
    input.proposals.filter((proposal) => !settled.has(proposal.summary.actionId));

  const answer = async (request: PhoneRequest): Promise<RuntimeMessage> => {
    const { requestId } = request;
    withheldBefore.get(request.type)?.();
    const refusal = refusals.get(request.type);
    if (refusal !== undefined) return refused(requestId, refusal);
    switch (request.type) {
      case 'list-waiting-proposals':
        return {
          version: PAIRED_PHONE_PROTOCOL_VERSION,
          type: 'waiting-proposals',
          requestId,
          proposals: waiting().map((proposal) => proposal.summary),
          ...(unreadable === 0 ? {} : { unreadable }),
        };
      case 'read-decision-material': {
        if (stoppedActions.has(request.actionId)) return refused(requestId, 'emergency-stop');
        const found = waiting().find((proposal) => proposal.summary.actionId === request.actionId);
        if (found === undefined) return refused(requestId, 'not-found');
        const approval = withheld.get(request.actionId);
        return {
          version: 1,
          type: 'decision-material',
          requestId,
          actionId: request.actionId,
          material: found.material,
          outcomes: found.outcomes.filter(
            (outcome) => approval === undefined || outcome === 'reject',
          ),
          ...(approval === undefined ? {} : { approval }),
        };
      }
      case 'begin-passkey-registration': {
        if (held !== null) return refused(requestId, 'passkey-already-registered');
        const challengeId = newChallengeId();
        const challenge = randomBase64url();
        challenges.set(challengeId, {
          purpose: 'registration',
          challenge,
          actionId: '',
          outcome: 'reject',
        });
        return {
          version: 1,
          type: 'passkey-registration-challenge',
          requestId,
          challengeId,
          challenge,
          expiresAt: expiresAt(),
          relyingPartyId: new URL(input.pageOrigin).hostname,
          algorithm: -7,
        };
      }
      case 'register-passkey': {
        const open = challenges.get(request.challengeId);
        if (open?.purpose !== 'registration') return refused(requestId, 'challenge-rejected');
        if (held !== null) return refused(requestId, 'passkey-already-registered');
        const checked = await verifyWebAuthnRegistration({
          registration: {
            credentialId: request.credentialId,
            clientDataJSON: request.clientDataJSON,
            attestationObject: request.attestationObject,
          },
          expectedChallenge: open.challenge,
          expectedOrigin: input.pageOrigin,
        });
        if (checked.kind !== 'verified') return refused(requestId, 'assertion-rejected');
        challenges.delete(request.challengeId);
        held = checked.credential;
        settlePasskey({
          credentialId: checked.credential.credentialId,
          publicKey: checked.credential.publicKey,
          algorithm: checked.credential.algorithm,
          origin: input.pageOrigin,
        });
        return { version: 1, type: 'passkey-registered', requestId };
      }
      case 'begin-decision': {
        if (held === null && request.outcome === 'approve') {
          return refused(requestId, 'passkey-missing');
        }
        if (stoppedActions.has(request.actionId)) return refused(requestId, 'emergency-stop');
        const found = waiting().find((proposal) => proposal.summary.actionId === request.actionId);
        if (found === undefined) return refused(requestId, 'not-found');
        const approval = withheld.get(request.actionId);
        if (request.outcome === 'approve' && approval !== undefined) {
          return refused(requestId, refusalOf[approval]);
        }
        const challengeId = newChallengeId();
        const challenge = randomBase64url();
        challenges.set(challengeId, {
          purpose: 'decision',
          challenge,
          actionId: request.actionId,
          outcome: request.outcome,
        });
        return {
          version: 1,
          type: 'decision-challenge',
          requestId,
          challengeId,
          challenge,
          expiresAt: expiresAt(),
          credentialId: request.outcome === 'approve' && held !== null ? held.credentialId : null,
          relyingPartyId: new URL(input.pageOrigin).hostname,
          actionId: request.actionId,
          outcome: request.outcome,
        };
      }
      case 'decide': {
        const open = challenges.get(request.challengeId);
        if (open?.purpose !== 'decision') return refused(requestId, 'challenge-rejected');
        const { assertion } = request;
        const confirming = held;
        if (assertion === undefined ? open.outcome !== 'reject' : confirming === null) {
          return refused(requestId, 'passkey-missing');
        }
        const found = input.proposals.find(
          (proposal) => proposal.summary.actionId === open.actionId,
        );
        if (found === undefined || settled.has(open.actionId)) {
          return refused(requestId, 'stale');
        }
        const approval = withheld.get(open.actionId);
        if (open.outcome === 'approve' && approval !== undefined) {
          return refused(requestId, refusalOf[approval]);
        }
        const checked =
          assertion === undefined || confirming === null
            ? null
            : await verifyWebAuthnAssertion({
                assertion,
                expectedChallenge: open.challenge,
                expectedOrigin: input.pageOrigin,
                credential: confirming,
              });
        if (checked !== null && checked.kind !== 'verified') {
          return refused(requestId, 'assertion-rejected');
        }
        challenges.delete(request.challengeId);
        held =
          checked === null || confirming === null
            ? held
            : { ...confirming, signCount: checked.signCount };
        settled.add(open.actionId);
        const outcome = open.outcome === 'approve' ? 'approved_once' : 'rejected';
        decisions.push({ actionId: open.actionId, outcome });
        return {
          version: 1,
          type: 'decided',
          requestId,
          actionId: open.actionId,
          outcome,
          title: found.material.title,
        };
      }
      case 'emergency-stop': {
        const taken = takenStops.get(request.stopId);
        if (taken === 'in-force') return { version: 1, type: 'already-stopped', requestId };
        if (taken === 'lifted') return refused(requestId, 'stale');
        stops += 1;
        takenStops.set(request.stopId, 'in-force');
        const cancelled = waiting().map((proposal) => proposal.summary.actionId);
        for (const actionId of cancelled) endElsewhere(actionId, 'stop');
        return { version: 1, type: 'stopped', requestId, cancelled: cancelled.length };
      }
      case 'list-recent-decisions':
        return { version: 1, type: 'recent-decisions', requestId, decisions: [] };
      case 'read-notifications':
      case 'turn-on-notifications':
      case 'turn-off-notifications':
        if (request.type === 'turn-on-notifications') pushSubscription = request.subscription;
        if (request.type === 'turn-off-notifications') pushSubscription = null;
        return {
          version: 1,
          type: 'notifications',
          requestId,
          enabled: pushSubscription !== null,
          applicationServerKey: pushServerKey,
        };
    }
  };

  const goOffline = (): void => {
    for (const mailbox of mailboxes) {
      if (mailbox.socket !== null) sockets.delete(mailbox.socket);
      mailbox.socket?.close();
      mailbox.socket = null;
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
        const answered = await answer(parsed.request);
        if (heldAnswers.delete(parsed.request.type)) {
          sendHeldAnswer = async () => {
            if (state.kind !== 'established') throw new Error('the phone is not connected');
            socket.send(await sealedFrame(state.session, answered));
          };
          return;
        }
        if (lostAnswers.delete(parsed.request.type)) {
          goOffline();
          return;
        }
        socket.send(await sealedFrame(state.session, answered));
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
    options: {
      readonly answersHandshake?: boolean;
      readonly shownCode?: string;
      readonly answersEachShareTwice?: boolean;
    } = {},
  ): Promise<PairingAttempt> => {
    const answersHandshake = options.answersHandshake ?? true;
    const shownCode = options.shownCode ?? SHOWN_CODE;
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
    let session: Session | null = null;
    let verifier: CodeVerifier | null = null;
    let check: CodeAnswer['check'] | null = null;
    const tries: CodeCheck[] = [];
    const tryWaiters: ((checked: CodeCheck) => void)[] = [];
    const nextCheck = (): Promise<CodeCheck> => {
      const checked = tries.shift();
      return checked === undefined
        ? new Promise((settle) => {
            tryWaiters.push(settle);
          })
        : Promise.resolve(checked);
    };
    const pairingSocket = await connectRuntime({
      relayUrl: input.relayUrl,
      token: pairingRuntimeToken,
      peerTokenHash: await hashRelayToken(pairingDeviceToken),
      onFrame: async (frame) => {
        if (session !== null && verifier !== null) {
          const opened = await session.open(frame);
          if (opened.kind !== 'opened')
            throw new Error('the phone sent a frame Stendar cannot open');
          const parsed = parsePairingProof(textOf(opened.plaintext));
          if (parsed.kind !== 'proof') throw new Error('the phone sent something but a proof');
          const { proof } = parsed;
          if (proof.type === 'code-share') {
            const answer = await verifier.answer(proof.share);
            if (answer.kind !== 'answer') throw new Error('the phone sent an invalid share');
            check = answer.check;
            const answers = options.answersEachShareTwice === true ? 2 : 1;
            for (let sent = 0; sent < answers; sent += 1) {
              pairingSocket.send(
                await sealedFrame(session, {
                  version: PAIRED_PHONE_PROTOCOL_VERSION,
                  type: 'code-answer',
                  share: answer.share,
                }),
              );
            }
            return;
          }
          if (check === null) throw new Error('the phone confirmed before it shared');
          const checked = await check(proof.tag);
          check = null;
          const waiter = tryWaiters.shift();
          if (waiter === undefined) tries.push(checked);
          else waiter(checked);
          return;
        }
        if (pairingCompletion === null) {
          if (!answersHandshake) return;
          const answered = await responder.readInitiation(frame);
          if (answered.kind === 'failed') throw new Error(answered.reason);
          pairingCompletion = answered.readCompletion;
          pairingSocket.send(answered.frame);
          return;
        }
        const completed = await pairingCompletion(frame);
        if (completed.kind === 'failed') throw new Error(completed.reason);
        const established = completed.session();
        verifier = await createCodeVerifier({ code: shownCode, binding: established.binding });
        session = established;
        settleCandidate(completed);
      },
    });
    const answerCode = async (
      message: (paired: PairingCandidate, checked: CodeCheck) => Promise<RuntimeMessage>,
      close: boolean,
    ) => {
      const paired = await candidate;
      const checked = await nextCheck();
      if (session === null) throw new Error('the pairing has no session');
      pairingSocket.send(await sealedFrame(session, await message(paired, checked)));
      if (close) pairingSocket.close();
    };
    return {
      link,
      candidate,
      nextTry: async () => ({ matched: (await nextCheck()).kind === 'matched' }),
      acceptCode: () =>
        answerCode(async (paired, checked) => {
          const target = await openMailboxFor(paired.initiatorKey);
          return {
            version: PAIRED_PHONE_PROTOCOL_VERSION,
            type: 'mailbox-assignment',
            deviceToken: target.deviceToken,
            runtimeTokenHash: target.runtimeTokenHash,
            confirmation:
              checked.kind === 'matched'
                ? checked.tag
                : globalThis.crypto.getRandomValues(new Uint8Array(64)),
          };
        }, true),
      refuseCode: (attemptsLeft) =>
        answerCode(
          () =>
            Promise.resolve({
              version: PAIRED_PHONE_PROTOCOL_VERSION,
              type: 'terminal-code-refused',
              attemptsLeft,
            }),
          attemptsLeft === 0,
        ),
      answerInsteadOfAssignment: (message) => answerCode(() => Promise.resolve(message), true),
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
    decisions: () => [...decisions],
    stops: () => stops,
    isStopped: () => [...takenStops.values()].includes('in-force'),
    resume: () => {
      for (const stopId of takenStops.keys()) takenStops.set(stopId, 'lifted');
    },
    pushServerKey,
    pushSubscription: () => pushSubscription,
    pinnedSessions: () => pinnedSessions,
    refuse: (type, code) => {
      refusals.set(type, code);
    },
    withhold: (actionId, approval) => {
      withheld.set(actionId, approval);
    },
    cannotRead: (count) => {
      unreadable = count;
    },
    withholdBefore: (type, actionId, approval) => {
      withheldBefore.set(type, () => {
        withheld.set(actionId, approval);
      });
    },
    endElsewhere,
    stopAnswering: () => {
      answering = false;
    },
    stopAnsweringHandshakes: () => {
      answeringHandshakes = false;
    },
    loseAnswerAndGoOffline: (type) => {
      lostAnswers.add(type);
    },
    holdAnswer: (type) => {
      heldAnswers.add(type);
    },
    sendHeldAnswer: () => sendHeldAnswer(),
    goOffline,
    comeOnline: async () => {
      await Promise.all(mailboxes.map(connectMailbox));
    },
  };
};
