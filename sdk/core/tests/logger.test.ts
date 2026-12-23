import { randomBytes } from 'node:crypto';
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

describe('logRedactor on two Unicode forms of the same directory', () => {
  const composed = '/home/zo\u00eb';
  const decomposed = '/home/zoe\u0308';
  const inNeitherForm = '/home/a\u030a\u0327';
  const replaced = (prefix: string, text: string) =>
    logRedactor([{ prefix, placeholder: '<home>' }]).text(text);

  it.each([
    ['decomposed letters', composed, `open ${decomposed}/x`, 'open <home>/x'],
    ['composed letters', decomposed, `open ${composed}/x`, 'open <home>/x'],
    ['marks in another order', inNeitherForm, 'open /home/a\u0327\u030a/x', 'open <home>/x'],
    [
      'a composed syllable where it was given one composed only in part',
      '/home/\ud558\u11ab',
      'open /home/\ud55c/x',
      'open <home>/x',
    ],
    [
      'encoded decomposed letters',
      composed,
      `at file://${encodeURI(decomposed)}/x`,
      'at file://<home>/x',
    ],
    [
      'encoded composed letters',
      decomposed,
      `at file://${encodeURI(composed)}/x`,
      'at file://<home>/x',
    ],
    [
      'the encoded letters it was given, in neither form',
      inNeitherForm,
      `at file://${encodeURI(inNeitherForm)}/x`,
      'at file://<home>/x',
    ],
    [
      'an encoded name that itself looks encoded',
      '/home/50%20 o\u0308ff',
      'at file:///home/50%2520%20%C3%B6ff/x',
      'at file://<home>/x',
    ],
    [
      'an encoded mark after a plain bracket',
      '/home/(\u0301',
      `at file://${encodeURI('/home/(\u0301')}/x`,
      'at file://<home>/x',
    ],
    [
      'decomposed letters in another case on Windows',
      'C:\\Users\\Zo\u00eb',
      'open c:\\users\\ZOE\u0308\\x',
      'open <home>\\x',
    ],
    [
      'decomposed letters on a network share',
      '\\\\files\\homes\\zo\u00eb',
      'open \\\\files\\homes\\zoe\u0308\\x',
      'open <home>\\x',
    ],
  ])('replaces a directory written in %s', (_form, prefix, text, expected) => {
    expect(replaced(prefix, text)).toBe(expected);
  });

  it.each([
    ['', composed, '/x'],
    ['', encodeURI(decomposed), '/x'],
    ['/', 'C:/Users/Zoe\u0308', '/x'],
  ])('replaces a directory in a file URL that names localhost, case %#', (root, written, tail) => {
    const redactor = logRedactor([
      { prefix: composed, placeholder: '<home>' },
      { prefix: 'C:\\Users\\Zo\u00eb', placeholder: '<home>' },
    ]);

    expect(redactor.text(`at file://localhost${root}${written}${tail}`)).toBe(
      'at file://localhost<home>/x',
    );
    expect(redactor.text(`FILE://LocalHost${root}${written}`)).toBe('FILE://LocalHost<home>');
  });

  it.each([
    ['a host that ends in localhost', `at file://notlocalhost${composed}/x`],
    ['a host that starts with localhost', `at file://localhost.example${composed}/x`],
    ['a host name that goes on into a drive letter', 'at file://localhostC:/Users/Zo\u00eb/x'],
    ['a scheme that only ends in file', `at xfile://localhost${composed}/x`],
    ['a localhost with no scheme', `at localhost${composed}/x`],
    ['another host', `at https://example.com${composed}/x`],
    ['a longer name', `open ${composed}s/x`],
    ['the name without its accent', 'open /home/zoe/x'],
  ])('leaves a path unchanged after or in %s', (_form, text) => {
    const directories = [
      { prefix: composed, placeholder: '<home>' },
      { prefix: 'C:\\Users\\Zo\u00eb', placeholder: '<home>' },
    ];

    expect(logRedactor(directories).text(text)).toBe(text);
  });

  it.each([
    ['the outer directory composed', composed, `${decomposed}/e\u0301tat`],
    ['the inner directory composed', decomposed, `${composed}/\u00e9tat`],
    ['an outer directory longer than the inner one', `/home/${'e\u0308'.repeat(9)}`, undefined],
  ])('names the innermost directory in either listing order with %s', (_form, outer, given) => {
    const inner = given ?? `${outer.normalize('NFC')}/s`;
    const nested = [
      { prefix: outer, placeholder: '<home>' },
      { prefix: inner, placeholder: '<state>' },
    ];

    for (const directories of [nested, nested.toReversed()]) {
      const redactor = logRedactor(directories);

      expect(redactor.text(`open ${inner.normalize('NFD')}/x`)).toBe('open <state>/x');
      expect(redactor.text(`open ${inner.normalize('NFC')}/x`)).toBe('open <state>/x');
      expect(redactor.text(`open ${outer.normalize('NFD')}/other`)).toBe('open <home>/other');
    }
  });

  it.each([
    ['an accent mark', '/home/zoe', composed, decomposed],
    ['a second word', '/home/ada', '/home/ada lovelace', '/home/ada%20lovelace'],
  ])('tells directories apart whose names differ by %s', (_form, shorter, longer, written) => {
    const directories = [
      { prefix: shorter, placeholder: '<other>' },
      { prefix: longer, placeholder: '<home>' },
    ];

    for (const listed of [directories, directories.toReversed()]) {
      expect(logRedactor(listed).text(`open ${written}/x ${shorter}/x ${longer}/x`)).toBe(
        'open <home>/x <other>/x <home>/x',
      );
    }
  });

  it('gives a nested Windows directory its placeholder when the outer one repeats separators', () => {
    const directories = [
      { prefix: 'C:\\\\Users\\\\Ada', placeholder: '<home>' },
      { prefix: 'C:\\Users\\Ada\\s', placeholder: '<state>' },
    ];

    for (const listed of [directories, directories.toReversed()]) {
      expect(logRedactor(listed).text('open C:\\Users\\Ada\\s\\x')).toBe('open <state>\\x');
    }
  });

  it('writes the rest of the text exactly as it was', () => {
    expect(replaced(composed, `cafe\u0301 caf\u00e9 \ufa19 %CC%81 ${decomposed}/e\u0301`)).toBe(
      'cafe\u0301 caf\u00e9 \ufa19 %CC%81 <home>/e\u0301',
    );
  });

  it('replaces a directory next to an accent mark that belongs to no letter of its name', () => {
    expect(replaced('/home/ada', 'cafe\u0301/home/ada/x')).toBe('cafe\u0301<home>/x');
    expect(replaced('/home/ada', 'open /home/ada\u0301/x')).toBe('open <home>\u0301/x');
  });

  it('replaces a deep directory in long text in time that stays near the length of the text', () => {
    const deep = `/home${'/zoe\u0308'.repeat(600)}`;
    const nearMiss = `${deep}x file://${encodeURI(deep)}x `.repeat(40);
    const startedAt = performance.now();

    expect(replaced(deep, `${nearMiss}${deep}`)).toBe(`${nearMiss}<home>`);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });
});

describe('logRedactor on spellings of a directory that it does not cover', () => {
  const directories = [
    { prefix: '/home/zo\u00eb', placeholder: '<home>' },
    { prefix: 'C:\\Users\\Zo\u00eb', placeholder: '<home>' },
    { prefix: '/home/\u00e5\u0327', placeholder: '<home>' },
    { prefix: '/home/\u00e9t\u00e9', placeholder: '<home>' },
  ];

  it.each([
    ['a server on this computer', 'at http://localhost:5173/home/zo\u00eb/x'],
    ['the loopback address', 'at file://127.0.0.1/home/zo\u00eb/x'],
    ['encoded separators', 'at /a?path=%2Fhome%2Fzo%C3%AB%2Fx'],
    ['an encoded plain letter', 'at file:///home/%7Ao%C3%AB/x'],
    ['an encoded capital in a Windows path', 'at file:///C:/Users/ZO%C3%8B/x'],
    ['a scheme that ends in file', 'at git+file://localhost/home/zo\u00eb/x'],
    ['marks in an order that neither form uses', 'open /home/a\u030a\u0327/x'],
    ['both forms in one path', 'open /home/e\u0301t\u00e9/x'],
  ])('leaves the directory as written after or in %s', (_form, text) => {
    expect(logRedactor(directories).text(text)).toBe(text);
  });

  it('gives a nested directory the outer placeholder where the text mixes both forms', () => {
    const nested = [
      { prefix: '/home/zo\u00eb', placeholder: '<home>' },
      { prefix: '/home/zo\u00eb/\u00e9tat', placeholder: '<state>' },
    ];

    expect(logRedactor(nested).text('open /home/zo\u00eb/e\u0301tat/x')).toBe(
      'open <home>/e\u0301tat/x',
    );
  });

  it('leaves a POSIX directory as written where the text continues a Windows one with it', () => {
    expect(logRedactor(directories).text('at C:/Users/Zo\u00eb/home/zo\u00eb/x')).toBe(
      'at <home>/home/zo\u00eb/x',
    );
  });

  it('replaces a Windows directory in the path of another host', () => {
    expect(logRedactor(directories).text('at https://example.com/C:/Users/Zo\u00eb/x')).toBe(
      'at https://example.com/<home>/x',
    );
  });
});

describe('logRedactor on generated spellings with a known answer', () => {
  const letters = [
    ['a'],
    ['7'],
    [' '],
    ['%20'],
    ['('],
    ['\u00eb', 'e\u0308'],
    ['\u1ead', '\u1ea1\u0302', '\u00e2\u0323', 'a\u0323\u0302', 'a\u0302\u0323'],
    ['\ud55c', '\ud558\u11ab', '\u1112\u1161\u11ab'],
    ['\u{1f600}'],
  ] as const;
  const names = fc.array(fc.array(fc.constantFrom(...letters), { minLength: 1, maxLength: 4 }), {
    minLength: 2,
    maxLength: 4,
  });
  const platforms = [
    { root: '/home', separator: '/', urlRoot: '/home' },
    { root: 'C:\\Users', separator: '\\', urlRoot: '/C:/Users' },
  ] as const;

  it('replaces the innermost directory whole in every form of its letters', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...platforms),
        names,
        fc.gen(),
        ({ root, separator, urlRoot }, path, pick) => {
          const oneOf = <Value>(...values: readonly Value[]): Value =>
            pick(fc.constantFrom<Value[]>, ...values);
          const given = path.map((name) => name.map((forms) => oneOf(...forms)).join(''));
          const directory = (parts: readonly string[]): string => [root, ...parts].join(separator);
          const directories = [
            { prefix: directory(given.slice(0, 1)), placeholder: '<home>' },
            { prefix: directory(given), placeholder: '<state>' },
          ];
          const isReversed = oneOf(true, false);
          const redactor = logRedactor(isReversed ? directories.toReversed() : directories);
          const isInner = oneOf(true, false);
          const placeholder = isInner ? '<state>' : '<home>';
          const tail = oneOf('', `${separator}x`, '"', ')', ':3:4');
          const form = oneOf('NFC', 'NFD', 'as given');
          const written = (isInner ? given : given.slice(0, 1)).map((name) =>
            form === 'as given' ? name : name.normalize(form),
          );
          const encoded = [urlRoot, ...written.map((name) => encodeURIComponent(name))].join('/');

          expect(redactor.text(`open ${directory(written)}${tail}`)).toBe(
            `open ${placeholder}${tail}`,
          );
          for (const host of ['file://', 'file://localhost']) {
            expect(redactor.text(`at ${host}${encoded}${tail}`)).toBe(
              `at ${host}${placeholder}${tail}`,
            );
          }
        },
      ),
      propertyRunParameters(process.env[SEED_SETTING], { seeded: 100, random: 500 }),
    );
  });
});

describe('logRedactor on directories that overlap in the text', () => {
  const inEveryOrder = <Item>(items: readonly Item[]): readonly Item[][] =>
    items.length === 0
      ? [[]]
      : items.flatMap((item, at) =>
          inEveryOrder(items.toSpliced(at, 1)).map((others) => [item, ...others]),
        );

  it.each([
    [
      'a deeper directory with spaces and a shorter one named with literal escapes',
      ['/h/a b d/c', '/h/a%20b%20d'],
      'at /h/a%20b%20d/c/x.js',
      'at <0>/x.js',
    ],
    [
      'the same two on Windows',
      ['C:\\h\\a b d\\c', 'C:\\h\\a%20b%20d'],
      'at file:///C:/h/a%20b%20d/c/x.js',
      'at file://<0>/x.js',
    ],
    [
      'a deeper POSIX directory and a network share with a longer name',
      ['/files/a b d/c', '\\\\files\\a%20b%20d'],
      'at file://files/a%20b%20d/c/x.js',
      'at file:/<0>/x.js',
    ],
    [
      'a deeper network share and a POSIX directory with a longer name',
      ['\\\\files\\a b d\\c', '/files/a%20b%20d'],
      'at file://files/a%20b%20d/c/x.js',
      'at file:/<0>/x.js',
    ],
    [
      'a name that is exactly the text and one that the text encodes',
      ['/h/a%20b', '/h/a b'],
      'at /h/a%20b/x.js',
      'at <0>/x.js',
    ],
    [
      'two names of equal length for the same text',
      ['/h/x %20', '/h/x%20 '],
      'at file:///h/x%20%20/y.js',
      'at file://<0>/y.js',
    ],
  ])('covers the most text in every listing order with %s', (_form, prefixes, text, expected) => {
    const directories = prefixes.map((prefix, order) => ({ prefix, placeholder: `<${order}>` }));

    for (const listed of inEveryOrder(directories)) {
      expect(logRedactor(listed).text(text)).toBe(expected);
    }
  });

  it('names a directory that is listed twice by the last placeholder', () => {
    const listed = [
      { prefix: '/home/zo\u00eb', placeholder: '<first>' },
      { prefix: '/home/zoe\u0308', placeholder: '<last>' },
    ];

    expect(logRedactor(listed).text('open /home/zo\u00eb/x')).toBe('open <last>/x');
    expect(logRedactor(listed.toReversed()).text('open /home/zo\u00eb/x')).toBe('open <first>/x');
  });

  const isWindows = (directory: string): boolean => /^(?:[A-Z]:|\\)/u.test(directory);
  const escaped = (character: string): string =>
    [...Buffer.from(character)].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('');

  const endsOf = (name: string, text: string, at: number): readonly number[] => {
    const [character] = name;
    if (character === undefined) return [at];
    const separators = /^\\+/u.exec(name)?.[0];
    if (separators !== undefined) {
      const written = /^(?:\\+|\/)/u.exec(text.slice(at))?.[0];
      return written === undefined
        ? []
        : endsOf(name.slice(separators.length), text, at + written.length);
    }
    const spellings = /[\w.~-]/u.test(character) ? [character] : [character, escaped(character)];
    return spellings
      .filter((spelling) => text.startsWith(spelling, at))
      .flatMap((spelling) => endsOf(name.slice(character.length), text, at + spelling.length));
  };

  const farthestEnd = (directory: string, text: string, at: number): number => {
    const starts = /^[A-Z]:/u.test(directory) && text[at] === '/' ? [at, at + 1] : [at];
    const ends = [directory, directory.normalize('NFC'), directory.normalize('NFD')]
      .flatMap((form) => starts.flatMap((start) => endsOf(form, text, start)))
      .filter((end) => !/^[\p{L}\p{N}._~%+-]/u.test(text.slice(end)));
    return Math.max(at, ...ends);
  };

  const plainlyReplaced = (directories: readonly string[], text: string): string => {
    let written = '';
    let at = 0;
    while (at < text.length) {
      const before = text.slice(0, at);
      const isStart =
        !/[\p{L}\p{N}._~%+-]$/u.test(before) ||
        (/(?:^|[^A-Za-z0-9+.-])file:\/\/localhost$/u.test(before) && text[at] === '/');
      const from = at;
      const end = isStart
        ? Math.max(...directories.map((directory) => farthestEnd(directory, text, from)))
        : at;
      written += end > at ? '<directory>' : text[at];
      at = Math.max(end, at + 1);
    }
    return written;
  };

  it('covers what a plain search of every directory at every position covers', () => {
    const parts = fc.constantFrom('a', 'b', ' ', '%20', '%', '%25', '\u00e9', 'e\u0301');
    const path = fc.array(fc.array(parts, { minLength: 1, maxLength: 3 }), {
      minLength: 1,
      maxLength: 2,
    });
    const styles = fc.constantFrom('/h', '\\\\h', '\\\\\\\\h', 'C:\\h', 'C:\\\\h');
    const depths = fc.constantFrom('', 'a', 'b\\a');

    fc.assert(
      fc.property(path, styles, styles, depths, fc.gen(), (names, style, other, depth, pick) => {
        const oneOf = (...values: readonly string[]): string =>
          pick(fc.constantFrom<string[]>, ...values);
        const inEitherSpelling = (name: string): string =>
          [...name.normalize(oneOf('NFC', 'NFD'))]
            .map((character) =>
              /[\w:\\/]/u.test(character) ? character : oneOf(character, escaped(character)),
            )
            .join('');
        const rootedAt = (root: string, segments: readonly string[]): string =>
          [root, ...segments].join(isWindows(root) ? '\\' : '/');
        const given = names.map((name) => name.join(''));
        const deeper = [...given, ...depth.split('\\').filter(Boolean)];
        const candidates = [
          rootedAt(style, deeper),
          rootedAt(other, given.map(inEitherSpelling)),
          rootedAt(style, given.map(inEitherSpelling)),
        ];
        const prefixes = [
          ...new Map(
            candidates.map((name) => [name.normalize('NFD').replaceAll(/\\+/gu, '\\'), name]),
          ).values(),
        ];
        const text = Array.from({ length: 3 }, () => {
          const written = inEitherSpelling(oneOf(...prefixes));
          return (
            oneOf(' ', '"', 'x', 'file://', 'file:///', 'file://localhost') +
            (oneOf('as named', 'with slashes') === 'as named'
              ? written
              : written.replaceAll(/\\+/gu, '/')) +
            oneOf('', '/a', '\\a', '/%20', ' b', '%20', '"', '/a/b')
          );
        }).join('');
        const listed = prefixes.map((prefix, order) => ({ prefix, placeholder: `<${order}>` }));
        const outputs = inEveryOrder(listed).map((order) => logRedactor(order).text(text));

        expect(new Set(outputs).size).toBe(1);
        expect(outputs[0]!.replaceAll(/<\d>/gu, '<directory>')).toBe(
          plainlyReplaced(prefixes, text),
        );
      }),
      propertyRunParameters(process.env[SEED_SETTING], { seeded: 200, random: 500 }),
    );
  });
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
