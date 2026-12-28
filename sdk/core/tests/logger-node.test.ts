import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { assert, describe, expect, it, onTestFinished, vi } from 'vitest';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { matching } from '../../../tests/matchers.js';
import { diagnosticQueue, writeDiagnosticLine, type DiagnosticWriter } from '../src/logger-node.js';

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

const errorWithCode = (code: string) => Object.assign(new Error(code), { code });

const fillableSink = () => {
  const sink = {
    room: Number.POSITIVE_INFINITY,
    output: '',
    elapsed: 0,
    millisecondsPerWrite: 0,
    millisecondsPerNotice: 0,
    waits: 0,
    broken: false,
  };
  const writer: DiagnosticWriter = {
    write: (bytes, offset, length) => {
      if (sink.broken) throw errorWithCode('EPIPE');
      if (sink.room === 0) throw errorWithCode('EAGAIN');
      const count = Math.min(sink.room, length);
      sink.output += Buffer.from(bytes.slice(offset, offset + count)).toString();
      sink.room -= count;
      sink.elapsed += sink.millisecondsPerWrite;
      return count;
    },
    now: () => sink.elapsed,
    wait: () => {
      sink.waits += 1;
      sink.elapsed += 250;
    },
  };
  const turns: (() => void)[] = [];
  const retries: (() => void)[] = [];
  const queue = diagnosticQueue({
    writer,
    reportDropped: (lines) => {
      sink.elapsed += sink.millisecondsPerNotice;
      queue.write(`dropped ${String(lines)}`);
    },
    schedule: {
      afterThisTurn: (run) => {
        turns.push(run);
      },
      onceThereMayBeRoom: (run) => {
        retries.push(run);
      },
    },
  });
  const runAll = (scheduled: (() => void)[]) => {
    for (const run of scheduled.splice(0)) run();
  };
  const takeTurn = () => {
    runAll(turns);
  };
  const takeTurns = () => {
    while (turns.length > 0) takeTurn();
  };
  const retryOnce = () => {
    runAll(retries);
  };
  const retry = () => {
    retryOnce();
    takeTurns();
  };
  return { sink, queue, retries, takeTurn, takeTurns, retryOnce, retry };
};

describe('diagnostic lines written while a server answers', () => {
  it('writes only after the turn that logged, so an answer sent in that turn goes out first', () => {
    const { sink, queue, retries, takeTurns } = fillableSink();

    queue.write('first');
    queue.write('second');
    expect(sink.output).toBe('');
    takeTurns();

    expect(sink.output).toBe('first\nsecond\n');
    expect(retries).toHaveLength(0);
  });

  it('never waits for a full sink, and writes every line whole and in order once there is room', () => {
    const { sink, queue, retries, takeTurns, retry } = fillableSink();
    sink.room = 3;

    queue.write('first');
    takeTurns();
    queue.write('second');
    takeTurns();
    retry();

    expect(sink).toMatchObject({ output: 'fir', waits: 0 });
    expect(retries).toHaveLength(1);

    sink.room = Number.POSITIVE_INFINITY;
    retry();
    queue.write('third');
    takeTurns();

    expect(sink).toMatchObject({ output: 'first\nsecond\nthird\n', waits: 0 });
    expect(retries).toHaveLength(0);
  });

  describe('a sink that takes nothing while more than 1 MiB of lines arrive', () => {
    const line = 'x'.repeat(1023);
    const kept = `${line}\n`.repeat(1024);
    const overfilled = () => {
      const filled = fillableSink();
      filled.sink.room = 0;
      for (let written = 0; written < 1500; written += 1) filled.queue.write(line);
      filled.takeTurns();
      return filled;
    };

    it('keeps the first 1 MiB and then says how many lines it dropped, once', () => {
      const { sink, queue, takeTurns, retry } = overfilled();
      sink.room = Number.POSITIVE_INFINITY;

      retry();
      queue.write('next');
      takeTurns();

      expect(sink.output).toBe(`${kept}dropped 476\nnext\n`);
    });

    it('drops later lines too until it is empty, and says so before the next line it takes', () => {
      const { sink, queue, takeTurns, retry } = overfilled();
      sink.room = 2048;
      retry();
      queue.write('dropped as well');
      sink.room = Number.POSITIVE_INFINITY;
      retry();
      queue.write('next');
      takeTurns();

      expect(sink.output).toBe(`${kept}dropped 477\nnext\n`);
    });

    it('says so when the lines it held are lost to a failed write and nothing more is logged', () => {
      const { sink, takeTurns, retryOnce } = overfilled();
      sink.room = Number.POSITIVE_INFINITY;
      sink.broken = true;
      retryOnce();
      sink.broken = false;
      takeTurns();

      expect(sink.output).toBe('dropped 476\n');
    });

    it('says so at the end', () => {
      const { sink, queue } = overfilled();
      sink.room = Number.POSITIVE_INFINITY;

      queue.writeRest();

      expect(sink.output).toBe(`${kept}dropped 476\n`);
    });
  });

  it('starts a new line after a sink failed inside one', () => {
    const { sink, queue, takeTurns, retry } = fillableSink();
    sink.room = 3;
    queue.write('first');
    takeTurns();
    sink.broken = true;
    retry();
    sink.broken = false;
    sink.room = Number.POSITIVE_INFINITY;

    queue.write('second');
    takeTurns();

    expect(sink.output).toBe('fir\nsecond\n');
  });

  describe('the 1 MiB it holds', () => {
    const longest = 'x'.repeat(1024 * 1024 - 1);

    it('has room for a line that fills it with its line break', () => {
      const { sink, queue, takeTurns } = fillableSink();

      queue.write(longest);
      takeTurns();

      expect(sink.output).toBe(`${longest}\n`);
    });

    it.each([
      ['one byte longer', `${longest}x`],
      ['as many characters but more bytes', `${longest.slice(1)}é`],
    ])('drops a line that is %s, says so at once and takes the next', (_label, line) => {
      const { sink, queue, takeTurns } = fillableSink();

      queue.write(line);
      takeTurns();
      expect(sink.output).toBe('dropped 1\n');

      queue.write('next');
      takeTurns();
      expect(sink.output).toBe('dropped 1\nnext\n');
    });

    it('says so too when the process exits right after a line that is too long', () => {
      const { sink, queue } = fillableSink();

      queue.write(`${longest}x`);
      queue.writeRest();

      expect(sink).toMatchObject({ output: 'dropped 1\n', waits: 0 });
    });

    it.each([
      ['has room for a line that fits beside it', longest.slice(10), longest.slice(10)],
      ['drops a line one byte longer', longest.slice(9), 'dropped 1'],
    ])('counts a notice that is partly written, and %s', (_label, line, then) => {
      const { sink, queue, takeTurns, retry } = fillableSink();
      sink.room = 4;
      queue.write(`${longest}x`);
      takeTurns();
      expect(sink.output).toBe('drop');

      queue.write(line);
      sink.room = Number.POSITIVE_INFINITY;
      retry();

      expect(sink.output).toBe(`dropped 1\n${then}\n`);
    });

    it('counts a line in full until its last byte is written', () => {
      const { sink, queue, takeTurns, retry } = fillableSink();
      sink.room = 1000;
      queue.write(longest);
      takeTurns();

      queue.write('next');
      sink.room = Number.POSITIVE_INFINITY;
      retry();

      expect(sink.output).toBe(`${longest}\ndropped 1\n`);
    });

    it('counts the line break that ends a line cut off by a failed write', () => {
      const { sink, queue, takeTurn, takeTurns } = fillableSink();
      sink.room = 3;
      queue.write('first');
      takeTurn();
      sink.broken = true;
      takeTurn();
      sink.broken = false;
      sink.room = Number.POSITIVE_INFINITY;

      queue.write(longest);
      takeTurns();

      expect(sink.output).toBe('fir\ndropped 1\n');
    });
  });

  it('writes 4 KiB of a long line in each turn, so an answer can go out between', () => {
    const { sink, queue, takeTurn } = fillableSink();
    queue.write('x'.repeat(9999));

    const written = [1, 2, 3].map(() => {
      takeTurn();
      return sink.output.length;
    });

    expect(written).toEqual([4096, 8192, 10_000]);
  });

  it('does not start a notice at the end when one second is up by the time it is ready', () => {
    const { sink, queue } = fillableSink();
    const filling = 'x'.repeat(1024 * 1024 - 1);
    queue.write(filling);
    queue.write('dropped');
    sink.millisecondsPerWrite = 3.9;
    sink.millisecondsPerNotice = 2;

    queue.writeRest();

    expect(sink.output).toBe(`${filling}\n`);
  });

  it('starts no write at the end once one second is up, however slowly the sink takes them', () => {
    const { sink, queue } = fillableSink();
    sink.millisecondsPerWrite = 300;
    queue.write('x'.repeat(100_000));

    queue.writeRest();

    expect(sink.output).toHaveLength(4 * 4096);
    expect(sink).toMatchObject({ elapsed: 1200, waits: 0 });
  });

  it('waits at the end for up to one second in all, however many lines are left', () => {
    const { sink, queue } = fillableSink();
    sink.room = 0;
    for (const line of ['first', 'second', 'third']) queue.write(line);

    queue.writeRest();

    expect(sink).toMatchObject({ output: '', elapsed: 1000 });
  });

  it('writes what is left at the end when the sink takes it', () => {
    const { sink, queue } = fillableSink();
    sink.room = 0;
    queue.write('first');
    queue.write('second');
    sink.room = Number.POSITIVE_INFINITY;

    queue.writeRest();

    expect(sink).toMatchObject({ output: 'first\nsecond\n', waits: 0 });
  });
});

const loggerUrl = new URL('../src/logger-node.ts', import.meta.url).href;

describe('stderr as a pipe that fills', () => {
  it('writes the queued lines while the program runs once somebody reads them', async () => {
    const lines = Array.from({ length: 900 }, (_, line) => String(line).padEnd(1_000, '.'));
    const child = spawn(
      process.execPath,
      [
        '--experimental-strip-types',
        '--disable-warning=ExperimentalWarning',
        '--input-type=module',
        '--eval',
        `import fs from 'node:fs';
         import { syncBuiltinESMExports } from 'node:module';
         const { writeSync } = fs;
         fs.writeSync = (...args) => {
           try {
             return writeSync(...args);
           } catch (error) {
             process.stdout.write(error.code + '\\n');
             throw error;
           }
         };
         syncBuiltinESMExports();
         const { queuedStderr } = await import(${JSON.stringify(loggerUrl)});
         const write = queuedStderr(() => {});
         for (let line = 0; line < ${String(lines.length)}; line += 1) {
           write(String(line).padEnd(1_000, '.'));
         }
         process.stdin.resume();`,
      ],
      { env: isolatedChildEnvironment(), stdio: ['pipe', 'pipe', 'pipe'] },
    );
    onTestFinished(() => {
      child.kill('SIGKILL');
    });
    const refusal: readonly unknown[] = await once(child.stdout.setEncoding('utf8'), 'data');
    expect(refusal).toEqual([matching.stringMatching(/^EAGAIN\n/u)]);

    let output = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
    });
    await vi.waitFor(
      () => {
        expect(output.split('\n')).toHaveLength(lines.length + 1);
      },
      { timeout: 10_000 },
    );

    expect(output).toBe(`${lines.join('\n')}\n`);
    expect(child.exitCode).toBeNull();
  }, 30_000);
});
