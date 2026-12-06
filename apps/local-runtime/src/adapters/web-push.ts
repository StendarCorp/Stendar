import { Buffer } from 'node:buffer';
import { createECDH, createCipheriv, createHmac, randomBytes, type ECDH } from 'node:crypto';
import {
  PROPOSAL_WAITING_PUSH_TEXT,
  WEB_PUSH_AUTH_SECRET_BYTES,
  WEB_PUSH_PUBLIC_KEY_BYTES,
  type PhonePushSubscription,
} from '@stendar/control/contracts/paired-phone';
import { fromBase64url } from '@stendar/paired-phone-protocol';
import type { ProviderHttpRequest, ProviderHttpTransport } from '@stendar/control/resources';
import { defectOnRejection } from '@stendar/control/resources';
import { Effect } from 'effect';
import type { WebPushKey } from '@stendar/control/resources/protected-secret-custody';

export const WEB_PUSH_RECORD_SIZE = 4_096;
export const WEB_PUSH_TIME_TO_LIVE_SECONDS = 3_600;
export const WEB_PUSH_TOPIC = 'proposal-waiting';
export const VAPID_TOKEN_LIFETIME_SECONDS = 43_200;
const WEB_PUSH_TIMEOUT_MILLISECONDS = 10_000;
const SALT_BYTES = 16;
const PADDING_DELIMITER = 0x02;
const GONE_STATUSES: ReadonlySet<number> = new Set([404, 410]);

const ascii = (text: string): Buffer => Buffer.from(text, 'ascii');

const hmac = (key: Uint8Array, ...parts: readonly Uint8Array[]): Buffer =>
  parts.reduce((mac, part) => mac.update(part), createHmac('sha256', key)).digest();

const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

const bytesOf = (text: string, length: number): Uint8Array | null => {
  const bytes = fromBase64url(text);
  return bytes?.length === length ? bytes : null;
};

export type SealedPush =
  | { readonly kind: 'sealed'; readonly body: Uint8Array }
  | { readonly kind: 'unusable-keys' };

export interface WebPushEncryptionInput {
  readonly subscription: Pick<PhonePushSubscription, 'p256dh' | 'auth'>;
  readonly plaintext: Uint8Array;
}

export const sealWebPush = (
  input: WebPushEncryptionInput & { readonly sender: ECDH; readonly salt: Uint8Array },
): SealedPush => {
  if (input.salt.length !== SALT_BYTES) {
    throw new TypeError(`a web push salt is ${SALT_BYTES} bytes, not ${input.salt.length}`);
  }
  const receiverPublicKey = bytesOf(input.subscription.p256dh, WEB_PUSH_PUBLIC_KEY_BYTES);
  const authSecret = bytesOf(input.subscription.auth, WEB_PUSH_AUTH_SECRET_BYTES);
  if (receiverPublicKey === null || authSecret === null) return { kind: 'unusable-keys' };
  const { sender } = input;
  const senderPublicKey = sender.getPublicKey();
  let sharedSecret: Buffer;
  try {
    sharedSecret = sender.computeSecret(receiverPublicKey);
  } catch (cause) {
    if (
      cause instanceof Error &&
      'code' in cause &&
      cause.code === 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY'
    ) {
      return { kind: 'unusable-keys' };
    }
    throw cause;
  }
  const { salt } = input;
  const keyMaterial = hmac(
    hmac(authSecret, sharedSecret),
    ascii('WebPush: info\0'),
    receiverPublicKey,
    senderPublicKey,
    Uint8Array.of(1),
  );
  const pseudoRandomKey = hmac(salt, keyMaterial);
  const contentKey = hmac(
    pseudoRandomKey,
    ascii('Content-Encoding: aes128gcm\0'),
    Uint8Array.of(1),
  ).subarray(0, 16);
  const nonce = hmac(
    pseudoRandomKey,
    ascii('Content-Encoding: nonce\0'),
    Uint8Array.of(1),
  ).subarray(0, 12);
  const cipher = createCipheriv('aes-128-gcm', contentKey, nonce);
  const sealed = Buffer.concat([
    cipher.update(input.plaintext),
    cipher.update(Uint8Array.of(PADDING_DELIMITER)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(WEB_PUSH_RECORD_SIZE);
  return {
    kind: 'sealed',
    body: new Uint8Array(
      Buffer.concat([
        salt,
        recordSize,
        Uint8Array.of(senderPublicKey.length),
        senderPublicKey,
        sealed,
      ]),
    ),
  };
};

export const encryptWebPush = (input: WebPushEncryptionInput): SealedPush => {
  const sender = createECDH('prime256v1');
  sender.generateKeys();
  return sealWebPush({ ...input, sender, salt: randomBytes(SALT_BYTES) });
};

export const vapidAuthorization = (input: {
  readonly key: WebPushKey;
  readonly audience: string;
  readonly contact: string;
  readonly nowSeconds: number;
}): Effect.Effect<string> =>
  Effect.gen(function* () {
    const header = base64url(ascii(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const claims = base64url(
      Buffer.from(
        JSON.stringify({
          aud: input.audience,
          exp: input.nowSeconds + VAPID_TOKEN_LIFETIME_SECONDS,
          sub: input.contact,
        }),
        'utf8',
      ),
    );
    const signingInput = `${header}.${claims}`;
    const signature = yield* defectOnRejection(() =>
      crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        input.key.signingKey,
        new TextEncoder().encode(signingInput),
      ),
    );
    return `vapid t=${signingInput}.${base64url(new Uint8Array(signature))}, k=${base64url(input.key.publicKey)}`;
  });

export type WebPushOutcome =
  | { readonly kind: 'sent' }
  | { readonly kind: 'gone'; readonly status: number }
  | { readonly kind: 'unusable-keys' }
  | { readonly kind: 'retry'; readonly reason: string };

export const sendProposalWaitingPush = (input: {
  readonly transport: ProviderHttpTransport;
  readonly key: WebPushKey;
  readonly subscription: PhonePushSubscription;
  readonly contact: string;
  readonly nowSeconds: number;
}): Effect.Effect<WebPushOutcome> =>
  Effect.gen(function* () {
    const endpoint = new URL(input.subscription.endpoint);
    const host = endpoint.hostname;
    const sealed = encryptWebPush({
      subscription: input.subscription,
      plaintext: ascii(PROPOSAL_WAITING_PUSH_TEXT),
    });
    if (sealed.kind === 'unusable-keys') return sealed;
    const authorization = yield* vapidAuthorization({
      key: input.key,
      audience: endpoint.origin,
      contact: input.contact,
      nowSeconds: input.nowSeconds,
    });
    const request: ProviderHttpRequest = {
      destination: { kind: 'web_push', host },
      method: 'POST',
      path: endpoint.pathname,
      pathTemplate: '/{subscription}',
      query: [],
      headers: {
        authorization,
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        ttl: String(WEB_PUSH_TIME_TO_LIVE_SECONDS),
        urgency: 'high',
        topic: WEB_PUSH_TOPIC,
      },
      body: sealed.body,
      timeoutMilliseconds: WEB_PUSH_TIMEOUT_MILLISECONDS,
      credential: { kind: 'caller_signed' },
    };
    return yield* input.transport.send(request).pipe(
      Effect.map((response): WebPushOutcome => {
        if (response.status >= 200 && response.status < 300) return { kind: 'sent' };
        if (GONE_STATUSES.has(response.status)) return { kind: 'gone', status: response.status };
        return { kind: 'retry', reason: `status ${String(response.status)}` };
      }),
      Effect.catchTags({
        ProviderTransportNotSent: (failure) =>
          Effect.succeed<WebPushOutcome>({ kind: 'retry', reason: failure.reason }),
        ProviderTransportUncertain: (failure) =>
          Effect.succeed<WebPushOutcome>({ kind: 'retry', reason: failure.reason }),
      }),
    );
  });
