import { record, text } from './curated-support.js';
import type { PreviousFile } from './credential-store.js';

export interface ListedCredential {
  readonly id: string;
  readonly principalId: string | undefined;
  readonly scopes: readonly string[];
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly osAccountUid: number | undefined;
}

const osAccountUidOf = (value: unknown): number | undefined | false => {
  if (value === undefined) return undefined;
  const uid = record(value)?.uid;
  return typeof uid === 'number' && Number.isSafeInteger(uid) && uid >= 0 ? uid : false;
};

export const listedCredentials = (result: unknown): readonly ListedCredential[] | undefined => {
  const listed = record(result);
  if (listed?.kind !== 'credentials' || !Array.isArray(listed.credentials)) return undefined;
  const credentials: ListedCredential[] = [];
  for (const entry of listed.credentials) {
    const credential = record(entry);
    const id = text(credential?.id);
    const principalId = text(credential?.principalId);
    const expiresAt = text(credential?.expiresAt);
    const scopes = credential?.scopes;
    const osAccountUid = osAccountUidOf(credential?.osAccount);
    if (
      id === undefined ||
      expiresAt === undefined ||
      !Array.isArray(scopes) ||
      !scopes.every((scope) => typeof scope === 'string') ||
      typeof credential?.revoked !== 'boolean' ||
      osAccountUid === false
    ) {
      return undefined;
    }
    credentials.push({
      id,
      principalId,
      expiresAt,
      revoked: credential.revoked,
      scopes,
      osAccountUid,
    });
  }
  return credentials;
};

export interface ListedPrincipal {
  readonly id: string;
  readonly kind: string;
  readonly displayName: string;
}

export const listedPrincipals = (result: unknown): readonly ListedPrincipal[] | undefined => {
  const listed = record(result);
  if (listed?.kind !== 'principals' || !Array.isArray(listed.principals)) return undefined;
  const principals: ListedPrincipal[] = [];
  for (const entry of listed.principals) {
    const principal = record(entry);
    const id = text(principal?.id);
    const kind = text(principal?.kind);
    const displayName = text(principal?.displayName);
    if (id === undefined || kind === undefined || displayName === undefined) return undefined;
    principals.push({ id, kind, displayName });
  }
  return principals;
};

export type CredentialState =
  | { readonly state: 'active'; readonly credential: ListedCredential }
  | { readonly state: 'revoked' | 'expired' | 'unknown'; readonly credentialId: string }
  | { readonly state: 'missing' }
  | { readonly state: 'unreadable'; readonly reason: string };

export const credentialState = (
  file: PreviousFile,
  credentials: readonly ListedCredential[],
  now: number,
): CredentialState => {
  if (file.kind === 'absent') return { state: 'missing' };
  if (file.kind === 'unreadable') return { state: 'unreadable', reason: file.reason };
  const credential = credentials.find((candidate) => candidate.id === file.credentialId);
  if (credential === undefined) return { state: 'unknown', credentialId: file.credentialId };
  if (credential.revoked) return { state: 'revoked', credentialId: credential.id };
  if (Date.parse(credential.expiresAt) <= now) {
    return { state: 'expired', credentialId: credential.id };
  }
  return { state: 'active', credential };
};

export type AccountBinding = 'bound' | 'other-account' | 'unlisted' | 'list-unavailable';

export const bindingTo = (
  credentials: readonly ListedCredential[] | undefined,
  credentialId: string,
  uid: number,
): AccountBinding => {
  if (credentials === undefined) return 'list-unavailable';
  const credential = credentials.find((candidate) => candidate.id === credentialId);
  if (credential === undefined) return 'unlisted';
  return credential.osAccountUid === uid ? 'bound' : 'other-account';
};
