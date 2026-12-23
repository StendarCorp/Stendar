import { assert, describe, expect, it } from 'vitest';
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
  const sink = { room: Number.POSITIVE_INFINITY, output: '', elapsed: 0, waits: 0, broken: false };
  const writer: DiagnosticWriter = {
    write: (bytes, offset, length) => {
      if (sink.broken) throw errorWithCode('EPIPE');
      if (sink.room === 0) throw errorWithCode('EAGAIN');
      const count = Math.min(sink.room, length);
      sink.output += Buffer.from(bytes.slice(offset, offset + count)).toString();
      sink.room -= count;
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
  const endTurn = () => {
    runAll(turns);
  };
  const retry = () => {
    runAll(retries);
  };
  return { sink, queue, retries, endTurn, retry };
};

describe('diagnostic lines written while a server answers', () => {
  it('writes only after the turn that logged, so an answer sent in that turn goes out first', () => {
    const { sink, queue, retries, endTurn } = fillableSink();

    queue.write('first');
    queue.write('second');
    expect(sink.output).toBe('');
    endTurn();

    expect(sink.output).toBe('first\nsecond\n');
    expect(retries).toHaveLength(0);
  });

  it('never waits for a full sink, and writes every line whole and in order once there is room', () => {
    const { sink, queue, retries, endTurn, retry } = fillableSink();
    sink.room = 3;

    queue.write('first');
    endTurn();
    queue.write('second');
    endTurn();
    retry();

    expect(sink).toMatchObject({ output: 'fir', waits: 0 });
    expect(retries).toHaveLength(1);

    sink.room = Number.POSITIVE_INFINITY;
    retry();
    queue.write('third');
    endTurn();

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
      filled.endTurn();
      return filled;
    };

    it('keeps the first 1 MiB and then says how many lines it dropped, once', () => {
      const { sink, queue, endTurn, retry } = overfilled();
      sink.room = Number.POSITIVE_INFINITY;

      retry();
      queue.write('next');
      endTurn();

      expect(sink.output).toBe(`${kept}dropped 476\nnext\n`);
    });

    it('says so before the next line it takes, when there is room again for only some', () => {
      const { sink, queue, retry } = overfilled();
      sink.room = 2048;
      retry();
      queue.write('next');
      sink.room = Number.POSITIVE_INFINITY;
      retry();

      expect(sink.output).toBe(`${kept}dropped 476\nnext\n`);
    });

    it('says so at the end', () => {
      const { sink, queue } = overfilled();
      sink.room = Number.POSITIVE_INFINITY;

      queue.writeRest();

      expect(sink.output).toBe(`${kept}dropped 476\n`);
    });
  });

  it('starts a new line after a sink failed inside one', () => {
    const { sink, queue, endTurn, retry } = fillableSink();
    sink.room = 3;
    queue.write('first');
    endTurn();
    sink.broken = true;
    retry();
    sink.broken = false;
    sink.room = Number.POSITIVE_INFINITY;

    queue.write('second');
    endTurn();

    expect(sink.output).toBe('fir\nsecond\n');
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
