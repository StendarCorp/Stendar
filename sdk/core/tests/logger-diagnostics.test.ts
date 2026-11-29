import { assert, describe, expect, it } from 'vitest';
import { ConsoleLogger } from '../src/logger.js';
import { matching } from '../../../tests/matchers.js';

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object';

const field = (value: unknown, ...keys: readonly string[]): unknown =>
  keys.reduce<unknown>((current, key) => (isRecord(current) ? current[key] : undefined), value);

const parsed = (record: string): unknown => JSON.parse(record);

describe('diagnostic transport redaction', () => {
  it('retains nested error causes and codes without exposing credential assignments', () => {
    const records: string[] = [];
    const cause = Object.assign(new Error('password=provider-secret'), { code: 'ECONNRESET' });
    const error = new Error('request failed', { cause });
    const logger = new ConsoleLogger(
      {},
      {
        write: (_level, payload) => {
          records.push(payload);
        },
      },
    );
    logger.error('operation failed', { error });
    const [record] = records;
    assert(record !== undefined);
    expect(field(parsed(record), 'context', 'error')).toMatchObject({
      name: 'Error',
      message: 'request failed',
      stack: matching.any(String),
      cause: { code: 'ECONNRESET', message: 'password=[REDACTED]', stack: matching.any(String) },
    });
    expect(record).not.toContain('provider-secret');
  });
  it('does not invoke serialization hooks that introduce credentials after redaction', () => {
    const records: string[] = [];
    let invoked = false;
    const logger = new ConsoleLogger(
      {},
      {
        write: (_level, payload) => {
          records.push(payload);
        },
      },
    );
    class Rejection {
      password = 'hidden-password';
      toJSON() {
        invoked = true;
        return { password: this.password };
      }
    }
    class RejectionList extends Array<string> {
      toJSON() {
        invoked = true;
        return { password: 'hidden-password' };
      }
    }
    logger.error('failed', {
      list: new RejectionList('safe'),
      reason: new Rejection(),
      nested: {
        toJSON() {
          invoked = true;
          return 'hidden-password';
        },
      },
    });
    expect(invoked).toBe(false);
    const [record] = records;
    assert(record !== undefined);
    expect(record).not.toContain('hidden-password');
    expect(field(parsed(record), 'context', 'reason', 'password')).toBe('[REDACTED]');
  });
  it('scrubs credential assignments in messages and nested diagnostic strings', () => {
    const records: string[] = [];
    const logger = new ConsoleLogger(
      {},
      {
        write: (_level, payload) => {
          records.push(payload);
        },
      },
    );
    logger.error('request failed apiKey=opaque-provider-secret', {
      error: 'authorization: Bearer abcdefghijklmnopqrstuvwxyz123456',
      nested: { message: 'password=opaque-password' },
    });
    const [record] = records;
    assert(record !== undefined);
    expect(record).not.toContain('opaque-provider-secret');
    expect(record).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
    expect(record).not.toContain('opaque-password');
    expect(field(parsed(record), 'msg')).toContain('request failed');
  });
});
