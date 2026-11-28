import { z } from 'zod';

export const RELAY_URL_MAXIMUM_LENGTH = 2_048;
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
