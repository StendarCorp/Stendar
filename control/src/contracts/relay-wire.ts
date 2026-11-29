import { z } from 'zod';

export const RELAY_URL_MAXIMUM_LENGTH = 1_024;
export const PAIRING_CODE_FIELD_BYTES = 32;
export const PAIRING_CODE_URL_OFFSET = 1 + PAIRING_CODE_FIELD_BYTES * 4;
const pageSchemeGrowth = 'https:'.length - 'wss:'.length;
const base32CharactersFor = (bytes: number): number => Math.ceil((bytes * 8) / 5);
export const PAIRING_LINK_MAXIMUM_LENGTH =
  RELAY_URL_MAXIMUM_LENGTH +
  pageSchemeGrowth +
  '#'.length +
  base32CharactersFor(PAIRING_CODE_URL_OFFSET + RELAY_URL_MAXIMUM_LENGTH);
const LOOPBACK_HOSTS = ['127.0.0.1', '[::1]', 'localhost'] as const;
const escapedForPattern = (text: string): string => text.replaceAll(/[.[\]\\]/gu, '\\$&');

export const RELAY_URL_PATTERN = new RegExp(
  `^(?:wss://[^\\s/?#@]+|ws://(?:${LOOPBACK_HOSTS.map(escapedForPattern).join('|')})(?::[0-9]{1,5})?)/[^\\s?#]*$`,
  'u',
);

export const isLoopbackHost = (hostname: string): boolean =>
  LOOPBACK_HOSTS.some((host) => host === hostname);

export const relaySocketUrl = (text: string): URL | undefined => {
  if (text.length > RELAY_URL_MAXIMUM_LENGTH || !RELAY_URL_PATTERN.test(text)) return undefined;
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  return url.username === '' && url.password === '' && url.href === text ? url : undefined;
};

export const relayPageUrl = (relayUrl: string): string => {
  const url = relaySocketUrl(relayUrl);
  if (url === undefined) throw new RangeError('a relay URL is a wss: URL, or ws: on loopback');
  const page = new URL('./', url);
  page.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  return page.href;
};

export const PHONE_PAGE_FILES = {
  document: 'index.html',
  script: 'page.js',
  serviceWorker: 'service-worker.js',
  style: 'page.css',
  manifest: 'manifest.webmanifest',
  licences: 'licenses.txt',
} as const;

export type PhonePageFileName = (typeof PHONE_PAGE_FILES)[keyof typeof PHONE_PAGE_FILES];

export const PHONE_PAGE_FILE_NAMES: readonly PhonePageFileName[] = Object.values(PHONE_PAGE_FILES);

export const phonePageListing = (fileSha256: ReadonlyMap<PhonePageFileName, string>): string =>
  [...PHONE_PAGE_FILE_NAMES]
    .sort()
    .map((name) => {
      const sha256 = fileSha256.get(name);
      if (sha256 === undefined) throw new RangeError(`the phone page listing needs ${name}`);
      return `${sha256}  ./${name}\n`;
    })
    .join('');

export const BYTES_32_BASE64URL = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

export const RelayTokenHashSchema = z.string().regex(BYTES_32_BASE64URL).brand<'RelayTokenHash'>();
export type RelayTokenHash = z.infer<typeof RelayTokenHashSchema>;

export const RelayRefusalCodeSchema = z.enum([
  'INVALID_MESSAGE',
  'UNSUPPORTED_VERSION',
  'MAILBOX_MISMATCH',
  'MAILBOX_NOT_OPEN',
  'ADMISSION_REFUSED',
  'REGISTRATION_TIMEOUT',
  'IDLE_TIMEOUT',
  'RATE_LIMITED',
  'REPLACED',
]);
export type RelayRefusalCode = z.infer<typeof RelayRefusalCodeSchema>;
