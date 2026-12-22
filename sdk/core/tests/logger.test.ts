import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ConsoleLogger, logRedactor, type LogLevel } from '../src/logger.js';
import * as fc from 'fast-check';
import { propertyRunParameters, SEED_SETTING } from './support/property-runs.js';
import { matching } from '../../../tests/matchers.js';

const parsePayload = (value: unknown) => JSON.parse(String(value)) as Record<string, unknown>;

describe('ConsoleLogger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends only redacted serialized JSON to the custom transport instead of console', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const write = vi.fn<(level: LogLevel, payload: string) => void>();
    const logger = new ConsoleLogger({ apiKey: 'binding-secret' }, { write });
    const key = `0x${'ab'.repeat(32)}`;

    logger.info(`loaded ${key}`, {
      nested: { password: 'nested-secret', value: key },
      tokenMint: 'USDC',
    });

    expect(write).toHaveBeenCalledExactlyOnceWith('info', matching.any(String));
    expect(parsePayload(write.mock.calls[0]![1])).toEqual({
      context: {
        apiKey: '[REDACTED]',
        nested: { password: '[REDACTED]', value: '[REDACTED]' },
        tokenMint: 'USDC',
      },
      level: 'info',
      msg: 'loaded [REDACTED]',
      timestamp: matching.any(String),
    });
    expect(infoSpy).not.toHaveBeenCalled();
  });

  it('preserves the custom transport, threshold and merged bindings in child loggers', () => {
    const write = vi.fn<(level: LogLevel, payload: string) => void>();
    const parent = new ConsoleLogger(
      { service: 'core', module: 'parent' },
      { level: 'warn', write },
    );
    const child = parent.child({ module: 'runtime' }).child({ requestId: 'request-1' });

    child.info('filtered');
    child.warn('child warning', { module: 'call' });
    parent.error('parent error');

    expect(
      write.mock.calls.map(([level, payload]) => [level, parsePayload(payload).context]),
    ).toEqual([
      ['warn', { service: 'core', module: 'call', requestId: 'request-1' }],
      ['error', { service: 'core', module: 'parent' }],
    ]);
  });

  it('sends a redacted fallback to the custom transport when serialization fails', () => {
    const write = vi.fn<(level: LogLevel, payload: string) => void>();
    const logger = new ConsoleLogger({}, { write });

    expect(() => logger.warn(`failed 0x${'ab'.repeat(32)}`, { amount: 1n })).not.toThrow();

    expect(write).toHaveBeenCalledExactlyOnceWith('warn', matching.any(String));
    expect(parsePayload(write.mock.calls[0]![1])).toEqual({
      context: { serializationFailed: true },
      level: 'warn',
      msg: 'failed [REDACTED]',
      timestamp: matching.any(String),
    });
  });

  it('propagates transport failures without retrying or emitting an unsanitized fallback', () => {
    const failure = new Error('transport unavailable');
    const write = vi.fn<(level: LogLevel, payload: string) => void>(() => {
      throw failure;
    });
    const logger = new ConsoleLogger({}, { write });

    expect(() => logger.info('event', { password: 'secret-value' })).toThrow(failure);
    expect(write).toHaveBeenCalledExactlyOnceWith('info', matching.any(String));
    expect(parsePayload(write.mock.calls[0]![1]).context).toEqual({ password: '[REDACTED]' });
  });

  it('preserves non-sensitive typed array bytes while redacting sensitive byte fields', () => {
    const write = vi.fn<(level: LogLevel, payload: string) => void>();
    const logger = new ConsoleLogger({}, { write });

    logger.info('binary context', {
      bytes: new Uint8Array([42, 99]),
      secretKey: new Uint8Array([42, 99]),
    });

    expect(parsePayload(write.mock.calls[0]![1]).context).toEqual({
      bytes: { 0: 42, 1: 99 },
      secretKey: '[REDACTED]',
    });
  });

  it('should format info logs as structured JSON', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    logger.info('swap started', { chain: 'solana' });

    expect(infoSpy).toHaveBeenCalledTimes(1);
    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    expect(payload.level).toBe('info');
    expect(payload.msg).toBe('swap started');
    expect(typeof payload.timestamp).toBe('string');
    expect(payload.context).toEqual({ chain: 'solana' });
  });

  it('should output debug messages when level is debug', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const logger = new ConsoleLogger({}, { level: 'debug' });

    logger.debug('debug event');

    expect(debugSpy).toHaveBeenCalledTimes(1);
    const payload = parsePayload(debugSpy.mock.calls[0]![0]);
    expect(payload.level).toBe('debug');
    expect(payload.msg).toBe('debug event');
  });

  it('should suppress debug messages when level is info (default)', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    logger.debug('suppressed');

    expect(debugSpy).not.toHaveBeenCalled();
  });

  it('should output warn messages at info level', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    logger.warn('warning event', { code: 'low-liquidity' });

    const payload = parsePayload(warnSpy.mock.calls[0]![0]);
    expect(payload.level).toBe('warn');
    expect(payload.context).toEqual({ code: 'low-liquidity' });
  });

  it('should output error messages', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    logger.error('execution failed');

    const payload = parsePayload(errorSpy.mock.calls[0]![0]);
    expect(payload.level).toBe('error');
    expect(payload.msg).toBe('execution failed');
  });

  it('should merge child bindings with call context', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const parent = new ConsoleLogger({ service: 'core' });
    const child = parent.child({ module: 'runtime' });

    child.info('runtime started', { requestId: 'abc123' });

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    expect(payload.context).toEqual({
      service: 'core',
      module: 'runtime',
      requestId: 'abc123',
    });
  });

  it('should not mutate parent bindings when creating a child', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const parent = new ConsoleLogger({ service: 'core' });
    const child = parent.child({ module: 'policy' });

    parent.info('parent');
    child.info('child');

    const parentPayload = parsePayload(infoSpy.mock.calls[0]![0]);
    const childPayload = parsePayload(infoSpy.mock.calls[1]![0]);
    expect(parentPayload.context).toEqual({ service: 'core' });
    expect(childPayload.context).toEqual({ service: 'core', module: 'policy' });
  });

  it('should propagate log level to child loggers', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const parent = new ConsoleLogger({}, { level: 'debug' });
    const child = parent.child({ module: 'policy' });

    child.debug('child debug');

    expect(debugSpy).toHaveBeenCalledTimes(1);
  });

  it('should only output messages at or above the configured level', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logger = new ConsoleLogger({}, { level: 'warn' });

    logger.debug('no');
    logger.info('no');
    logger.warn('yes');
    logger.error('yes');

    expect(debugSpy).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('should redact values that look like Solana private keys', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    const fakeSolanaKey =
      '5KQwrPbZdKzRhkwRxQsk4GS4Y6UjPfVNAFKNZ1e1kKRV4HrYbPE2mLnHZPvbXd1jZbmngrp4qP56wvGzXhLNoLy';
    logger.info('test', { secret: fakeSolanaKey });

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    expect((payload.context as Record<string, unknown>).secret).toBe('[REDACTED]');
  });

  it('should redact values that look like EVM private keys', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    const fakeEvmKey = '0x4c0883a69102937d6231471b5dbb6204fe512961708279f21df4a96c6d3903fb';
    logger.info('test', { privateKey: fakeEvmKey });

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    expect((payload.context as Record<string, unknown>).privateKey).toBe('[REDACTED]');
  });

  it('should not redact normal string values', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    logger.info('test', { chain: 'solana-mainnet', tokenMint: 'USDC', inputToken: 'SOL' });

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    const ctx = payload.context as Record<string, unknown>;
    expect(ctx.chain).toBe('solana-mainnet');
    expect(ctx.tokenMint).toBe('USDC');
    expect(ctx.inputToken).toBe('SOL');
  });

  it('should redact field-named secrets that are not key-shaped strings', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();
    const mnemonic =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

    logger.info('wallet import', {
      mnemonic,
      privateKey: 'not-a-key-shape-but-named-secret',
      seed: 'user-supplied-seed-phrase-material',
    });

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    const ctx = payload.context as Record<string, unknown>;
    expect(ctx.mnemonic).toBe('[REDACTED]');
    expect(ctx.privateKey).toBe('[REDACTED]');
    expect(ctx.seed).toBe('[REDACTED]');
    expect(JSON.stringify(payload)).not.toContain('abandon');
    expect(JSON.stringify(payload)).not.toContain('not-a-key-shape');
  });

  it('should redact nested sensitive fields and key-shaped values', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();
    const nestedHex = `0x${'ab'.repeat(32)}`;

    logger.info('nested secrets', {
      wallet: { privateKey: nestedHex },
      nested: { deep: { secretKey: 'plain-secret-bytes-label' } },
      items: [{ apiPrivateKey: 'sk_live_example_token' }, { amount: '1.0' }],
    });

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    const ctx = payload.context as Record<string, unknown>;
    expect((ctx.wallet as Record<string, unknown>).privateKey).toBe('[REDACTED]');
    expect(
      ((ctx.nested as Record<string, unknown>).deep as Record<string, unknown>).secretKey,
    ).toBe('[REDACTED]');
    expect(((ctx.items as unknown[])[0] as Record<string, unknown>).apiPrivateKey).toBe(
      '[REDACTED]',
    );
    expect(((ctx.items as unknown[])[1] as Record<string, unknown>).amount).toBe('1.0');
    expect(JSON.stringify(payload)).not.toContain(nestedHex);
    expect(JSON.stringify(payload)).not.toContain('sk_live_example_token');
  });

  it('should redact Uint8Array secretKey values instead of serializing raw bytes', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();
    const secretKey = new Uint8Array(64);
    secretKey[0] = 42;
    secretKey[63] = 99;

    logger.info('binary key material', { secretKey, label: 'signer' });

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    const ctx = payload.context as Record<string, unknown>;
    expect(ctx.secretKey).toBe('[REDACTED]');
    expect(ctx.label).toBe('signer');
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('"0":42');
    expect(serialized).not.toContain('"63":99');
  });

  it('should redact sensitive field names with alternate casing and punctuation', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    logger.info('cased fields', {
      Private_Key: 'named-but-not-shaped',
      'secret-key': new Uint8Array([1, 2, 3]),
    });

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    const ctx = payload.context as Record<string, unknown>;
    expect(ctx.Private_Key).toBe('[REDACTED]');
    expect(ctx['secret-key']).toBe('[REDACTED]');
  });

  it('should redact apiKey, token, authorization, and password field names', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    logger.info('credential fields', {
      apiKey: 'sk_live_cleartext_api_key_value',
      token: 'bearer-cleartext-session-token',
      authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.cleartext',
      password: 'super-secret-password-value',
      auth: 'basic-auth-header-value',
      credential: 'oauth-client-credential-value',
      credentials: { user: 'alice', pass: 'pw' },
      nested: { api_key: 'nested-api-key-cleartext' },
    });

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    const ctx = payload.context as Record<string, unknown>;
    expect(ctx.apiKey).toBe('[REDACTED]');
    expect(ctx.token).toBe('[REDACTED]');
    expect(ctx.authorization).toBe('[REDACTED]');
    expect(ctx.password).toBe('[REDACTED]');
    expect(ctx.auth).toBe('[REDACTED]');
    expect(ctx.credential).toBe('[REDACTED]');
    expect(ctx.credentials).toBe('[REDACTED]');
    expect((ctx.nested as Record<string, unknown>).api_key).toBe('[REDACTED]');
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('sk_live_cleartext_api_key_value');
    expect(serialized).not.toContain('bearer-cleartext-session-token');
    expect(serialized).not.toContain('Bearer eyJ');
    expect(serialized).not.toContain('super-secret-password-value');
    expect(serialized).not.toContain('nested-api-key-cleartext');
  });

  it('redacts compound credential field names that the shared sensitive-key check treats as sensitive without over-redacting token metadata', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    logger.info('credential metadata', {
      accessToken: 'access-secret',
      access_token: 'snake-access',
      refreshToken: 'refresh-secret',
      clientSecret: 'client-secret',
      client_secret: 'snake-client',
      sessionToken: 'session-secret',
      bearerToken: 'bearer-secret',
      walletPrivateKey: '0xwallet',
      authToken: 'auth-secret',
      plaidAccessToken: 'plaid-secret',
      'x-api-key': 'header-key',
      api_secret: 'api-secret-value',
      inputToken: 'SOL',
      tokenMint: 'So11111111111111111111111111111111111111112',
      tokenAddress: '0xabc',
      chain: 'solana',
    });

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    expect(payload.context).toEqual({
      accessToken: '[REDACTED]',
      access_token: '[REDACTED]',
      refreshToken: '[REDACTED]',
      clientSecret: '[REDACTED]',
      client_secret: '[REDACTED]',
      sessionToken: '[REDACTED]',
      bearerToken: '[REDACTED]',
      walletPrivateKey: '[REDACTED]',
      authToken: '[REDACTED]',
      plaidAccessToken: '[REDACTED]',
      'x-api-key': '[REDACTED]',
      api_secret: '[REDACTED]',
      inputToken: 'SOL',
      tokenMint: 'So11111111111111111111111111111111111111112',
      tokenAddress: '0xabc',
      chain: 'solana',
    });
  });

  it('redacts the private members of a JSON web key in context and keeps its public members and a d field outside a key', () => {
    const write = vi.fn<(level: LogLevel, payload: string) => void>();
    const secret = randomBytes(32).toString('base64url');
    new ConsoleLogger({}, { write }).warn('signing key refused', {
      jwk: { kty: 'EC', crv: 'P-256', x: 'public-x', y: 'public-y', d: secret },
      point: { d: 'distance' },
    });

    expect(parsePayload(write.mock.calls[0]![1]).context).toEqual({
      jwk: { kty: 'EC', crv: 'P-256', x: 'public-x', y: 'public-y', d: '[REDACTED]' },
      point: { d: 'distance' },
    });
  });

  it('redacts account and routing numbers in context fields and in key=value message text', () => {
    const write = vi.fn<(level: LogLevel, payload: string) => void>();
    new ConsoleLogger({}, { write }).info(
      'payout account_number=000123456789 routingNumber: 021000021',
      {
        accountNumber: '000123456789',
        bank: { routing_number: '021000021' },
        accountId: 'acct-label',
      },
    );

    expect(parsePayload(write.mock.calls[0]![1])).toMatchObject({
      msg: 'payout account_number=[REDACTED] routingNumber: [REDACTED]',
      context: {
        accountNumber: '[REDACTED]',
        bank: { routing_number: '[REDACTED]' },
        accountId: 'acct-label',
      },
    });
  });

  it('should redact Solana private keys embedded in the message body', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();
    const fakeSolanaKey =
      '5KQwrPbZdKzRhkwRxQsk4GS4Y6UjPfVNAFKNZ1e1kKRV4HrYbPE2mLnHZPvbXd1jZbmngrp4qP56wvGzXhLNoLy';

    logger.info(`loaded wallet key ${fakeSolanaKey} for signing`);

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    expect(payload.msg).toBe('loaded wallet key [REDACTED] for signing');
    expect(String(payload.msg)).not.toContain(fakeSolanaKey);
  });

  it('should redact EVM private keys embedded in the message body', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();
    const fakeEvmKey = '0x4c0883a69102937d6231471b5dbb6204fe512961708279f21df4a96c6d3903fb';

    logger.error(`signing failed with key=${fakeEvmKey}`);

    const payload = parsePayload(errorSpy.mock.calls[0]![0]);
    expect(payload.msg).toBe('signing failed with key=[REDACTED]');
    expect(String(payload.msg)).not.toContain(fakeEvmKey);
  });

  it('should leave ordinary message text unchanged', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    logger.info('swap started for USDC on solana-mainnet');

    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    expect(payload.msg).toBe('swap started for USDC on solana-mainnet');
  });

  it('should emit a fallback line when context has a circular reference', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();
    const circular: Record<string, unknown> = { label: 'loop' };
    circular.self = circular;

    expect(() => logger.info('circular context', circular)).not.toThrow();
    expect(infoSpy).toHaveBeenCalledTimes(1);
    const payload = parsePayload(infoSpy.mock.calls[0]![0]);
    expect(payload.level).toBe('info');
    expect(payload.msg).toBe('circular context');
    expect(payload.context).toEqual({ serializationFailed: true });
  });

  it('should emit a fallback line when context contains BigInt', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const logger = new ConsoleLogger();

    expect(() => logger.warn('bigint context', { amount: 1n })).not.toThrow();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const payload = parsePayload(warnSpy.mock.calls[0]![0]);
    expect(payload.level).toBe('warn');
    expect(payload.msg).toBe('bigint context');
    expect(payload.context).toEqual({ serializationFailed: true });
  });
});

describe('ConsoleLogger path placeholders', () => {
  const placeholders = [
    { prefix: '/home/ada', placeholder: '<home>' },
    { prefix: '/home/ada/.local/state/stendar', placeholder: '<state>' },
    { prefix: '/home/ada/Library/Application%20Support/Stendar', placeholder: '<config>' },
  ];

  const logged = (msg: string, context?: Record<string, unknown>) => {
    const write = vi.fn<(level: LogLevel, payload: string) => void>();
    new ConsoleLogger({}, { write, pathPlaceholders: placeholders }).error(msg, context);
    return parsePayload(write.mock.calls[0]![1]);
  };

  it('replaces the longest matching directory prefix in the message with its placeholder', () => {
    expect(logged('runtime ready /home/ada/.local/state/stendar/ipc/runtime.sock').msg).toBe(
      'runtime ready <state>/ipc/runtime.sock',
    );
  });

  it('replaces directory prefixes in stack frames, including file URL frames with encoded characters', () => {
    const stack = [
      'Error: failed',
      '    at open (file:///home/ada/Library/Application%20Support/Stendar/lib/open.js:4:2)',
      '    at main (/home/ada/.local/state/stendar/lib/main.js:9:1)',
      '    at node:internal/main/run_main_module:33:47',
    ].join('\n');

    expect(logged('daemon failed', { stack }).context).toEqual({
      stack: [
        'Error: failed',
        '    at open (file://<config>/lib/open.js:4:2)',
        '    at main (<state>/lib/main.js:9:1)',
        '    at node:internal/main/run_main_module:33:47',
      ].join('\n'),
    });
  });

  it('replaces a prefix inside nested context values and error stacks', () => {
    const error = new Error('open failed');
    error.stack = 'Error: open failed\n    at read (/home/ada/project/read.js:1:1)';

    expect(
      logged('nested', { files: ['/home/ada/notes.txt'], cause: error }).context,
    ).toMatchObject({
      files: ['<home>/notes.txt'],
      cause: { stack: 'Error: open failed\n    at read (<home>/project/read.js:1:1)' },
    });
  });

  it('leaves a sibling directory that only shares the prefix text and a path that merely contains the prefix unchanged', () => {
    expect(logged('kept /home/adam/file and /mnt/home/ada/file and /home/ada-old/x').msg).toBe(
      'kept /home/adam/file and /mnt/home/ada/file and /home/ada-old/x',
    );
  });

  it('replaces the prefix itself when it ends the text or a quoted value', () => {
    expect(logged("cwd /home/ada and '/home/ada/.local/state/stendar'").msg).toBe(
      "cwd <home> and '<state>'",
    );
  });

  it('replaces directory prefixes in context keys', () => {
    expect(
      logged('opened', {
        sizes: { '/home/ada/.local/state/stendar/runtime.db': 4096, '/home/ada/notes.txt': 12 },
      }).context,
    ).toEqual({ sizes: { '<state>/runtime.db': 4096, '<home>/notes.txt': 12 } });
  });

  it('replaces secrets in context keys and keeps every entry whose keys redact alike, numbering the later ones', () => {
    const secretKeys = [
      `0x${randomBytes(32).toString('hex')}`,
      `0x${randomBytes(32).toString('hex')}`,
    ];

    expect(
      logged('opened', {
        holders: { [secretKeys[0]!]: 'first', [secretKeys[1]!]: 'second' },
      }).context,
    ).toEqual({ holders: { '[REDACTED]': 'first', '[REDACTED] (2)': 'second' } });
  });

  it('numbers twenty thousand context keys that redact alike in time that stays near their count', () => {
    const holders = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, index) => [
        `0x${index.toString(16).padStart(64, '0')}`,
        index,
      ]),
    );
    const startedAt = performance.now();

    const { context } = logged('opened', holders);
    const elapsedMilliseconds = performance.now() - startedAt;

    expect({ context, elapsedUnderFiveSeconds: elapsedMilliseconds < 5_000 }).toMatchObject({
      context: { '[REDACTED]': 0, '[REDACTED] (20000)': 19_999 },
      elapsedUnderFiveSeconds: true,
    });
  }, 120_000);
});

describe('logRedactor on Windows and file URL spellings of a directory', () => {
  const redactor = logRedactor([
    { prefix: 'C:\\Users\\Ada Lovelace', placeholder: '<home>' },
    { prefix: 'C:\\Users\\Ada Lovelace\\AppData\\Local\\Stendar', placeholder: '<state>' },
    { prefix: '/home/ada/Application Support', placeholder: '<config>' },
  ]);

  it.each([
    ['its own spelling', 'open C:\\Users\\Ada Lovelace\\notes.txt', 'open <home>\\notes.txt'],
    ['forward slashes', 'open C:/Users/Ada Lovelace/notes.txt', 'open <home>/notes.txt'],
    [
      'a file URL',
      'at file:///C:/Users/Ada%20Lovelace/AppData/Local/Stendar/lib/main.js:9:1',
      'at file://<state>/lib/main.js:9:1',
    ],
    [
      'another case',
      'open c:\\users\\ada lovelace\\appdata\\local\\stendar\\runtime.db',
      'open <state>\\runtime.db',
    ],
    [
      'escaped backslashes',
      "{ path: 'C:\\\\Users\\\\Ada Lovelace\\\\x' }",
      "{ path: '<home>\\\\x' }",
    ],
    [
      'the file URL of a POSIX directory with a space',
      'at file:///home/ada/Application%20Support/x.js',
      'at file://<config>/x.js',
    ],
  ])('replaces the directory written in %s with its placeholder', (_form, text, expected) => {
    expect(redactor.text(text)).toBe(expected);
  });

  it('leaves a sibling directory, another drive and a POSIX directory in another case unchanged', () => {
    const text =
      'kept C:\\Users\\Ada Lovelace2\\x D:\\Users\\Ada Lovelace\\x /HOME/ADA/Application Support';

    expect(redactor.text(text)).toBe(text);
  });
});

describe('logRedactor on other spellings of the same directory', () => {
  const composed = '/home/zo\u00eb';
  const decomposed = '/home/zoe\u0308';
  const homeAt = (prefix: string) => logRedactor([{ prefix, placeholder: '<home>' }]);

  it.each([
    ['decomposed letters', composed, `open ${decomposed}/x`, 'open <home>/x'],
    ['composed letters', decomposed, `open ${composed}/x`, 'open <home>/x'],
    [
      'percent-encoded decomposed letters',
      composed,
      `at file://${encodeURI(decomposed)}/x`,
      'at file://<home>/x',
    ],
    [
      'a file URL that names the local host',
      composed,
      `at file://localhost${encodeURI(composed)}/x`,
      'at file://localhost<home>/x',
    ],
    [
      'a file URL that names the local host in decomposed letters',
      composed,
      `at file://localhost${encodeURI(decomposed)}/x`,
      'at file://localhost<home>/x',
    ],
    [
      'a file URL that names the local host in capitals',
      composed,
      `at file://LocalHost${composed}/x`,
      'at file://LocalHost<home>/x',
    ],
    [
      'composed and decomposed letters at once',
      '/Users/\u00c5sa/\u00e9t\u00e9',
      'open /Users/\u00c5sa/e\u0301t\u00e9/x',
      'open <home>/x',
    ],
    [
      'marks in the order of the other form',
      '/home/\u00e5\u0327',
      'open /home/a\u0327\u030a/x',
      'open <home>/x',
    ],
    [
      'the spelling it was given, which is neither form',
      '/home/a\u030a\u0327',
      'open /home/a\u030a\u0327/x',
      'open <home>/x',
    ],
    [
      'a Hangul syllable given partly composed',
      '/home/\ud558\u11ab',
      'open /home/\ud558\u11ab/\ud55c/x',
      'open <home>/\ud55c/x',
    ],
    [
      'a Windows file URL that names the local host',
      'C:\\Users\\Zo\u00eb',
      'at file://localhost/c:/users/zoe\u0308/x',
      'at file://localhost<home>/x',
    ],
  ])('replaces a directory written in %s with its placeholder', (_form, prefix, text, expected) => {
    expect(homeAt(prefix).text(text)).toBe(expected);
  });

  it.each([
    [
      'an assignment before a directory with a space',
      '/Users/Ada Lovelace',
      'env PWD=/Users/Ada Lovelace/p',
      'env PWD=<home>/p',
    ],
    [
      'a combining mark before the directory',
      '/home/ada',
      'cafe\u0301/home/ada/x',
      'cafe\u0301<home>/x',
    ],
  ])('still replaces a directory next to %s', (_form, prefix, text, expected) => {
    expect(homeAt(prefix).text(text)).toBe(expected);
  });

  it.each([
    ['decomposed letters in both', `open ${decomposed}/e\u0301tat/x`],
    ['composed letters above decomposed ones', `open ${composed}/e\u0301tat/x`],
    ['decomposed letters above composed ones', `open ${decomposed}/\u00e9tat/x`],
  ])('names the innermost directory when the text writes %s', (_form, text) => {
    const nested = [
      { prefix: decomposed, placeholder: '<home>' },
      { prefix: `${composed}/\u00e9tat`, placeholder: '<state>' },
    ];

    expect(logRedactor(nested).text(text)).toBe('open <state>/x');
  });

  it.each([
    [
      'reordered marks, below the local host',
      'at file://LocalHost/home/a\u0327\u030a/e\u0301tat/x',
      'at file://LocalHost<state>/x',
    ],
    [
      'percent-encoded reordered marks, below the local host',
      'at file://localhost/home/a%CC%A7%CC%8A/%C3%A9tat/x',
      'at file://localhost<state>/x',
    ],
    [
      'reordered marks above a sibling of the inner directory',
      'open /home/a\u0327\u030a/e\u0301tats/x',
      'open <home>/e\u0301tats/x',
    ],
    [
      'reordered marks, below a server on this computer',
      'at http://localhost:5173/home/a\u0327\u030a/e\u0301tat/x',
      'at http://localhost:5173<state>/x',
    ],
  ])('names the innermost directory in %s', (_form, text, expected) => {
    const nested = [
      { prefix: '/home/\u00e5\u0327', placeholder: '<home>' },
      { prefix: '/home/a\u030a\u0327/\u00e9tat', placeholder: '<state>' },
    ];

    expect(logRedactor(nested).text(text)).toBe(expected);
  });

  it('names the innermost directory when only the outer one was given in the spelling of the text', () => {
    const outer = '/home/a\u030a\u0327';
    const nested = [
      { prefix: outer, placeholder: '<home>' },
      { prefix: `${outer.normalize('NFC')}/state`, placeholder: '<state>' },
    ];

    expect(logRedactor(nested).text(`open ${outer}/state/x`)).toBe('open <state>/x');
  });

  it('replaces a deep accented directory in time that stays near the length of the text', () => {
    const deep = `/home${'/a\u030a\u0327\u00e9'.repeat(200)}`;
    const text = `${deep}x `.repeat(200);
    const startedAt = performance.now();

    expect(homeAt(deep).text(text)).toBe(text);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it.each([
    ['a longer decomposed name', `kept ${decomposed}s/x`],
    ['the directory without its accent', 'kept /home/zoe/x'],
    ['a host that only ends in the local host name', `kept file://notlocalhost${composed}/x`],
    ['a remote host', `kept https://example.com${composed}/x`],
    ['the directory name with one more mark', `kept ${composed}\u0301/x`],
  ])('leaves %s unchanged', (_form, text) => {
    expect(homeAt(composed).text(text)).toBe(text);
  });
});

describe('logRedactor on a path the text spells in its own way', () => {
  const windows = [
    { prefix: 'C:\\Users\\Zo\u00eb', placeholder: '<home>' },
    { prefix: 'C:\\Users\\Zo\u00eb\\\u00e9tat', placeholder: '<state>' },
  ];
  const share = [{ prefix: '\\\\files\\people\\Zo\u00eb', placeholder: '<home>' }];
  const posix = [
    { prefix: '/home/zo\u00eb', placeholder: '<home>' },
    { prefix: '/home/zo\u00eb/50%20 off', placeholder: '<state>' },
  ];

  it.each([
    [windows, 'at file:///c:/users/ZO%C3%8B/%C3%89tat/x', 'at file://<state>/x'],
    [windows, 'at file:///C%3A/%55sers/Zoe%CC%88/x', 'at file://<home>/x'],
    [windows, 'at http://127.0.0.1:80/C:/Users/Zo\u00eb/x', 'at http://127.0.0.1:80<home>/x'],
    [windows, 'at http://[::1]/C:/Users/Zo\u00eb/x', 'at http://[::1]<home>/x'],
    [windows, 'at https://example.com/C:/Users/Zo\u00eb/x', undefined],
    [windows, 'at file://example.com/C:/Users/Zo\u00eb/x', undefined],
    [
      windows,
      'at https://example.com/a?b=C:/Users/Zo\u00eb/x',
      'at https://example.com/a?b=<home>/x',
    ],
    [windows, 'at file://C:/Users/Zo\u00eb/x', 'at file:/<home>/x'],
    [windows, 'at file://localhost,C:/Users/Zo\u00eb/x', 'at file://localhost,<home>/x'],
    [posix, 'at https://example.com//home/zo\u00eb/x', 'at https://example.com/<home>/x'],
    [share, 'at file://files/people/zo%C3%AB/x', 'at file:<home>/x'],
    [share, 'open \\\\FILES\\people\\zoe\u0308\\x', 'open <home>\\x'],
    [share, 'at https://files/people/Zo\u00eb/x', undefined],
    [posix, 'at file:///home/%7Ao%C3%AB/x', 'at file://<home>/x'],
    [posix, 'at file:///home/zo%C3%AB/50%2520%20off/x', 'at file://<state>/x'],
    [posix, 'open /home/zo\u00eb/50%20 off/x', 'open <state>/x'],
    [posix, 'open /home/zo\u00eb/50%20%20off/x', 'open <state>/x'],
    [
      posix,
      'at https://example.com/a?b=%2Fhome%2Fzo%C3%AB%2Fx',
      'at https://example.com/a?b=<home>%2Fx',
    ],
    [posix, 'open /home/zo\u00eb/%FF%C3/x', 'open <home>/%FF%C3/x'],
    [posix, 'at file:///home/zo%EB/x', undefined],
    [posix, 'at file:///home/zo%C3%AB%20two/x', undefined],
    [posix, 'at file:///home/zo%C3%AB%CC%81/x', undefined],
    [posix, 'at file:///home/ZO%C3%AB/x', undefined],
  ])(
    'replaces only whole characters of a known directory, case %#',
    (folders, text, expected = text) => {
      expect(logRedactor(folders).text(text)).toBe(expected);
    },
  );

  it.each([
    ['i', 'I', true],
    ['\u0130', 'i\u0307', true],
    ['\u0131', '\u0131', true],
    ['\u0131', 'i', false],
    ['\u0131', 'I', false],
    ['\u0130', 'i', false],
    ['\u03a3', '\u03c2', true],
    ['\u00df', 'ss', false],
  ])('takes %s for %s in a Windows path: %s', (given, written, same) => {
    const text = `open C:\\Users\\${written}\\x`;

    expect(logRedactor([{ prefix: `C:\\Users\\${given}`, placeholder: '<home>' }]).text(text)).toBe(
      same ? 'open <home>\\x' : text,
    );
  });

  it('gives the most specific Windows directory its placeholder when the outer one repeats separators', () => {
    const nested = [
      { prefix: 'C:\\Users\\Ada\\s', placeholder: '<state>' },
      { prefix: 'C:\\\\\\\\Users\\\\\\\\Ada', placeholder: '<home>' },
    ];

    expect(logRedactor(nested).text('open C:\\Users\\Ada\\s\\x')).toBe('open <state>\\x');
  });
});

describe('logRedactor on generated spellings with a known answer', () => {
  const runs = { seeded: 2_000, random: 2_000 };
  const assertProperty = <Values>(property: fc.IProperty<Values>): void => {
    fc.assert(property, propertyRunParameters(process.env[SEED_SETTING], runs));
  };

  interface Letter {
    readonly lower: readonly [string, ...string[]];
    readonly upper: readonly [string, ...string[]];
  }

  const letters: readonly Letter[] = [
    { lower: ['a'], upper: ['A'] },
    { lower: ['z'], upper: ['Z'] },
    { lower: ['7'], upper: ['7'] },
    { lower: [' '], upper: [' '] },
    { lower: ['%20'], upper: ['%20'] },
    { lower: ['\u00eb', 'e\u0308'], upper: ['\u00cb', 'E\u0308'] },
    { lower: ['\u00e5', 'a\u030a'], upper: ['\u00c5', 'A\u030a', '\u212b'] },
    {
      lower: ['\u1ead', '\u1ea1\u0302', '\u00e2\u0323', 'a\u0323\u0302', 'a\u0302\u0323'],
      upper: ['\u1eac', '\u1ea0\u0302', '\u00c2\u0323', 'A\u0323\u0302', 'A\u0302\u0323'],
    },
    { lower: ['\ud55c', '\ud558\u11ab', '\u1112\u1161\u11ab'], upper: ['\ud55c'] },
    { lower: ['\u{1f600}'], upper: ['\u{1f600}'] },
    { lower: ['\u0131'], upper: ['\u0131'] },
  ];

  const everyByte = (text: string): string =>
    [...Buffer.from(text)].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('');

  interface Platform {
    readonly root: string;
    readonly plainRoots: readonly string[];
    readonly urlRoot: string;
    readonly separators: readonly string[];
    readonly ignoresCase: boolean;
    readonly thisComputer: readonly string[];
    readonly elsewhere: readonly string[];
  }

  const servers = [
    'file://LocalHost',
    'http://localhost:5173',
    'https://127.0.0.1',
    'v+x://[::1]:80',
  ];
  const remote = ['https://example.com', 'FILE://example.com', 'http://localhost.example:80'];
  const platforms: readonly Platform[] = [
    {
      root: '/home',
      plainRoots: ['/home', '//home'],
      urlRoot: '/home',
      separators: ['/', '//', '%2F'],
      ignoresCase: false,
      thisComputer: ['file://', ...servers],
      elsewhere: remote,
    },
    {
      root: 'C:\\Users',
      plainRoots: ['C:\\Users', 'c:/USERS', 'C:\\\\users'],
      urlRoot: '/c:/Users',
      separators: ['\\', '/', '\\\\', '%5C', '%2f'],
      ignoresCase: true,
      thisComputer: ['file://', ...servers],
      elsewhere: remote,
    },
    {
      root: '\\\\files\\people',
      plainRoots: ['\\\\Files\\people', '//files/PEOPLE', '\\\\\\\\files\\\\people'],
      urlRoot: '//files/people',
      separators: ['\\', '/', '\\\\', '%5C', '%2f'],
      ignoresCase: true,
      thisComputer: ['file:', 'file://', ...servers],
      elsewhere: ['https:', 'http:'],
    },
  ];

  const names = fc.array(fc.array(fc.constantFrom(...letters), { minLength: 1, maxLength: 4 }), {
    minLength: 1,
    maxLength: 4,
  });

  it('replaces the innermost known directory whole, and leaves siblings and other hosts as written', () => {
    assertProperty(
      fc.property(
        fc.constantFrom(...platforms),
        names,
        fc.nat(),
        fc.constantFrom('inside', 'sibling', 'other case', 'elsewhere'),
        fc.gen(),
        (platform, path, cut, kind, pick) => {
          const oneOf = <Value>(...values: readonly Value[]): Value =>
            pick(fc.constantFrom<Value[]>, ...values);
          const given = (name: readonly Letter[]): string =>
            name.map(({ lower }) => oneOf(...lower)).join('');
          const written = (name: readonly Letter[], isUpper: () => boolean): string =>
            name
              .map(({ lower, upper }) => {
                const spelling = isUpper() ? oneOf(...upper) : oneOf(...lower);
                return oneOf(String, String, encodeURIComponent, everyByte)(spelling);
              })
              .join('');
          const directory = (depth: number): string =>
            [platform.root, ...path.slice(0, depth).map(given)].join(
              platform.ignoresCase ? '\\' : '/',
            );
          const homeDepth = 1 + (cut % path.length);
          const folders = [
            { prefix: directory(homeDepth), placeholder: '<home>' },
            { prefix: directory(path.length), placeholder: '<state>' },
          ];
          const isListedInnermostFirst = homeDepth < path.length && oneOf(true, false);
          const redactor = logRedactor(isListedInnermostFirst ? folders.toReversed() : folders);

          const isPlain = kind !== 'elsewhere' && oneOf(true, false);
          const lead = isPlain
            ? oneOf('open ', '"', '(', 'PWD=', '\n')
            : oneOf(...(kind === 'elsewhere' ? platform.elsewhere : platform.thisComputer));
          const root = isPlain ? oneOf(...platform.plainRoots) : platform.urlRoot;
          const parts = path.map((name, index) => {
            const isOtherCase = kind === 'other case' && index === path.length - 1;
            const isUpper = (): boolean =>
              isOtherCase || (platform.ignoresCase && oneOf(true, false));
            return oneOf(...platform.separators) + written(name, isUpper);
          });
          const tail =
            kind === 'sibling'
              ? oneOf('s', '2', '-old', '.bak', '\u0301', '%CC%81', '%20x', '%C3%AB')
              : oneOf('', `${oneOf(...platform.separators)}x`, ' and', '"', ')', ':3:4');
          const text = `${lead}${root}${parts.join('')}${tail}`;

          const hasOtherCase =
            kind === 'other case' &&
            !platform.ignoresCase &&
            path.at(-1)!.some(({ lower, upper }) => lower[0] !== upper[0]);
          const reached = kind === 'sibling' || hasOtherCase ? path.length - 1 : path.length;
          const hidden =
            kind === 'elsewhere' || reached < homeDepth
              ? undefined
              : reached === path.length
                ? { placeholder: '<state>', depth: path.length }
                : { placeholder: '<home>', depth: homeDepth };
          const expected =
            hidden === undefined
              ? text
              : `${lead}${hidden.placeholder}${parts.slice(hidden.depth).join('')}${tail}`;

          expect(redactor.text(text)).toBe(expected);
        },
      ),
    );
  });

  it('replaces the directory in the file URL that Node writes for it', () => {
    assertProperty(
      fc.property(fc.constantFrom(...platforms), names, ({ root, ignoresCase }, path) => {
        const separator = ignoresCase ? '\\' : '/';
        const prefix = [
          root,
          ...path.map((name) => name.map(({ lower }) => lower[0]).join('')),
        ].join(separator);
        const { href } = pathToFileURL(`${prefix}${separator}x`, { windows: ignoresCase });

        expect(logRedactor([{ prefix, placeholder: '<home>' }]).text(`at ${href}`)).toBe(
          root.startsWith('\\\\') ? 'at file:<home>/x' : 'at file://<home>/x',
        );
      }),
    );
  });
});

describe('logRedactor on long text', () => {
  const folders = [
    { prefix: `/home${'/a\u030a\u0327\u00e9'.repeat(40)}`, placeholder: '<home>' },
    { prefix: `C:\\Users${'\\Zo\u00eb 50%25'.repeat(40)}`, placeholder: '<home>' },
    { prefix: '\\\\files\\people\\ada', placeholder: '<share>' },
  ];
  const nearMiss = folders.map(({ prefix }) => prefix.replaceAll('\\', '/'));

  it.each([
    ['escaped percent signs', '%25'],
    ['escaped percent signs that decode again', '%252525'],
    ['bytes that do not decode', '%FF%C3'],
    ['slashes', '/'],
    ['encoded slashes', '%2F'],
    ['backslashes', '\\'],
    ['mixed separators', '\\/'],
    ['accent marks', '\u0301'],
    ['encoded accent marks', '%CC%81'],
    ['address starts', 'file://'],
    ['deep POSIX directories that end in a longer name', `${nearMiss[0]}x `],
    ['deep Windows directories that end in a longer name', `${nearMiss[1]}x `],
    ['deep file URLs that end in a longer name', `file:///${encodeURI(nearMiss[1]!)}x `],
  ])(
    'reads 500,000 characters of %s in under five seconds',
    (_form, unit) => {
      const redactor = logRedactor(folders);
      const text = unit.repeat(Math.ceil(500_000 / unit.length));
      const startedAt = performance.now();

      redactor.text(text);

      expect(performance.now() - startedAt).toBeLessThan(5_000);
    },
    60_000,
  );
});

describe('logRedactor', () => {
  const placeholders = [{ prefix: '/home/ada', placeholder: '<home>' }];

  it('redacts a line read back from a log with the same result the ConsoleLogger wrote for it', () => {
    const write = vi.fn<(level: LogLevel, payload: string) => void>();
    const context = {
      apiKey: 'binding-secret',
      file: '/home/ada/notes.txt',
      nested: { value: `0x${'cd'.repeat(32)}` },
    };
    new ConsoleLogger({}, { write, pathPlaceholders: placeholders }).warn(
      'read /home/ada/notes.txt token=abc123',
      context,
    );
    const written = parsePayload(write.mock.calls[0]![1]);
    const redactor = logRedactor(placeholders);

    expect(redactor.value(context)).toEqual(written.context);
    expect(redactor.text('read /home/ada/notes.txt token=abc123')).toBe(written.msg);
  });

  it('redacts key-shaped values and directory prefixes in raw text that no logger wrote', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEv\n-----END PRIVATE KEY-----';

    expect(logRedactor(placeholders).text(`crash at /home/ada/x.js ${pem}`)).toBe(
      'crash at <home>/x.js [REDACTED]',
    );
  });
});
