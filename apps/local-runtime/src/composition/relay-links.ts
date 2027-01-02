import type { OperationGrantEvidence } from '@stendar/control/contracts';
import { Buffer } from 'node:buffer';
import { randomBytes as nodeRandomBytes, randomInt } from 'node:crypto';
import {
  Cause,
  Data,
  Deferred,
  Effect,
  FiberSet,
  Option,
  Semaphore,
  type Fiber,
  type Scope,
} from 'effect';
import {
  MAXIMUM_OPEN_PAIRED_PHONES,
  PAIRED_PHONE_PAIRING_LIFETIME_MILLISECONDS,
  PairedPhoneKeySchema,
  RELAY_PAIRING_CONFIRM_HANDSHAKE_MILLISECONDS,
  RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS,
  RelayPairingIdSchema,
  RelayUrlSchema,
  STENDAR_OPERATED_RELAY_URL,
  type MessagingChannelId,
  type RelayAdmissionState,
  type RelayConnectionState,
  type RelayEndpoint,
  type PairedPhoneName,
  type RelayOperationPrograms,
  type RelayPairingEndReason,
  type RelayPairingId,
  type RelayPairingView,
  type RelayRefusal,
  type RelaySettings,
} from '@stendar/control/authority/messaging';
import type {
  ActivePairedPhoneLink,
  PairedPhonePrograms,
  PhoneNotifications,
  PhoneRead,
} from '@stendar/control/coordination/paired-phone';
import type {
  PairedPhoneDecisionPrograms,
  PhoneRefusal,
  PhoneStopRefusal,
} from '@stendar/control/coordination/paired-phone-decision';
import type { HumanId } from '@stendar/control/identity';
import {
  defectOnRejection,
  type ResourceUnavailable,
  type StorageTransactionError,
} from '@stendar/control/resources';
import {
  PAIRED_PHONE_PROTOCOL_VERSION,
  TERMINAL_CODE_ATTEMPTS,
  TerminalCodeSchema,
  encodeRuntimeMessage,
  pairedPhonePrologue,
  pairingLink,
  parsePairingProof,
  parsePhoneRequest,
  type PairedPhoneErrorCode,
  type RuntimeMessage,
  type TerminalCode,
} from '@stendar/paired-phone-protocol';
import {
  MAX_FRAME_BYTES,
  StaticKey,
  createCodeVerifier,
  createPairingResponder,
  frameKind,
  respondToHandshake,
  x25519PublicKey,
  type CodeAnswer,
  type CodeVerifier,
  type HandshakeFailed,
  type PairingCandidate,
  type PairingResponder,
  type ResponderEstablished,
  type Session,
} from '@stendar/relay-channel';
import {
  RELAY_REFUSAL_CLOSE_CODES,
  RelayAdmissionValueSchema,
  RelayRefusalCodeSchema,
  RelayTokenSchema,
  createRelayRegistration,
  createRelayToken,
  deriveMailboxId,
  hashRelayToken,
  parseRelayNotice,
  relayConnectionUrl,
  type MailboxId,
  type RelayRefusalCode,
  type RelayRegistration,
  type RelayToken,
  type RelayTokenHash,
} from '@stendar/relay-protocol';
import type { RelaySocket, RelayTransport } from '../adapters/relay-websocket.js';

const RELAY_RECONNECT_BASE_MILLISECONDS = 1_000;
export const RELAY_RECONNECT_CAP_MILLISECONDS = 60_000;
const RELAY_STABLE_LINK_MILLISECONDS = 30_000;
export const RELAY_TEXT_MAXIMUM_LENGTH = 4_096;
export const RELAY_LINK_QUEUE_DEPTH = 32;
export const PHONE_INITIATIONS_PER_MINUTE = 6;
export const PHONE_REQUESTS_PER_MINUTE = 60;
const PHONE_CONTACT_WRITE_INTERVAL_MILLISECONDS = 60_000;
const minuteMilliseconds = 60_000;
const maximumBackoffExponent = 16;
const maximumRememberedPairings = 16;
const localCloseCode = 1_000;

export const relayReconnectDelay = (attempt: number, random: () => number): number =>
  Math.floor(
    random() *
      Math.min(
        RELAY_RECONNECT_CAP_MILLISECONDS,
        RELAY_RECONNECT_BASE_MILLISECONDS * 2 ** Math.min(attempt, maximumBackoffExponent),
      ),
  );

class RelayStaticKeyUnavailable extends Data.TaggedError('RelayStaticKeyUnavailable')<{
  readonly cause: unknown;
}> {}

const mintPairingLink = (input: {
  readonly relayUrl: string;
  readonly key: StaticKey;
  readonly runtimeTokenHash: RelayTokenHash;
  readonly randomBytes: (size: number) => Uint8Array;
}): Effect.Effect<{
  readonly link: string;
  readonly responder: PairingResponder;
  readonly deviceTokenHash: RelayTokenHash;
}> =>
  Effect.gen(function* () {
    const deviceToken = createRelayToken();
    const pairingSecret = input.randomBytes(32);
    const link = pairingLink({
      relayUrl: input.relayUrl,
      deviceToken,
      runtimeTokenHash: input.runtimeTokenHash,
      responderKey: input.key.publicKey,
      pairingSecret,
    });
    const responder = createPairingResponder({ pairingSecret, staticKey: input.key });
    pairingSecret.fill(0);
    const deviceTokenHash = yield* defectOnRejection(() => hashRelayToken(deviceToken));
    return { link, responder, deviceTokenHash };
  });

export type PairedPhoneLinkPrograms = PairedPhonePrograms & PairedPhoneDecisionPrograms;

export interface RelayLinksDependencies {
  readonly programs: PairedPhoneLinkPrograms;
  readonly transport: RelayTransport;
  readonly loadStaticKey: () => Effect.Effect<CryptoKey, ResourceUnavailable>;
  readonly loadPushServerKey: () => Effect.Effect<Uint8Array<ArrayBuffer>, ResourceUnavailable>;
  readonly now: () => number;
  readonly monotonicNow: () => number;
  readonly logWarning: (message: string) => void;
  readonly sleep?: (milliseconds: number) => Effect.Effect<void>;
  readonly random?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
  readonly confirmHandshakeMilliseconds?: number;
}

export interface RelayLinks extends RelayOperationPrograms {
  readonly supervise: Effect.Effect<number, StorageTransactionError, Scope.Scope>;
}

type RunFork = (effect: Effect.Effect<void>) => Fiber.Fiber<void>;

type InboxEvent =
  | { readonly kind: 'open' }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'binary'; readonly bytes: Uint8Array }
  | { readonly kind: 'closed'; readonly code: number };

const makeInbox = (capacity: number) => {
  const items: Exclude<InboxEvent, { readonly kind: 'closed' }>[] = [];
  let closedWith: number | null = null;
  let wake: (() => void) | null = null;
  const notify = (): void => {
    const waiting = wake;
    wake = null;
    waiting?.();
  };
  return {
    push: (item: Exclude<InboxEvent, { readonly kind: 'closed' }>): boolean => {
      if (closedWith !== null) return true;
      if (items.length >= capacity) return false;
      items.push(item);
      notify();
      return true;
    },
    close: (code: number): void => {
      closedWith ??= code;
      notify();
    },
    take: Effect.callback<InboxEvent>((resume) => {
      const next = (): void => {
        const item = items.shift();
        if (item !== undefined) resume(Effect.succeed(item));
        else if (closedWith !== null) resume(Effect.succeed({ kind: 'closed', code: closedWith }));
        else wake = next;
      };
      next();
      return Effect.sync(() => {
        wake = null;
      });
    }),
  };
};

type LinkKind = 'phone' | 'pairing';

type LinkRegistration =
  | { readonly kind: 'register'; readonly registration: RelayRegistration }
  | { readonly kind: 'withheld' };

const withheld: LinkRegistration = { kind: 'withheld' };

interface LinkEvents {
  readonly registration: Effect.Effect<LinkRegistration>;
  readonly onFrame: (frame: Uint8Array) => Effect.Effect<void>;
  readonly onPeer: (online: boolean) => void;
  readonly onLost: () => void;
}

interface Link {
  readonly kind: LinkKind;
  readonly url: string;
  readonly reconnect: boolean;
  readonly events: LinkEvents;
  socket: RelaySocket | null;
  dropConnection: (reason: string) => void;
  registered: boolean;
  registeredAt: number | null;
  peerOnline: boolean;
  closed: boolean;
  attempt: number;
  fiber: Fiber.Fiber<void> | null;
}

type PhoneSessionState =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'handshaking';
      readonly readCompletion: (
        frame: Uint8Array,
      ) => Promise<ResponderEstablished | HandshakeFailed>;
    }
  | { readonly kind: 'established'; readonly session: Session };

interface PhoneLink {
  readonly phone: ActivePairedPhoneLink;
  readonly link: Link;
  readonly established: Deferred.Deferred<boolean>;
  mailboxId: MailboxId | null;
  session: PhoneSessionState;
  initiationTimes: number[];
  lastContactWriteAt: number | null;
  requestTimes: number[];
}

type PairingState =
  | { readonly kind: 'waiting'; readonly responder: PairingResponder }
  | {
      readonly kind: 'handshaking';
      readonly readCompletion: (frame: Uint8Array) => Promise<PairingCandidate | HandshakeFailed>;
    }
  | (CodeHolder & { readonly kind: 'awaiting_code' })
  | (CodeHolder & { readonly kind: 'answering_code'; readonly attemptsLeft: number })
  | (CodeHolder & {
      readonly kind: 'checking_code';
      readonly attemptsLeft: number;
      readonly check: CodeAnswer['check'];
    })
  | {
      readonly kind: 'confirming';
      readonly shown: ShownCode;
      readonly confirmation: Uint8Array<ArrayBuffer>;
    }
  | {
      readonly kind: 'assigned';
      readonly shown: ShownCode;
      readonly channelId: MessagingChannelId;
    }
  | { readonly kind: 'paired'; readonly channelId: MessagingChannelId }
  | { readonly kind: 'ended'; readonly reason: RelayPairingEndReason };

type ShownCode = Pick<
  Extract<RelayPairingView, { readonly kind: 'awaiting_code' }>,
  'code' | 'attemptsLeft'
>;

interface CodeHolder {
  readonly session: Session;
  readonly initiatorKey: PairingCandidate['initiatorKey'];
  readonly shown: ShownCode;
  readonly verifier: CodeVerifier;
}

type AwaitingCode = Extract<PairingState, { readonly kind: 'awaiting_code' }>;
type CheckingCode = Extract<PairingState, { readonly kind: 'checking_code' }>;
type Confirming = Extract<PairingState, { readonly kind: 'confirming' }>;

interface PairingStateCell {
  readonly current: () => PairingState;
  readonly advance: (from: PairingState, next: PairingState) => boolean;
}

const pairingStateCell = (initial: PairingState): PairingStateCell => {
  let state = initial;
  return {
    current: () => state,
    advance: (from, next) => {
      if (state !== from) return false;
      state = next;
      return true;
    },
  };
};

interface Pairing {
  readonly pairingId: RelayPairingId;
  readonly humanId: HumanId;
  readonly grant: OperationGrantEvidence;
  readonly name: PairedPhoneName;
  readonly expiresAt: number;
  readonly state: PairingStateCell;
  terminalReadAt: number;
  storing: boolean;
  link: Link | null;
  cancelExpiry: () => void;
}

type EnabledSettings = Extract<RelaySettings, { readonly state: 'enabled' }>;

const terminal = (state: PairingState): boolean =>
  state.kind === 'paired' || state.kind === 'ended';

const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const isoAt = (milliseconds: number): string => new Date(milliseconds).toISOString();

const TERMINAL_CODE_LIMIT = 1_000_000;

const newTerminalCode = (): TerminalCode =>
  TerminalCodeSchema.parse(
    String(randomInt(TERMINAL_CODE_LIMIT)).padStart(String(TERMINAL_CODE_LIMIT - 1).length, '0'),
  );

const refusalOfClose = (code: number): RelayRefusalCode | undefined =>
  RelayRefusalCodeSchema.options.find((refusal) => RELAY_REFUSAL_CLOSE_CODES[refusal] === code);

const stendarOperatedEndpoint = (): RelayEndpoint => ({
  kind: 'stendar-operated',
  url: RelayUrlSchema.parse(STENDAR_OPERATED_RELAY_URL),
});

const errorMessage = (requestId: string | null, code: PairedPhoneErrorCode): RuntimeMessage => ({
  version: PAIRED_PHONE_PROTOCOL_VERSION,
  type: 'error',
  requestId,
  code,
});

const refusalCode = (refusal: PhoneRefusal): PairedPhoneErrorCode => {
  switch (refusal) {
    case 'relay_disabled':
      return 'unavailable';
    case 'not_found':
      return 'not-found';
    case 'passkey_missing':
      return 'passkey-missing';
    case 'passkey_already_registered':
      return 'passkey-already-registered';
    case 'not_allowed':
      return 'not-allowed';
    case 'emergency_stop':
      return 'emergency-stop';
    case 'stale':
      return 'stale';
    case 'challenge_rejected':
      return 'challenge-rejected';
    case 'clock_uncertain':
      return 'clock-uncertain';
  }
};

const stopRefusalCode = (refusal: PhoneStopRefusal): PairedPhoneErrorCode => {
  switch (refusal) {
    case 'relay_disabled':
    case 'nothing_recorded':
      return 'nothing-recorded';
    case 'not_found':
    case 'stale':
      return refusalCode(refusal);
  }
};

export const makeRelayLinks = (dependencies: RelayLinksDependencies): RelayLinks => {
  const { programs, transport, now, monotonicNow, logWarning } = dependencies;
  const sleep = dependencies.sleep ?? ((milliseconds: number) => Effect.sleep(milliseconds));
  const random = dependencies.random ?? Math.random;
  const randomBytes = dependencies.randomBytes ?? nodeRandomBytes;
  const confirmHandshakeMilliseconds =
    dependencies.confirmHandshakeMilliseconds ?? RELAY_PAIRING_CONFIRM_HANDSHAKE_MILLISECONDS;
  const phoneLinks = new Map<MessagingChannelId, PhoneLink>();
  const pairings = new Map<RelayPairingId, Pairing>();
  const ready = Deferred.makeUnsafe<RunFork>();
  const lifecycle = Semaphore.makeUnsafe(1);
  const locked = lifecycle.withPermits(1);
  let staticKey: StaticKey | null = null;
  let stopped = false;
  let lastRefusal: RelayRefusal | null = null;
  let admissionState: RelayAdmissionState = 'none';

  const staticKeyOf: Effect.Effect<StaticKey, RelayStaticKeyUnavailable> = Effect.suspend(() =>
    staticKey === null
      ? dependencies.loadStaticKey().pipe(
          Effect.mapError((cause) => new RelayStaticKeyUnavailable({ cause })),
          Effect.flatMap((key) =>
            Effect.tryPromise({
              try: () => StaticKey.fromPrivateKey(key),
              catch: (cause) => new RelayStaticKeyUnavailable({ cause }),
            }),
          ),
          Effect.tap((key) =>
            Effect.sync(() => {
              staticKey = key;
            }),
          ),
        )
      : Effect.succeed(staticKey),
  );

  const recordRefusal = (link: Link, code: RelayRefusalCode): void => {
    lastRefusal = { code, at: isoAt(now()) };
    logWarning(`the relay refused a ${link.kind} link with ${code}`);
  };

  const send = (link: Link, frame: Uint8Array): boolean =>
    link.registered && link.socket !== null && link.socket.sendBinary(frame);

  const handleText = (link: Link, text: string): void => {
    const parsed = parseRelayNotice(text);
    if (parsed.kind !== 'notice') {
      logWarning(`the relay sent an unreadable notice on a ${link.kind} link`);
      return;
    }
    const { notice } = parsed;
    switch (notice.type) {
      case 'registered':
        link.registered = true;
        link.registeredAt = now();
        link.peerOnline = notice.peer === 'online';
        link.events.onPeer(link.peerOnline);
        return;
      case 'peer':
        link.peerOnline = notice.peer === 'online';
        link.events.onPeer(link.peerOnline);
        return;
      case 'error':
        if (notice.code === 'PEER_OFFLINE') {
          logWarning(`the relay could not deliver a frame on a ${link.kind} link (PEER_OFFLINE)`);
          link.peerOnline = false;
          link.events.onPeer(false);
          return;
        }
        recordRefusal(link, notice.code);
        return;
    }
  };

  const connectOnce = (link: Link, registration: RelayRegistration): Effect.Effect<void> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const inbox = makeInbox(RELAY_LINK_QUEUE_DEPTH);
        let socket: RelaySocket | null = null;
        const drop = (reason: string): void => {
          logWarning(`${reason}; the relay ${link.kind} connection closes`);
          socket?.close();
          inbox.close(localCloseCode);
        };
        const accept = (event: Exclude<InboxEvent, { readonly kind: 'closed' }>): void => {
          if (!inbox.push(event)) drop('the relay sent more messages than a link queues');
        };
        socket = transport.connect(relayConnectionUrl(link.url, registration), {
          onOpen: () => {
            accept({ kind: 'open' });
          },
          onText: (text) => {
            if (text.length > RELAY_TEXT_MAXIMUM_LENGTH) drop('the relay sent an oversized notice');
            else accept({ kind: 'text', text });
          },
          onBinary: (bytes) => {
            if (bytes.length > MAX_FRAME_BYTES) drop('the relay sent an oversized frame');
            else accept({ kind: 'binary', bytes });
          },
          onClose: (code) => {
            inbox.close(code);
          },
        });
        link.socket = socket;
        link.dropConnection = drop;
        return { socket, inbox };
      }),
      ({ socket, inbox }) =>
        Effect.gen(function* () {
          let open = true;
          while (open && !link.closed) {
            const event = yield* inbox.take;
            switch (event.kind) {
              case 'closed': {
                const refusal = refusalOfClose(event.code);
                if (refusal !== undefined) recordRefusal(link, refusal);
                open = false;
                break;
              }
              case 'open': {
                if (!socket.sendText(JSON.stringify(registration))) {
                  link.dropConnection('the relay registration was not sent');
                }
                break;
              }
              case 'text':
                handleText(link, event.text);
                break;
              case 'binary':
                if (link.registered) yield* link.events.onFrame(event.bytes);
                break;
            }
          }
        }),
      ({ socket }) =>
        Effect.sync(() => {
          socket.close();
          if (link.socket === socket) link.socket = null;
          link.registered = false;
          link.peerOnline = false;
          link.events.onLost();
        }),
    );

  const runLink = (link: Link): Effect.Effect<void> =>
    Effect.gen(function* () {
      while (!link.closed) {
        link.registeredAt = null;
        yield* link.events.registration.pipe(
          Effect.flatMap((prepared) =>
            prepared.kind === 'withheld' ? Effect.void : connectOnce(link, prepared.registration),
          ),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.sync(() => {
                  logWarning(`a relay ${link.kind} connection failed: ${Cause.pretty(cause)}`);
                }),
          ),
        );
        if (link.closed || !link.reconnect) return;
        if (
          link.registeredAt !== null &&
          now() - link.registeredAt >= RELAY_STABLE_LINK_MILLISECONDS
        ) {
          link.attempt = 0;
        }
        const delay = relayReconnectDelay(link.attempt, random);
        link.attempt += 1;
        yield* sleep(delay);
      }
    });

  const makeLink = (kind: LinkKind, url: string, reconnect: boolean, events: LinkEvents): Link => ({
    kind,
    url,
    reconnect,
    events,
    socket: null,
    dropConnection: () => {},
    registered: false,
    registeredAt: null,
    peerOnline: false,
    closed: false,
    attempt: 0,
    fiber: null,
  });

  const closeLink = (link: Link | null): void => {
    if (link === null || link.closed) return;
    link.closed = true;
    const { socket, fiber } = link;
    link.socket = null;
    link.registered = false;
    link.peerOnline = false;
    socket?.close();
    fiber?.interruptUnsafe();
  };

  const startLink = (link: Link): Effect.Effect<void> =>
    Effect.map(Deferred.await(ready), (runFork) => {
      if (stopped) {
        closeLink(link);
        return;
      }
      link.fiber = runFork(runLink(link));
    });

  const forkTimer = (milliseconds: number, task: () => void): Effect.Effect<() => void> =>
    Effect.map(Deferred.await(ready), (runFork) => {
      const fiber = runFork(sleep(milliseconds).pipe(Effect.andThen(Effect.sync(task))));
      return () => {
        fiber.interruptUnsafe();
      };
    });

  const runtimeRegistration = (input: {
    readonly settings: EnabledSettings;
    readonly token: RelayToken;
    readonly peerTokenHash: RelayTokenHash;
  }): Effect.Effect<LinkRegistration> =>
    Effect.gen(function* () {
      const admission = yield* programs.readRelayAdmission(input.settings);
      admissionState = admission.kind;
      if (admission.kind === 'missing') {
        logWarning('the relay admission secret is missing from custody; run stendar relay enable');
        return withheld;
      }
      if (
        admission.kind === 'held' &&
        !RelayAdmissionValueSchema.safeParse(admission.value).success
      ) {
        logWarning(
          'the relay admission secret in custody is not a valid admission; run stendar relay enable',
        );
        return withheld;
      }
      const registration = yield* defectOnRejection(() =>
        createRelayRegistration({
          role: 'runtime',
          token: input.token,
          peerTokenHash: input.peerTokenHash,
          ...(admission.kind === 'held' ? { admission: admission.value } : {}),
        }),
      );
      return { kind: 'register' as const, registration };
    }).pipe(
      Effect.catchTag('ResourceUnavailable', (error) =>
        Effect.sync(() => {
          logWarning(`the relay admission secret could not be read (${error._tag})`);
          return withheld;
        }),
      ),
    );

  const answerRead = <A>(
    requestId: string,
    read: Effect.Effect<PhoneRead<A>, StorageTransactionError>,
    answer: (value: A) => RuntimeMessage,
  ): Effect.Effect<RuntimeMessage> =>
    answerReadWith(requestId, read, (value) => Effect.succeed(answer(value)));

  const answerReadWith = <A>(
    requestId: string,
    read: Effect.Effect<PhoneRead<A>, StorageTransactionError>,
    answer: (value: A) => Effect.Effect<RuntimeMessage>,
  ): Effect.Effect<RuntimeMessage> =>
    read.pipe(
      Effect.flatMap((result) => {
        switch (result.kind) {
          case 'read':
            return answer(result.value);
          case 'not-found':
          case 'emergency-stop':
            return Effect.succeed(errorMessage(requestId, result.kind));
          case 'relay-disabled':
          case 'unavailable':
            return Effect.succeed(errorMessage(requestId, 'unavailable'));
        }
      }),
      Effect.catchTag('StorageTransactionError', (error) =>
        Effect.sync(() => {
          logWarning(`a paired phone read failed (${error._tag} ${error.kind})`);
          return errorMessage(requestId, 'unavailable');
        }),
      ),
    );

  const answerDecision = <A>(
    requestId: string,
    program: Effect.Effect<A, StorageTransactionError>,
    answer: (value: A) => RuntimeMessage,
  ): Effect.Effect<RuntimeMessage> =>
    program.pipe(
      Effect.map(answer),
      Effect.catchTag('StorageTransactionError', (error) =>
        Effect.sync(() => {
          logWarning(`a paired phone request failed (${error._tag} ${error.kind})`);
          return errorMessage(requestId, 'unavailable');
        }),
      ),
    );

  const answerNotifications = (
    requestId: string,
    read: Effect.Effect<PhoneRead<PhoneNotifications>, StorageTransactionError>,
  ): Effect.Effect<RuntimeMessage> =>
    answerReadWith(requestId, read, ({ enabled }) =>
      dependencies.loadPushServerKey().pipe(
        Effect.map(
          (applicationServerKey): RuntimeMessage => ({
            version: PAIRED_PHONE_PROTOCOL_VERSION,
            type: 'notifications',
            requestId,
            enabled,
            applicationServerKey,
          }),
        ),
        Effect.catchTag('ResourceUnavailable', pushKeyUnavailable(requestId)),
      ),
    );

  const pushKeyUnavailable =
    (requestId: string) =>
    (error: ResourceUnavailable): Effect.Effect<RuntimeMessage> =>
      Effect.sync(() => {
        logWarning(`the web push key could not be read (${error._tag})`);
        return errorMessage(requestId, 'unavailable');
      });

  const answerRequest = (phone: PhoneLink, text: string): Effect.Effect<RuntimeMessage> => {
    const parsed = parsePhoneRequest(text);
    if (parsed.kind === 'refusal') {
      return Effect.succeed(errorMessage(parsed.requestId, parsed.code));
    }
    const { request } = parsed;
    const { channelId } = phone.phone;
    const { requestId } = request;
    switch (request.type) {
      case 'list-waiting-proposals':
        return answerRead(requestId, programs.listWaitingProposals({ channelId }), (proposals) => ({
          version: PAIRED_PHONE_PROTOCOL_VERSION,
          type: 'waiting-proposals',
          requestId,
          proposals: [...proposals],
        }));
      case 'read-decision-material':
        return answerRead(
          requestId,
          programs.readDecisionMaterial({ channelId, actionId: request.actionId }),
          (opened) => ({
            version: PAIRED_PHONE_PROTOCOL_VERSION,
            type: 'decision-material',
            requestId,
            actionId: request.actionId,
            material: opened.material,
            outcomes: [...opened.outcomes],
          }),
        );
      case 'list-recent-decisions':
        return answerRead(requestId, programs.listRecentDecisions({ channelId }), (decisions) => ({
          version: PAIRED_PHONE_PROTOCOL_VERSION,
          type: 'recent-decisions',
          requestId,
          decisions: [...decisions],
        }));
      case 'begin-passkey-registration':
        return answerDecision(
          requestId,
          programs.beginPasskeyRegistration({ channelId }),
          (begun) =>
            begun.kind === 'begun'
              ? {
                  version: PAIRED_PHONE_PROTOCOL_VERSION,
                  type: 'passkey-registration-challenge',
                  requestId,
                  ...begun.challenge,
                }
              : errorMessage(requestId, refusalCode(begun.kind)),
        );
      case 'register-passkey': {
        const { credentialId, clientDataJSON, attestationObject, challengeId } = request;
        return answerDecision(
          requestId,
          programs.registerPasskey({
            channelId,
            challengeId,
            registration: { credentialId, clientDataJSON, attestationObject },
          }),
          (registered) =>
            registered.kind === 'registered'
              ? {
                  version: PAIRED_PHONE_PROTOCOL_VERSION,
                  type: 'passkey-registered',
                  requestId,
                }
              : registered.kind === 'assertion_rejected'
                ? errorMessage(requestId, 'assertion-rejected')
                : errorMessage(requestId, refusalCode(registered.kind)),
        );
      }
      case 'begin-decision':
        return answerDecision(
          requestId,
          programs.beginDecision({
            channelId,
            actionId: request.actionId,
            outcome: request.outcome,
          }),
          (begun) =>
            begun.kind === 'begun'
              ? {
                  version: PAIRED_PHONE_PROTOCOL_VERSION,
                  type: 'decision-challenge',
                  requestId,
                  ...begun.challenge,
                }
              : errorMessage(requestId, refusalCode(begun.kind)),
        );
      case 'decide': {
        const { assertion, challengeId } = request;
        return answerDecision(
          requestId,
          programs.decide({
            channelId,
            challengeId,
            ...(assertion === undefined ? {} : { assertion }),
          }),
          (decided) =>
            decided.kind === 'decided'
              ? {
                  version: PAIRED_PHONE_PROTOCOL_VERSION,
                  type: 'decided',
                  requestId,
                  actionId: decided.actionId,
                  outcome: decided.outcome,
                  title: decided.title,
                }
              : decided.kind === 'assertion_rejected'
                ? errorMessage(requestId, 'assertion-rejected')
                : errorMessage(requestId, refusalCode(decided.kind)),
        );
      }
      case 'read-notifications':
        return answerNotifications(requestId, programs.readNotifications({ channelId }));
      case 'turn-on-notifications':
        return dependencies.loadPushServerKey().pipe(
          Effect.flatMap(() =>
            answerNotifications(
              requestId,
              programs.setNotifications({ channelId, push: request.subscription }),
            ),
          ),
          Effect.catchTag('ResourceUnavailable', pushKeyUnavailable(requestId)),
        );
      case 'turn-off-notifications':
        return answerNotifications(requestId, programs.setNotifications({ channelId, push: null }));
      case 'emergency-stop':
        return answerDecision(
          requestId,
          programs.stopFromPhone({ channelId, stopId: request.stopId }),
          (stopped) =>
            stopped.kind === 'stopped'
              ? {
                  version: PAIRED_PHONE_PROTOCOL_VERSION,
                  type: 'stopped',
                  requestId,
                  cancelled: stopped.coversUnlistedActions
                    ? null
                    : stopped.cancelledActionIds.length,
                }
              : stopped.kind === 'already_stopped'
                ? { version: PAIRED_PHONE_PROTOCOL_VERSION, type: 'already-stopped', requestId }
                : errorMessage(requestId, stopRefusalCode(stopped.kind)),
        );
    }
  };

  const encodeAnswer = (answer: RuntimeMessage): Effect.Effect<string> =>
    Effect.try({
      try: () => encodeRuntimeMessage(answer),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch(() =>
        Effect.sync(() => {
          logWarning(`a paired phone answer did not fit the protocol (${answer.type})`);
          return encodeRuntimeMessage(
            errorMessage('requestId' in answer ? answer.requestId : null, 'unavailable'),
          );
        }),
      ),
    );

  const recordContact = (phone: PhoneLink): Effect.Effect<void> => {
    const at = now();
    if (
      phone.lastContactWriteAt !== null &&
      at - phone.lastContactWriteAt < PHONE_CONTACT_WRITE_INTERVAL_MILLISECONDS
    ) {
      return Effect.void;
    }
    phone.lastContactWriteAt = at;
    return programs
      .recordContact({ channelId: phone.phone.channelId, contactedAt: isoAt(at) })
      .pipe(
        Effect.catchTag('StorageTransactionError', (error) =>
          Effect.sync(() => {
            logWarning(`a paired phone contact was not recorded (${error._tag} ${error.kind})`);
          }),
        ),
      );
  };

  const withinMinuteCap = (times: number[], cap: number): number[] | null => {
    const at = now();
    const recent = times.filter((time) => at - time < minuteMilliseconds);
    return recent.length >= cap ? null : [...recent, at];
  };

  const withinRequestCap = (phone: PhoneLink): boolean => {
    const times = withinMinuteCap(phone.requestTimes, PHONE_REQUESTS_PER_MINUTE);
    if (times === null) return false;
    phone.requestTimes = times;
    return true;
  };

  const phoneInitiation = (phone: PhoneLink, frame: Uint8Array): Effect.Effect<void> =>
    Effect.gen(function* () {
      const times = withinMinuteCap(phone.initiationTimes, PHONE_INITIATIONS_PER_MINUTE);
      if (times === null) return;
      phone.initiationTimes = times;
      phone.session = { kind: 'none' };
      const { mailboxId } = phone;
      if (mailboxId === null) return;
      const key = yield* staticKeyOf;
      const answered = yield* defectOnRejection(() =>
        respondToHandshake({
          frame,
          prologue: pairedPhonePrologue(mailboxId),
          staticKey: key,
          initiatorKey: x25519PublicKey(Buffer.from(phone.phone.phoneKey, 'base64url')),
        }),
      );
      if (answered.kind === 'failed') return;
      phone.session = { kind: 'handshaking', readCompletion: answered.readCompletion };
      send(phone.link, answered.frame);
    }).pipe(
      Effect.catchTag('RelayStaticKeyUnavailable', (error) =>
        Effect.sync(() => {
          logWarning(`the relay static key is unavailable (${error._tag})`);
        }),
      ),
    );

  const phoneFrame = (phone: PhoneLink, frame: Uint8Array): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (frameKind(frame) === 'initiation') {
        yield* phoneInitiation(phone, frame);
        return;
      }
      const state = phone.session;
      switch (state.kind) {
        case 'none':
          return;
        case 'handshaking': {
          const established = yield* defectOnRejection(() => state.readCompletion(frame));
          if (established.kind === 'failed') {
            phone.session = { kind: 'none' };
            return;
          }
          phone.session = { kind: 'established', session: established.session };
          phone.requestTimes = [];
          yield* Deferred.succeed(phone.established, true);
          yield* recordContact(phone);
          return;
        }
        case 'established': {
          const opened = yield* defectOnRejection(() => state.session.open(frame));
          if (opened.kind !== 'opened') {
            phone.session = { kind: 'none' };
            return;
          }
          if (!withinRequestCap(phone)) {
            phone.session = { kind: 'none' };
            phone.link.dropConnection('a paired phone sent more requests than a session allows');
            return;
          }
          yield* recordContact(phone);
          const answer = yield* answerRequest(phone, textOf(opened.plaintext));
          const encoded = yield* encodeAnswer(answer);
          const sealed = yield* defectOnRejection(() => state.session.seal(bytesOf(encoded)));
          if (sealed.kind !== 'sealed' || !send(phone.link, sealed.frame)) {
            phone.session = { kind: 'none' };
          }
          return;
        }
      }
    });

  const closePhoneLink = (channelId: MessagingChannelId): void => {
    const phone = phoneLinks.get(channelId);
    phoneLinks.delete(channelId);
    if (phone === undefined) return;
    phone.session = { kind: 'none' };
    Deferred.doneUnsafe(phone.established, Effect.succeed(false));
    closeLink(phone.link);
  };

  const phoneRegistration = (
    phone: PhoneLink,
    settings: EnabledSettings,
  ): Effect.Effect<LinkRegistration> =>
    Effect.gen(function* () {
      const token = yield* programs.readRuntimeToken({
        handle: phone.phone.relayCredentialHandle,
      });
      const runtimeToken = RelayTokenSchema.parse(token);
      const runtimeTokenHash = yield* defectOnRejection(() => hashRelayToken(runtimeToken));
      phone.mailboxId = yield* defectOnRejection(() =>
        deriveMailboxId({ runtimeTokenHash, deviceTokenHash: phone.phone.deviceTokenHash }),
      );
      return yield* runtimeRegistration({
        settings,
        token: runtimeToken,
        peerTokenHash: phone.phone.deviceTokenHash,
      });
    }).pipe(
      Effect.catchTags({
        ResourceUnavailable: (error) =>
          Effect.sync(() => {
            logWarning(`a paired phone relay token could not be read (${error._tag})`);
            return withheld;
          }),
        StorageTransactionError: (error) =>
          Effect.sync(() => {
            logWarning(
              `a paired phone relay token could not be read (${error._tag} ${error.kind})`,
            );
            return withheld;
          }),
      }),
    );

  const openPhoneLink = (
    active: ActivePairedPhoneLink,
    settings: EnabledSettings,
  ): Effect.Effect<PhoneLink> => {
    closePhoneLink(active.channelId);
    const phone: PhoneLink = {
      phone: active,
      established: Deferred.makeUnsafe<boolean>(),
      mailboxId: null,
      session: { kind: 'none' },
      initiationTimes: [],
      lastContactWriteAt: null,
      requestTimes: [],
      link: makeLink('phone', settings.endpoint.url, true, {
        registration: Effect.suspend(() => phoneRegistration(phone, settings)),
        onFrame: (frame) => phoneFrame(phone, frame),
        onPeer: (online) => {
          if (!online) phone.session = { kind: 'none' };
        },
        onLost: () => {
          phone.session = { kind: 'none' };
        },
      }),
    };
    phoneLinks.set(active.channelId, phone);
    return Effect.as(startLink(phone.link), phone);
  };

  const endPairing = (pairing: Pairing, reason: RelayPairingEndReason): boolean => {
    const current = pairing.state.current();
    if (terminal(current) || !pairing.state.advance(current, { kind: 'ended', reason })) {
      return false;
    }
    pairing.cancelExpiry();
    closeLink(pairing.link);
    pairing.link = null;
    return true;
  };

  const expireIfDue = (pairing: Pairing): void => {
    if (!terminal(pairing.state.current()) && now() >= pairing.expiresAt) {
      endPairing(pairing, 'expired');
    }
  };

  const endAudited = (
    pairing: Pairing,
    reason: Extract<RelayPairingEndReason, 'wrong_code' | 'cancelled'>,
  ): Effect.Effect<void> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (!endPairing(pairing, reason)) return;
        yield* programs
          .recordPairingAudit({
            humanId: pairing.humanId,
            event: reason,
            pairingId: pairing.pairingId,
            expiresAt: isoAt(pairing.expiresAt),
          })
          .pipe(
            Effect.catchTag('StorageTransactionError', (error) =>
              Effect.sync(() => {
                logWarning(`a pairing that ended (${reason}) was not audited (${error.kind})`);
              }),
            ),
          );
      }),
    );

  const rememberPairing = (pairing: Pairing): void => {
    pairings.set(pairing.pairingId, pairing);
    const ended = [...pairings.values()].filter(
      (entry) => terminal(entry.state.current()) && !entry.storing,
    );
    for (const old of ended.slice(0, Math.max(0, pairings.size - maximumRememberedPairings))) {
      pairings.delete(old.pairingId);
    }
  };

  const forkTask = (task: Effect.Effect<void>): Effect.Effect<void> =>
    Effect.map(Deferred.await(ready), (runFork) => {
      runFork(task);
    });

  const abandonPhone = (pairing: Pairing, channelId: MessagingChannelId): Effect.Effect<void> =>
    locked(
      Effect.gen(function* () {
        endPairing(pairing, 'failed');
        yield* programs.revokePhone({ humanId: pairing.humanId, channelId }).pipe(
          Effect.asVoid,
          Effect.catchTag('StorageTransactionError', (error) =>
            Effect.sync(() => {
              const current = pairing.state.current();
              pairing.state.advance(current, { kind: 'ended', reason: 'phone_kept' });
              logWarning(`a paired phone stayed stored after its pairing failed (${error.kind})`);
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              closePhoneLink(channelId);
            }),
          ),
        );
      }),
    );

  const abandonUnlessPaired = (
    pairing: Pairing,
    channelId: MessagingChannelId,
    finish: Effect.Effect<void, StorageTransactionError>,
  ): Effect.Effect<void, StorageTransactionError> =>
    finish.pipe(
      Effect.catchTag('StorageTransactionError', () => abandonPhone(pairing, channelId)),
      Effect.onError((cause) =>
        Cause.hasFails(cause) ? Effect.void : abandonPhone(pairing, channelId),
      ),
    );

  const completeConfirmation = (
    pairing: Pairing,
    entered: CheckingCode,
    confirming: Confirming,
  ): Effect.Effect<void, StorageTransactionError> =>
    Effect.gen(function* () {
      const { humanId, name } = pairing;
      const { session, shown } = entered;
      const runtimeToken = createRelayToken();
      const deviceToken = createRelayToken();
      const runtimeTokenHash = yield* defectOnRejection(() => hashRelayToken(runtimeToken));
      const deviceTokenHash = yield* defectOnRejection(() => hashRelayToken(deviceToken));
      if (pairing.state.current() !== confirming) return;
      pairing.storing = true;
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const stored = yield* programs.storePairedPhone({
            humanId,
            grant: pairing.grant,
            name,
            phoneKey: PairedPhoneKeySchema.parse(
              Buffer.from(entered.initiatorKey).toString('base64url'),
            ),
            deviceTokenHash,
            runtimeToken,
          });
          if (stored.kind !== 'paired') {
            endPairing(pairing, stored.kind);
            return;
          }
          const { channelId } = stored.channel;
          yield* abandonUnlessPaired(
            pairing,
            channelId,
            restore(
              confirmStored(pairing, {
                session,
                shown,
                confirming,
                channelId,
                deviceToken,
                runtimeTokenHash,
              }),
            ),
          );
        }),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          const { kind } = pairing.state.current();
          if (kind === 'confirming' || kind === 'assigned') endPairing(pairing, 'failed');
          pairing.storing = false;
        }),
      ),
    );

  const confirmStored = (
    pairing: Pairing,
    input: {
      readonly session: Session;
      readonly shown: ShownCode;
      readonly confirming: Confirming;
      readonly channelId: MessagingChannelId;
      readonly deviceToken: ReturnType<typeof createRelayToken>;
      readonly runtimeTokenHash: Awaited<ReturnType<typeof hashRelayToken>>;
    },
  ): Effect.Effect<void, StorageTransactionError> => {
    const { session, shown, confirming, channelId, deviceToken, runtimeTokenHash } = input;
    return Effect.gen(function* () {
      const sealed = yield* defectOnRejection(() =>
        session.seal(
          bytesOf(
            encodeRuntimeMessage({
              version: PAIRED_PHONE_PROTOCOL_VERSION,
              type: 'mailbox-assignment',
              deviceToken,
              runtimeTokenHash,
              confirmation: confirming.confirmation,
            }),
          ),
        ),
      );
      const assigned: PairingState = { kind: 'assigned', shown, channelId };
      const link = pairing.link;
      const sent =
        sealed.kind === 'sealed' &&
        pairing.state.current() === confirming &&
        link !== null &&
        send(link, sealed.frame) &&
        pairing.state.advance(confirming, assigned);
      if (!sent) return yield* abandonPhone(pairing, channelId);
      closeLink(pairing.link);
      pairing.link = null;
      const phone = yield* locked(
        Effect.gen(function* () {
          const settings = yield* programs.readRelaySettings();
          const active = yield* programs.readActiveLink({ channelId });
          return settings.state === 'enabled' && active !== null
            ? yield* openPhoneLink(active, settings)
            : null;
        }),
      );
      if (phone === null) return yield* abandonPhone(pairing, channelId);
      const established = yield* Deferred.await(phone.established).pipe(
        Effect.timeoutOption(confirmHandshakeMilliseconds),
      );
      if (
        !Option.getOrElse(established, () => false) ||
        !pairing.state.advance(assigned, { kind: 'paired', channelId })
      ) {
        return yield* abandonPhone(pairing, channelId);
      }
      pairing.cancelExpiry();
    });
  };

  const sealAndSend = (
    pairing: Pairing,
    holder: CodeHolder,
    message: RuntimeMessage,
  ): Effect.Effect<'sent' | 'moved' | 'unsent'> =>
    Effect.gen(function* () {
      const current = pairing.state.current();
      const sealed = yield* defectOnRejection(() =>
        holder.session.seal(bytesOf(encodeRuntimeMessage(message))),
      );
      if (pairing.state.current() !== current) return 'moved';
      return sealed.kind === 'sealed' && pairing.link !== null && send(pairing.link, sealed.frame)
        ? 'sent'
        : 'unsent';
    });

  const answerShare = (
    pairing: Pairing,
    entered: AwaitingCode,
    share: Uint8Array,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const answering: PairingState = {
        ...entered,
        kind: 'answering_code',
        attemptsLeft: entered.shown.attemptsLeft - 1,
      };
      if (!pairing.state.advance(entered, answering)) return;
      const answer = yield* defectOnRejection(() => entered.verifier.answer(share));
      if (pairing.state.current() !== answering) return;
      if (answer.kind === 'invalid-share') {
        endPairing(pairing, 'failed');
        return;
      }
      const checking: PairingState = { ...answering, kind: 'checking_code', check: answer.check };
      if (!pairing.state.advance(answering, checking)) return;
      const sent = yield* sealAndSend(pairing, checking, {
        version: PAIRED_PHONE_PROTOCOL_VERSION,
        type: 'code-answer',
        share: answer.share,
      });
      if (sent === 'unsent') endPairing(pairing, 'failed');
    });

  const checkConfirmation = (
    pairing: Pairing,
    entered: CheckingCode,
    tag: Uint8Array,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const checked = yield* defectOnRejection(() => entered.check(tag));
      if (pairing.state.current() !== entered) return;
      if (checked.kind === 'matched') {
        const confirming: Confirming = {
          kind: 'confirming',
          shown: entered.shown,
          confirmation: checked.tag,
        };
        if (!pairing.state.advance(entered, confirming)) return;
        yield* forkTask(
          completeConfirmation(pairing, entered, confirming).pipe(
            Effect.catchTag('StorageTransactionError', (error) =>
              Effect.sync(() => {
                logWarning(`a pairing failed while Stendar stored the phone (${error.kind})`);
              }),
            ),
          ),
        );
        return;
      }
      const { attemptsLeft } = entered;
      const sent = yield* sealAndSend(pairing, entered, {
        version: PAIRED_PHONE_PROTOCOL_VERSION,
        type: 'terminal-code-refused',
        attemptsLeft,
      });
      if (sent === 'moved') return;
      if (attemptsLeft === 0) {
        yield* endAudited(pairing, 'wrong_code');
        return;
      }
      const retry: PairingState = {
        kind: 'awaiting_code',
        session: entered.session,
        initiatorKey: entered.initiatorKey,
        shown: { ...entered.shown, attemptsLeft },
        verifier: entered.verifier,
      };
      if (sent !== 'sent' || !pairing.state.advance(entered, retry)) endPairing(pairing, 'failed');
    });

  const proofReceived = (
    pairing: Pairing,
    entered: AwaitingCode | CheckingCode,
    frame: Uint8Array,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (monotonicNow() - pairing.terminalReadAt > RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS) {
        yield* endAudited(pairing, 'cancelled');
        return;
      }
      const opened = yield* defectOnRejection(() => entered.session.open(frame));
      if (pairing.state.current() !== entered) return;
      const parsed =
        opened.kind === 'opened'
          ? parsePairingProof(textOf(opened.plaintext))
          : { kind: 'invalid' as const };
      if (parsed.kind === 'proof') {
        const { proof } = parsed;
        if (entered.kind === 'awaiting_code' && proof.type === 'code-share') {
          yield* answerShare(pairing, entered, proof.share);
          return;
        }
        if (entered.kind === 'checking_code' && proof.type === 'code-confirmation') {
          yield* checkConfirmation(pairing, entered, proof.tag);
          return;
        }
      }
      endPairing(pairing, 'failed');
    });

  const pairingFrame = (pairing: Pairing, frame: Uint8Array): Effect.Effect<void> =>
    Effect.gen(function* () {
      expireIfDue(pairing);
      const state = pairing.state.current();
      switch (state.kind) {
        case 'waiting': {
          const answered = yield* defectOnRejection(() => state.responder.readInitiation(frame));
          if (answered.kind === 'failed') {
            endPairing(pairing, 'failed');
            return;
          }
          const handshaking: PairingState = {
            kind: 'handshaking',
            readCompletion: answered.readCompletion,
          };
          if (
            !pairing.state.advance(state, handshaking) ||
            pairing.link === null ||
            !send(pairing.link, answered.frame)
          ) {
            endPairing(pairing, 'failed');
          }
          return;
        }
        case 'handshaking': {
          const candidate = yield* defectOnRejection(() => state.readCompletion(frame));
          if (candidate.kind === 'failed') {
            endPairing(pairing, 'failed');
            return;
          }
          const session = candidate.session();
          const code = newTerminalCode();
          const verifier = yield* defectOnRejection(() =>
            createCodeVerifier({ code, binding: session.binding }),
          );
          const awaiting: PairingState = {
            kind: 'awaiting_code',
            session,
            initiatorKey: candidate.initiatorKey,
            shown: { code, attemptsLeft: TERMINAL_CODE_ATTEMPTS },
            verifier,
          };
          if (!pairing.state.advance(state, awaiting)) endPairing(pairing, 'failed');
          return;
        }
        case 'awaiting_code':
        case 'checking_code':
          yield* proofReceived(pairing, state, frame);
          return;
        case 'answering_code':
          endPairing(pairing, 'failed');
          return;
        case 'confirming':
        case 'assigned':
        case 'paired':
        case 'ended':
          return;
      }
    });

  const pairingLost = (pairing: Pairing): void => {
    const { kind } = pairing.state.current();
    if (
      kind === 'handshaking' ||
      kind === 'awaiting_code' ||
      kind === 'answering_code' ||
      kind === 'checking_code' ||
      kind === 'confirming'
    ) {
      endPairing(pairing, 'failed');
    }
  };

  const closeEverything = (reason: RelayPairingEndReason): void => {
    for (const channelId of [...phoneLinks.keys()]) closePhoneLink(channelId);
    for (const pairing of pairings.values()) endPairing(pairing, reason);
  };

  const startLinks: Effect.Effect<number, StorageTransactionError> = Effect.gen(function* () {
    const settings = yield* programs.readRelaySettings();
    if (settings.state !== 'enabled') return 0;
    admissionState = settings.admissionHandle === null ? 'none' : 'held';
    const active = yield* programs.listActiveLinks();
    for (const phone of active) yield* openPhoneLink(phone, settings);
    return active.length;
  });

  const ownPairing = (humanId: HumanId, pairingId: RelayPairingId): Pairing | null => {
    const pairing = pairings.get(pairingId);
    return pairing === undefined || pairing.humanId !== humanId ? null : pairing;
  };

  const startPairing: RelayOperationPrograms['startPairing'] = ({ humanId, name, grant }) =>
    locked(
      Effect.gen(function* () {
        const settings = yield* programs.readRelaySettings();
        if (settings.state !== 'enabled') return { kind: 'relay_disabled' as const };
        if ((yield* programs.countOpenPhones({ humanId })) >= MAXIMUM_OPEN_PAIRED_PHONES) {
          return { kind: 'too_many_phones' as const };
        }
        const key = yield* staticKeyOf.pipe(
          Effect.catchTag('RelayStaticKeyUnavailable', () => Effect.succeed(null)),
        );
        if (key === null) return { kind: 'custody_unavailable' as const };
        const runtimeToken = createRelayToken();
        const runtimeTokenHash = yield* defectOnRejection(() => hashRelayToken(runtimeToken));
        const minted = yield* mintPairingLink({
          relayUrl: settings.endpoint.url,
          key,
          runtimeTokenHash,
          randomBytes,
        });
        for (const previous of pairings.values()) {
          if (previous.humanId === humanId) endPairing(previous, 'replaced');
        }
        const pairingId = RelayPairingIdSchema.parse(
          `rpr_${Buffer.from(randomBytes(16)).toString('hex')}`,
        );
        const expiresAt = now() + PAIRED_PHONE_PAIRING_LIFETIME_MILLISECONDS;
        yield* programs.recordPairingAudit({
          grant,
          humanId,
          event: 'started',
          pairingId,
          expiresAt: isoAt(expiresAt),
        });
        const pairing: Pairing = {
          pairingId,
          humanId,
          grant,
          name,
          expiresAt,
          state: pairingStateCell({ kind: 'waiting', responder: minted.responder }),
          terminalReadAt: monotonicNow(),
          storing: false,
          link: null,
          cancelExpiry: () => {},
        };
        rememberPairing(pairing);
        pairing.cancelExpiry = yield* forkTimer(Math.max(0, expiresAt - now()), () => {
          expireIfDue(pairing);
        });
        const link = makeLink('pairing', settings.endpoint.url, true, {
          registration: runtimeRegistration({
            settings,
            token: runtimeToken,
            peerTokenHash: minted.deviceTokenHash,
          }),
          onFrame: (frame) => pairingFrame(pairing, frame),
          onPeer: (online) => {
            if (!online) pairingLost(pairing);
          },
          onLost: () => {
            pairingLost(pairing);
          },
        });
        pairing.link = link;
        yield* startLink(link);
        return {
          kind: 'started' as const,
          pairingId,
          link: minted.link,
          expiresAt: isoAt(expiresAt),
        };
      }),
    );

  const pairingView = (pairing: Pairing): RelayPairingView => {
    const { pairingId } = pairing;
    const expiresAt = isoAt(pairing.expiresAt);
    const state = pairing.state.current();
    if (pairing.storing && state.kind === 'ended')
      return { kind: 'finishing', pairingId, expiresAt };
    switch (state.kind) {
      case 'waiting':
      case 'handshaking':
        return { kind: 'waiting', pairingId, expiresAt };
      case 'awaiting_code':
      case 'answering_code':
      case 'checking_code':
      case 'confirming':
      case 'assigned':
        return { kind: 'awaiting_code', pairingId, expiresAt, ...state.shown };
      case 'paired':
        return { kind: 'paired', pairingId, channelId: state.channelId };
      case 'ended':
        return { kind: 'ended', pairingId, reason: state.reason };
    }
  };

  const connectionState = (): RelayConnectionState => {
    const links = [
      ...[...phoneLinks.values()].map((phone) => phone.link),
      ...[...pairings.values()].flatMap((pairing) => (pairing.link === null ? [] : [pairing.link])),
    ];
    if (links.length === 0) return 'idle';
    return links.every((link) => link.registered) ? 'connected' : 'connecting';
  };

  return {
    supervise: Effect.gen(function* () {
      const runFork = yield* FiberSet.makeRuntime<never, void, never>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          stopped = true;
          closeEverything('cancelled');
        }),
      );
      yield* Deferred.succeed(ready, runFork);
      return yield* locked(startLinks);
    }),
    enable: ({ humanId, relay, admission, grant }) =>
      locked(
        Effect.gen(function* () {
          const endpoint = relay.kind === 'stendar-operated' ? stendarOperatedEndpoint() : relay;
          const key = yield* staticKeyOf.pipe(
            Effect.catchTag('RelayStaticKeyUnavailable', () => Effect.succeed(null)),
          );
          if (key === null) return { kind: 'custody_unavailable' as const };
          const enabled = yield* programs.enableRelay({
            humanId,
            endpoint,
            admission,
            grant,
          });
          if (enabled.kind !== 'enabled') return enabled;
          closeEverything('cancelled');
          lastRefusal = null;
          yield* startLinks;
          return { kind: 'enabled' as const, relay: endpoint };
        }),
      ),
    disable: ({ humanId }) =>
      locked(
        Effect.gen(function* () {
          const disabled = yield* programs.disableRelay({ humanId });
          closeEverything('cancelled');
          lastRefusal = null;
          return { kind: disabled.kind };
        }),
      ),
    status: ({ humanId }) =>
      Effect.gen(function* () {
        const settings = yield* programs.readRelaySettings();
        const phones = yield* programs.listOpenPhones({ humanId });
        return {
          kind: 'status' as const,
          relay:
            settings.state === 'enabled'
              ? {
                  state: 'enabled' as const,
                  endpoint: settings.endpoint,
                  connection: connectionState(),
                  admission: admissionState,
                  lastRefusal,
                }
              : { state: 'disabled' as const },
          phones: phones.map((phone) => ({
            channelId: phone.channelId,
            name: phone.name,
            lastContactAt: phone.lastContactAt,
            connected: phoneLinks.get(phone.channelId)?.link.peerOnline ?? false,
          })),
        };
      }),
    startPairing,
    readPairing: ({ humanId, pairingId }) =>
      Effect.sync(() => {
        const pairing = ownPairing(humanId, pairingId);
        if (pairing === null) return { kind: 'unknown' as const };
        pairing.terminalReadAt = monotonicNow();
        expireIfDue(pairing);
        return pairingView(pairing);
      }),
    cancelPairing: ({ humanId, pairingId }) =>
      Effect.gen(function* () {
        const pairing = ownPairing(humanId, pairingId);
        if (pairing === null) return { kind: 'unknown' as const };
        expireIfDue(pairing);
        if (!endPairing(pairing, 'cancelled')) return { kind: 'not_open' as const };
        yield* programs.recordPairingAudit({
          humanId,
          event: 'cancelled',
          pairingId,
          expiresAt: isoAt(pairing.expiresAt),
        });
        return { kind: 'cancelled' as const };
      }),
    renameDevice: ({ humanId, channelId, name }) =>
      Effect.map(programs.renamePhone({ humanId, channelId, name }), (renamed) =>
        renamed.kind === 'changed'
          ? { kind: 'changed' as const, channelId, version: renamed.channel.version }
          : renamed,
      ),
    revokeDevice: ({ humanId, channelId }) =>
      locked(
        Effect.map(programs.revokePhone({ humanId, channelId }), (revoked) => {
          if (revoked.kind !== 'changed') return revoked;
          closePhoneLink(channelId);
          return { kind: 'changed' as const, channelId, version: revoked.channel.version };
        }),
      ),
  };
};
