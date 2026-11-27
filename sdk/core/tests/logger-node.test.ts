import { assert, describe, expect, it } from 'vitest';
import { writeDiagnosticLine, type DiagnosticWriter } from '../src/logger-node.js';

describe('diagnostic stderr delivery', () => {
  it('restores framing after an interrupted partial record before the next successful record', () => {
    let elapsed = 0;
    let blocked = false;
    let recover = false;
    let output = '';
    const writer: DiagnosticWriter = {
      write: (bytes, offset, length) => {
        if (blocked && !recover) throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
        const count = recover ? length : 5;
        output += Buffer.from(bytes.slice(offset, offset + count)).toString();
        blocked = true;
        return count;
      },
      now: () => elapsed,
      wait: () => {
        elapsed += 500;
      },
    };
    expect(writeDiagnosticLine('{"msg":"first"}', writer)).toBe(false);
    recover = true;
    expect(writeDiagnosticLine('{"msg":"second"}', writer)).toBe(true);
    const [, second] = output.split('\n');
    assert(second !== undefined);
    expect(JSON.parse(second)).toEqual({ msg: 'second' });
  });
  it('writes every byte through partial writes before returning', () => {
    const chunks: Uint8Array[] = [];
    expect(
      writeDiagnosticLine('event', {
        write: (bytes, offset) => {
          chunks.push(bytes.slice(offset, offset + 1));
          return 1;
        },
        now: () => 0,
        wait: () => {
          throw new Error('No backpressure');
        },
      }),
    ).toBe(true);
    expect(Buffer.concat(chunks).toString()).toBe('event\n');
  });

  it('bounds backpressure retries and returns failure without blocking cleanup', () => {
    let elapsed = 0;
    const result = writeDiagnosticLine('event', {
      write: () => {
        throw Object.assign(new Error('busy'), { code: 'EAGAIN' });
      },
      now: () => elapsed,
      wait: () => {
        elapsed += 500;
      },
    });
    expect(result).toBe(false);
    expect(elapsed).toBe(1000);
  });

  it('returns failure for a closed descriptor without throwing into the caller', () => {
    expect(
      writeDiagnosticLine('event', {
        write: () => {
          throw Object.assign(new Error('closed'), { code: 'EBADF' });
        },
        now: () => 0,
        wait: () => {
          throw new Error('Not retryable');
        },
      }),
    ).toBe(false);
  });
});
