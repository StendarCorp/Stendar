import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { RelayConfigError, parseRelayConfig as parseEnvironment } from '../src/index.js';

const testSecret = randomBytes(32).toString('base64url');
const parseRelayConfig = (environment: Record<string, string>) =>
  parseEnvironment({ RELAY_EDGE_SECRET: testSecret, ...environment });

const documentedVariables = [
  ...readFileSync(new URL('../README.md', import.meta.url), 'utf8').matchAll(
    /^\| `(STENDAR_RELAY_\w+)`/gmu,
  ),
].map((match) => match[1] ?? '');

const refusal = (environment: Record<string, string>): RelayConfigError => {
  try {
    parseRelayConfig(environment);
  } catch (cause) {
    if (cause instanceof RelayConfigError) return cause;
    throw cause;
  }
  throw new Error('the configuration was accepted');
};

const integerSettings = [
  'STENDAR_RELAY_PORT',
  'STENDAR_RELAY_MAX_FRAME_BYTES',
  'STENDAR_RELAY_MAX_FRAMES_PER_SECOND',
  'STENDAR_RELAY_MAX_CONNECTIONS_PER_ADDRESS',
  'STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE',
  'STENDAR_RELAY_MAX_CONNECTIONS',
  'STENDAR_RELAY_REGISTRATION_TIMEOUT_MS',
  'STENDAR_RELAY_IDLE_TIMEOUT_MS',
  'STENDAR_RELAY_MAX_BUFFERED_BYTES',
];

describe('relay configuration', () => {
  it.each([
    { name: 'missing', environment: {} },
    { name: 'empty', environment: { RELAY_EDGE_SECRET: '' } },
    { name: 'blank', environment: { RELAY_EDGE_SECRET: ' ' } },
  ])('refuses a $name edge secret during configuration parsing', ({ environment }) => {
    expect(() => parseEnvironment(environment)).toThrow(
      new RelayConfigError('RELAY_EDGE_SECRET must be configured.'),
    );
  });

  it('refuses an edge secret with a line break without reporting its value', () => {
    const error = refusal({ RELAY_EDGE_SECRET: `${testSecret}\nfixture` });
    expect(error.message).toContain('RELAY_EDGE_SECRET');
    expect(error.message).not.toContain(testSecret);
  });

  it('accepts a 1,024-byte edge secret and refuses longer values', () => {
    const secret = randomBytes(768).toString('base64url');
    expect(parseRelayConfig({ RELAY_EDGE_SECRET: secret }).edgeSecret).toBe(secret);
    expect(refusal({ RELAY_EDGE_SECRET: `${secret}x` }).message).toContain('RELAY_EDGE_SECRET');
  });

  it('defaults to loopback port 8080 with open admission, no page, no trusted proxy, and the documented limits', () => {
    expect(parseRelayConfig({})).toEqual({
      host: '127.0.0.1',
      port: 8_080,
      edgeSecret: testSecret,
      admission: { kind: 'open' },
      pageDirectory: undefined,
      trustedProxies: [],
      limits: {
        maxFrameBytes: 65_536,
        maxFramesPerSecond: 50,
        maxConnectionsPerAddress: 16,
        maxNewConnectionsPerAddressPerMinute: 60,
        maxConnections: 1_024,
        registrationTimeoutMilliseconds: 10_000,
        httpTimeoutMilliseconds: 10_000,
        idleTimeoutMilliseconds: 300_000,
        maxBufferedBytes: 262_144,
      },
    });
  });

  it('treats an empty value of every documented optional variable exactly as if it were unset', () => {
    expect(documentedVariables).toContain('STENDAR_RELAY_ADMISSION');
    expect(documentedVariables).toContain('STENDAR_RELAY_SHARED_SECRET');
    for (const name of documentedVariables) {
      expect({ name, config: parseRelayConfig({ [name]: '' }) }).toEqual({
        name,
        config: parseRelayConfig({}),
      });
    }
  });

  it('treats an empty host as unset, so an empty value never listens on every interface', () => {
    expect(parseRelayConfig({ STENDAR_RELAY_HOST: '' }).host).toBe('127.0.0.1');
    expect(parseRelayConfig({ STENDAR_RELAY_HOST: '0.0.0.0' }).host).toBe('0.0.0.0');
  });

  it('refuses a numeric setting that is not a whole number in range, naming the variable but not the value', () => {
    for (const name of integerSettings) {
      for (const value of ['-1', '1.5', '12abc', '99999999999', ' 80']) {
        const error = refusal({ [name]: value });
        expect(error.message).toContain(name);
        expect(error.message).not.toContain(value.trim());
      }
    }
  });

  it('gives the HTTP timeout the value of the registration timeout', () => {
    expect(
      parseRelayConfig({ STENDAR_RELAY_REGISTRATION_TIMEOUT_MS: '2500' }).limits
        .httpTimeoutMilliseconds,
    ).toBe(2_500);
  });

  it('refuses a buffer limit smaller than the frame size limit', () => {
    expect(
      refusal({ STENDAR_RELAY_MAX_FRAME_BYTES: '4096', STENDAR_RELAY_MAX_BUFFERED_BYTES: '2048' })
        .message,
    ).toContain('STENDAR_RELAY_MAX_BUFFERED_BYTES');
    expect(
      parseRelayConfig({ STENDAR_RELAY_MAX_FRAME_BYTES: '2097152' }).limits.maxBufferedBytes,
    ).toBe(2_097_152);
  });

  it('caps the frame size limit and the buffer limit at 8 MiB, so memory per connection stays bounded', () => {
    for (const name of ['STENDAR_RELAY_MAX_FRAME_BYTES', 'STENDAR_RELAY_MAX_BUFFERED_BYTES']) {
      expect(() => parseRelayConfig({ [name]: '8388608' }), name).not.toThrow();
      expect(refusal({ [name]: '8388609' }).message).toContain(name);
    }
  });

  const sharedSecretMode = (secret: string) => ({
    STENDAR_RELAY_ADMISSION: 'shared-secret',
    STENDAR_RELAY_SHARED_SECRET: secret,
  });

  it('requires a shared secret in shared-secret mode, naming the variable', () => {
    expect(refusal({ STENDAR_RELAY_ADMISSION: 'shared-secret' }).message).toContain(
      'STENDAR_RELAY_SHARED_SECRET',
    );
  });

  it('refuses a shared secret shorter than 32 bytes, naming the variable', () => {
    expect(refusal(sharedSecretMode('q'.repeat(31))).message).toContain(
      'STENDAR_RELAY_SHARED_SECRET',
    );
  });

  it('never repeats a refused shared secret in the error', () => {
    const shortSecret = 'thirty-one-bytes-of-secret-text';

    expect(refusal(sharedSecretMode(shortSecret)).message).not.toContain(shortSecret);
  });

  it('accepts a shared secret of 32 bytes', () => {
    expect(parseRelayConfig(sharedSecretMode('q'.repeat(32))).admission).toEqual({
      kind: 'shared-secret',
      secret: 'q'.repeat(32),
    });
  });

  it('refuses a shared secret set without shared-secret mode, so a forgotten mode never runs the relay open', () => {
    const secret = 'q'.repeat(40);
    for (const mode of [undefined, 'open', 'token']) {
      const error = refusal({
        ...(mode === undefined ? {} : { STENDAR_RELAY_ADMISSION: mode }),
        STENDAR_RELAY_SHARED_SECRET: secret,
      });
      expect(error.message).toContain('STENDAR_RELAY_SHARED_SECRET');
      expect(error.message).not.toContain(secret);
    }
  });

  it('accepts only the open, shared-secret, and token admission modes', () => {
    const secret = 'q'.repeat(40);
    expect(parseRelayConfig({ STENDAR_RELAY_ADMISSION: 'open' }).admission).toEqual({
      kind: 'open',
    });
    expect(
      parseRelayConfig({
        STENDAR_RELAY_ADMISSION: 'shared-secret',
        STENDAR_RELAY_SHARED_SECRET: secret,
      }).admission,
    ).toEqual({ kind: 'shared-secret', secret });
    expect(parseRelayConfig({ STENDAR_RELAY_ADMISSION: 'token' }).admission).toEqual({
      kind: 'token',
    });
    expect(refusal({ STENDAR_RELAY_ADMISSION: 'closed' }).message).toContain(
      'STENDAR_RELAY_ADMISSION',
    );
  });

  it('reads the trusted proxies as a comma-separated list of IP addresses', () => {
    expect(
      parseRelayConfig({ STENDAR_RELAY_TRUSTED_PROXIES: ' 10.0.0.2,2001:db8::7 ,, 192.0.2.1' })
        .trustedProxies,
    ).toEqual([
      { address: '10.0.0.2', family: 'ipv4', prefixLength: 32 },
      { address: '2001:db8::7', family: 'ipv6', prefixLength: 128 },
      { address: '192.0.2.1', family: 'ipv4', prefixLength: 32 },
    ]);
  });

  it('reads a trusted proxy entry with a prefix length as an address range', () => {
    expect(
      parseRelayConfig({ STENDAR_RELAY_TRUSTED_PROXIES: '10.0.0.0/8, 2001:db8::/32,192.0.2.1' })
        .trustedProxies,
    ).toEqual([
      { address: '10.0.0.0', family: 'ipv4', prefixLength: 8 },
      { address: '2001:db8::', family: 'ipv6', prefixLength: 32 },
      { address: '192.0.2.1', family: 'ipv4', prefixLength: 32 },
    ]);
  });

  it('refuses a trusted proxy entry that is not an IP address or range, naming the variable', () => {
    for (const value of [
      'proxy.internal',
      '10.0.0.2:443',
      '10.0.0.0/33',
      '2001:db8::/129',
      '10.0.0.0/',
      '10.0.0.0/8/8',
      '10.0.0.0/08',
      'proxy.internal/8',
    ]) {
      expect(refusal({ STENDAR_RELAY_TRUSTED_PROXIES: value }).message).toContain(
        'STENDAR_RELAY_TRUSTED_PROXIES',
      );
    }
  });
});
