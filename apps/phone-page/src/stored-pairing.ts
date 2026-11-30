import { relaySocketUrl } from '@stendar/paired-phone-protocol';
import { StaticKey } from '@stendar/relay-channel';
import { RelayTokenHashSchema, RelayTokenSchema } from '@stendar/relay-protocol';
import { z } from 'zod';

const DATABASE = 'stendar-phone-page';
const STORE = 'pairing';
const CURRENT = 'current';
export const REMEMBERED_PAIRING_LINKS = 16;

const StoredPairingSchema = z.strictObject({
  version: z.literal(1),
  relayUrl: z.string().refine((url) => relaySocketUrl(url) !== undefined),
  responderKey: z.instanceof(Uint8Array).refine((key) => key.length === 32),
  deviceToken: RelayTokenSchema,
  runtimeTokenHash: RelayTokenHashSchema,
  privateKey: z.instanceof(CryptoKey),
  pairingCodeDigests: z
    .array(z.string().regex(/^[0-9a-f]{64}$/u))
    .min(1)
    .max(REMEMBERED_PAIRING_LINKS)
    .refine((digests) => new Set(digests).size === digests.length),
  passkeyUserId: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
  passkeyCredentialId: z.string().nullable(),
});

export type StoredPairing = z.infer<typeof StoredPairingSchema>;

export type LoadedPairing =
  | { readonly kind: 'paired'; readonly pairing: StoredPairing; readonly staticKey: StaticKey }
  | { readonly kind: 'none' }
  | { readonly kind: 'unusable' };

const settled = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((settle, fail) => {
    request.addEventListener('success', () => {
      settle(request.result);
    });
    request.addEventListener('error', () => {
      fail(request.error ?? new Error('an IndexedDB request failed'));
    });
  });

const openDatabase = (): Promise<IDBDatabase> => {
  const opening = indexedDB.open(DATABASE, 1);
  opening.addEventListener('upgradeneeded', () => {
    opening.result.createObjectStore(STORE);
  });
  return settled(opening);
};

const usableKey = async (privateKey: CryptoKey): Promise<StaticKey | null> => {
  try {
    return await StaticKey.fromPrivateKey(privateKey);
  } catch (cause) {
    if (cause instanceof TypeError || cause instanceof DOMException) return null;
    throw cause;
  }
};

export const loadPairing = async (): Promise<LoadedPairing> => {
  const database = await openDatabase();
  try {
    const stored: unknown = await settled(
      database.transaction(STORE).objectStore(STORE).get(CURRENT),
    );
    if (stored === undefined) return { kind: 'none' };
    const parsed = StoredPairingSchema.safeParse(stored);
    if (!parsed.success) return { kind: 'unusable' };
    const staticKey = await usableKey(parsed.data.privateKey);
    return staticKey === null
      ? { kind: 'unusable' }
      : { kind: 'paired', pairing: parsed.data, staticKey };
  } finally {
    database.close();
  }
};

export const savePairing = async (pairing: StoredPairing): Promise<void> => {
  const database = await openDatabase();
  try {
    const transaction = database.transaction(STORE, 'readwrite');
    transaction.objectStore(STORE).put(StoredPairingSchema.parse(pairing), CURRENT);
    await new Promise<void>((settle, fail) => {
      transaction.addEventListener('complete', () => {
        settle();
      });
      transaction.addEventListener('error', () => {
        fail(transaction.error ?? new Error('the pairing could not be stored'));
      });
      transaction.addEventListener('abort', () => {
        fail(transaction.error ?? new Error('the pairing could not be stored'));
      });
    });
  } finally {
    database.close();
  }
};
