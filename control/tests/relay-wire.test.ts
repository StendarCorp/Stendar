import { describe, expect, it } from 'vitest';
import {
  RELAY_URL_MAXIMUM_LENGTH,
  RELAY_URL_PATTERN,
  isLoopbackHost,
  relayPageUrl,
  relaySocketUrl,
} from '@stendar/control/contracts/relay-wire';

describe('a relay URL', () => {
  it('is a wss: URL, or ws: on loopback, with no credentials, query or fragment, written as the URL parser writes it', () => {
    const accepted = [
      'wss://relay.example.test/relay',
      'wss://example.test:8443/stendar/relay',
      'ws://127.0.0.1:9000/relay',
      'ws://[::1]:9000/relay',
      'ws://localhost/relay',
    ];
    const refused = [
      'ws://relay.example.test/relay',
      'https://relay.example.test/relay',
      ['wss://', 'someone', ':', 'word', '@relay.example.test/relay'].join(''),
      'wss://relay.example.test/relay?token=1',
      'wss://relay.example.test/relay#fragment',
      'wss://RELAY.example.test/relay',
      'wss://relay.example.test',
      `wss://relay.example.test/${'a'.repeat(RELAY_URL_MAXIMUM_LENGTH)}`,
    ];

    expect(accepted.map((url) => relaySocketUrl(url)?.href)).toEqual(accepted);
    expect(refused.map((url) => relaySocketUrl(url))).toEqual(refused.map(() => undefined));
    expect(accepted.every((url) => RELAY_URL_PATTERN.test(url))).toBe(true);
  });

  it('names the page the relay serves as the directory that holds the relay path, over HTTP only for a loopback relay', () => {
    expect(relayPageUrl('wss://relay.example.test/relay')).toBe('https://relay.example.test/');
    expect(relayPageUrl('wss://example.test:8443/stendar/relay')).toBe(
      'https://example.test:8443/stendar/',
    );
    expect(relayPageUrl('ws://127.0.0.1:9000/relay')).toBe('http://127.0.0.1:9000/');
    expect(() => relayPageUrl('https://relay.example.test/relay')).toThrow(RangeError);
  });

  it('reads a loopback host as a URL writes it, so a bare IPv6 address is not one', () => {
    expect(['127.0.0.1', '[::1]', 'localhost'].filter(isLoopbackHost)).toEqual([
      '127.0.0.1',
      '[::1]',
      'localhost',
    ]);
    expect(['::1', '127.0.0.2', 'relay.example.test', ''].filter(isLoopbackHost)).toEqual([]);
  });
});
