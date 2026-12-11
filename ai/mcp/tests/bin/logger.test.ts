import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { describeError } from '../../src/programs/logger.js';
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

describe('describeError', () => {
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
