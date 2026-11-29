import { createHash } from 'node:crypto';
import {
  PHONE_PAGE_FILE_NAMES,
  phonePageListing,
  relayPageUrl,
  type PhonePageFileName,
} from '@stendar/control/contracts';
import type { ExpectedPhonePage } from './release-stamp.js';

export const PHONE_PAGE_FILE_BYTE_LIMIT = 4 * 1024 * 1024;
export const PHONE_PAGE_FETCH_MILLISECONDS = 15_000;

export type PageFileRead =
  | { readonly kind: 'read'; readonly bytes: Uint8Array }
  | { readonly kind: 'failed'; readonly reason: string };

export type PageFileFetch = (url: URL) => Promise<PageFileRead>;

export type PhonePageCheck =
  | { readonly kind: 'match'; readonly page: string; readonly sha256: string }
  | {
      readonly kind: 'changed';
      readonly page: string;
      readonly expected: string;
      readonly served: string;
    }
  | { readonly kind: 'no-expected-hash'; readonly page: string; readonly served: string }
  | {
      readonly kind: 'unreachable';
      readonly page: string;
      readonly file: PhonePageFileName;
      readonly reason: string;
    };

const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

export const checkPhonePage = async (input: {
  readonly relayUrl: string;
  readonly expected: ExpectedPhonePage;
  readonly fetchFile: PageFileFetch;
}): Promise<PhonePageCheck> => {
  const page = relayPageUrl(input.relayUrl);
  const digests = new Map<PhonePageFileName, string>();
  for (const file of PHONE_PAGE_FILE_NAMES) {
    const read = await input.fetchFile(new URL(file, page));
    if (read.kind === 'failed') return { kind: 'unreachable', page, file, reason: read.reason };
    digests.set(file, sha256Hex(read.bytes));
  }
  const served = sha256Hex(phonePageListing(digests));
  if (input.expected.kind === 'none') return { kind: 'no-expected-hash', page, served };
  return served === input.expected.sha256
    ? { kind: 'match', page, sha256: served }
    : { kind: 'changed', page, expected: input.expected.sha256, served };
};

const boundedBody = async (response: Response): Promise<PageFileRead> => {
  const reader = response.body?.getReader();
  if (reader === undefined) return { kind: 'read', bytes: new Uint8Array() };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > PHONE_PAGE_FILE_BYTE_LIMIT) {
      await reader.cancel();
      return { kind: 'failed', reason: 'too_large' };
    }
    chunks.push(chunk.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: 'read', bytes };
};

const requestPageFile = async (url: URL): Promise<PageFileRead> => {
  const response = await fetch(url, {
    redirect: 'error',
    cache: 'no-store',
    credentials: 'omit',
    signal: AbortSignal.timeout(PHONE_PAGE_FETCH_MILLISECONDS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { kind: 'failed', reason: `status_${response.status}` };
  }
  return boundedBody(response);
};

export const fetchPageFile: PageFileFetch = async (url) => {
  try {
    return await requestPageFile(url);
  } catch (cause) {
    if (cause instanceof Error) return { kind: 'failed', reason: cause.name };
    throw cause;
  }
};

export const phonePageSettings = (runtime: {
  readonly expectedPhonePage?: ExpectedPhonePage;
  readonly fetchPageFile?: PageFileFetch;
}): {
  readonly expectedPhonePage: ExpectedPhonePage;
  readonly fetchPageFile: PageFileFetch;
} => ({
  expectedPhonePage: runtime.expectedPhonePage ?? { kind: 'none' },
  fetchPageFile: runtime.fetchPageFile ?? fetchPageFile,
});
