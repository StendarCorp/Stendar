import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { describeError } from '../../src/programs/logger.js';
import { isolatedChildEnvironment } from '../../../../tests/isolated-home.js';
import { matching } from '../../../../tests/matchers.js';

const loggerUrl = new URL('../../src/programs/logger.ts', import.meta.url).href;

describe('MCP diagnostic transport', () => {
  it('flushes redacted child logs before fatal exit without writing MCP stdout', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--disable-warning=ExperimentalWarning',
        '--input-type=module',
        '--eval',
        `import { logger } from ${JSON.stringify(loggerUrl)};
       const child = logger.child({ transport: 'stdio', token: 'binding-secret' });
       child.info('Starting MCP');
       child.error('Fatal error: 0x' + 'ab'.repeat(32), {
         nested: { password: 'nested-secret' },
         detail: '.'.repeat(128 * 1024)
       });
       process.exit(1);`,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    const entries: unknown[] = result.stderr
      .trim()
      .split('\n')
      .map((line): unknown => JSON.parse(line));
    expect(entries).toEqual([
      {
        context: { service: 'stendar-mcp', transport: 'stdio', token: '[REDACTED]' },
        level: 'info',
        msg: 'Starting MCP',
        timestamp: matching.any(String),
      },
      {
        context: {
          service: 'stendar-mcp',
          transport: 'stdio',
          token: '[REDACTED]',
          nested: { password: '[REDACTED]' },
          detail: '.'.repeat(128 * 1024),
        },
        level: 'error',
        msg: 'Fatal error: [REDACTED]',
        timestamp: matching.any(String),
      },
    ]);
  });
});

describe('an MCP server that fails to start with an error that has no text', () => {
  it.each(['stdio', 'streamable-http'])('%s logs one line and exits 1', (program) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        '--import',
        fileURLToPath(new URL('../fixtures/errors-without-text.ts', import.meta.url)),
        fileURLToPath(new URL(`../../dist/bin/${program}.js`, import.meta.url)),
        '--credential',
        'kestrel-desk',
      ],
      {
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, HOME: tmpdir() },
        input: '',
        timeout: 10_000,
      },
    );

    expect(stdout).toBe('');
    expect(stderr).toMatch(
      /^\{[^\n]*"msg":"Fatal error: \(an error that cannot be turned into text\)"[^\n]*\}\n$/u,
    );
    expect(status).toBe(1);
  });
});

const withoutText: unknown = Object.create(null);

describe('describeError', () => {
  it.each<[string, unknown]>([
    ['a value with no text', withoutText],
    ['an error whose stack has no text', Object.assign(new Error('x'), { stack: withoutText })],
    [
      'an error whose stack cannot be read',
      Object.defineProperty(new Error('x'), 'stack', {
        get: () => {
          throw new Error('unreadable');
        },
      }),
    ],
  ])('says so for %s, alone and as a cause', (_label, error) => {
    const noText = '(an error that cannot be turned into text)';

    expect(describeError(error)).toBe(noText);
    expect(describeError(new Error('outer', { cause: error }))).toMatch(
      /^Error: outer[\s\S]*\nCaused by: \(an error that cannot be turned into text\)$/u,
    );
  });

  it('prints every cause in the chain', () => {
    const root = new Error('permission denied');
    const outer = new Error('token file unreadable', { cause: root });

    const described = describeError(outer);

    expect(described).toContain('token file unreadable');
    expect(described).toContain('Caused by: Error: permission denied');
    expect(describeError('plain text')).toBe('plain text');
  });

  it('stops at a cause that points back into the chain', () => {
    const looped = new Error('looped');
    looped.cause = new Error('inner', { cause: looped });

    const described = describeError(looped);

    expect(described).toContain('Caused by: Error: inner');
    expect(described).toContain('Caused by: (cause chain stops here)');
  });
});
