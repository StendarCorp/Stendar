import { getEventListeners, once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { ReadStream } from 'node:tty';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  answerCallerRequestLines,
  processSecretInput,
  processStdinIsTerminal,
  readBounded,
  readOwnedChunk,
} from '../src/integration/secret-input.js';
import { trackSecretBuffers } from './passphrase-terminal-harness.js';

class HeldInput extends Readable {
  override _read(): void {}
}

const listening = (stream: Readable) => ({
  readable: stream.listenerCount('readable'),
  data: stream.listenerCount('data'),
  end: stream.listenerCount('end'),
  close: stream.listenerCount('close'),
  error: stream.listenerCount('error'),
});

const noListeners = { readable: 0, data: 0, end: 0, close: 0, error: 0 };

const unaborted = (): AbortSignal => new AbortController().signal;

const zeroed = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0);

const turns = async (count: number): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
};

const stopsListening = async (stream: Readable): Promise<void> => {
  await vi.waitFor(() => {
    expect(listening(stream)).toEqual(noListeners);
  });
};

describe('reading one owned chunk from an input stream', () => {
  it('returns a chunk that was waiting, stops listening at once, and pauses the stream', async () => {
    const stream = new HeldInput();
    stream.push(Buffer.from('typed'));

    const read = await readOwnedChunk({ stream, signal: unaborted() });
    const listenersOnceRead = listening(stream);
    await vi.waitFor(() => {
      expect(stream.isPaused()).toBe(true);
    });

    expect({ read, listenersOnceRead, paused: stream.isPaused() }).toEqual({
      read: { kind: 'chunk', bytes: Buffer.from('typed') },
      listenersOnceRead: noListeners,
      paused: true,
    });
  });

  it('returns every chunk that was waiting as one copy and wipes each chunk it read', async () => {
    const stream = new HeldInput();
    const first = Buffer.from('hunter');
    const second = Buffer.from('2pass');
    stream.push(first);
    stream.push(second);

    const read = await readOwnedChunk({ stream, signal: unaborted() });

    expect({ read, wiped: [zeroed(first), zeroed(second)], unread: stream.readableLength }).toEqual(
      {
        read: { kind: 'chunk', bytes: Buffer.from('hunter2pass') },
        wiped: [true, true],
        unread: 0,
      },
    );
  });

  it('wipes the chunks it already took when a later read of the stream throws', async () => {
    const failure = new Error('read failed');
    const first = Buffer.from('hunter');
    let sizedReads = 0;
    const stream = new (class extends HeldInput {
      override read(size?: number): unknown {
        if (size !== 0) sizedReads += 1;
        if (sizedReads === 2) throw failure;
        return super.read(size);
      }
    })();
    stream.push(first);
    stream.push(Buffer.from('2pass'));

    await expect(readOwnedChunk({ stream, signal: unaborted() })).rejects.toBe(failure);
    expect(zeroed(first)).toBe(true);
  });

  it('leaves a stream flowing to another data listener once its read is done', async () => {
    const stream = new HeldInput();
    const elsewhere: string[] = [];
    stream.on('data', (chunk: Buffer) => {
      elsewhere.push(chunk.toString('utf8'));
    });

    const reading = readOwnedChunk({ stream, signal: unaborted() });
    stream.push(Buffer.from('owned'));
    const read = await reading;
    await turns(1);
    stream.push(Buffer.from('elsewhere'));
    await turns(1);

    expect({ read, lastElsewhere: elsewhere.at(-1) }).toEqual({
      read: { kind: 'chunk', bytes: Buffer.from('owned') },
      lastElsewhere: 'elsewhere',
    });
  });

  it('waits for a chunk typed after the read began', async () => {
    const stream = new HeldInput();

    const reading = readOwnedChunk({ stream, signal: unaborted() });
    stream.push(Buffer.from('later'));

    expect(await reading).toEqual({ kind: 'chunk', bytes: Buffer.from('later') });
    expect(listening(stream)).toEqual(noListeners);
  });

  it('returns ended when the stream ends while it waits, and stops listening', async () => {
    const stream = new HeldInput();

    const reading = readOwnedChunk({ stream, signal: unaborted() });
    stream.push(null);

    expect(await reading).toEqual({ kind: 'ended' });
    await stopsListening(stream);
  });

  it('returns ended at once for a stream that already ended, and stops listening', async () => {
    const stream = new PassThrough();
    stream.end();
    stream.resume();
    await once(stream, 'end');

    expect(await readOwnedChunk({ stream, signal: unaborted() })).toEqual({ kind: 'ended' });
    await stopsListening(stream);
  });

  it('returns ended at once for a stream that was destroyed, and leaves what it held unread', async () => {
    const stream = new HeldInput();
    stream.push(Buffer.from('held'));
    stream.destroy();

    expect(await readOwnedChunk({ stream, signal: unaborted() })).toEqual({ kind: 'ended' });
    expect(stream.readableLength).toBe(4);
    await stopsListening(stream);
  });

  it('waits for a destroyed stream to close and rejects with the failure its destruction reports', async () => {
    const failure = new Error('EIO');
    let finishDestroy: (() => void) | undefined;
    const stream = new Readable({
      read: () => undefined,
      destroy: (_error, callback) => {
        finishDestroy = () => {
          callback(failure);
        };
      },
    });
    stream.destroy();

    const reading = readOwnedChunk({ stream, signal: unaborted() });
    await turns(1);
    finishDestroy?.();

    await expect(reading).rejects.toBe(failure);
  });

  it('wipes a chunk that arrives as its read is abandoned and takes nothing', async () => {
    const controller = new AbortController();
    const chunk = Buffer.from('typed');
    const stream = new Readable({
      read() {
        controller.abort();
        this.push(chunk);
      },
    });

    expect(await readOwnedChunk({ stream, signal: controller.signal })).toEqual({
      kind: 'abandoned',
    });
    expect(zeroed(chunk)).toBe(true);
  });

  it('returns ended when the stream is destroyed while it waits', async () => {
    const stream = new HeldInput();

    const reading = readOwnedChunk({ stream, signal: unaborted() });
    stream.destroy();

    expect(await reading).toEqual({ kind: 'ended' });
    await stopsListening(stream);
  });

  it('returns ended when the stream closes without a close event while it waits', async () => {
    const stream = new Readable({ read: () => undefined, emitClose: false });

    const reading = readOwnedChunk({ stream, signal: unaborted() });
    stream.destroy();

    expect(await reading).toEqual({ kind: 'ended' });
    await stopsListening(stream);
  });

  it('waits for a stream whose destruction finishes later to close before it returns ended', async () => {
    let finishDestroy: (() => void) | undefined;
    const stream = new Readable({
      read: () => undefined,
      emitClose: false,
      destroy: (error, callback) => {
        finishDestroy = () => {
          callback(error);
        };
      },
    });
    let settled = false;

    const reading = readOwnedChunk({ stream, signal: unaborted() }).then((read) => {
      settled = true;
      return read;
    });
    stream.destroy();
    await turns(1);
    const settledWhileClosing = settled;
    finishDestroy?.();

    expect({ settledWhileClosing, read: await reading }).toEqual({
      settledWhileClosing: false,
      read: { kind: 'ended' },
    });
    await stopsListening(stream);
  });

  it('rejects with the stream error when the stream fails while it waits, and stops listening once it closed', async () => {
    const stream = new HeldInput();
    const failure = new Error('EIO');

    const reading = readOwnedChunk({ stream, signal: unaborted() });
    stream.destroy(failure);

    await expect(reading).rejects.toBe(failure);
    await stopsListening(stream);
  });

  it('rejects at once with the error of a stream that already failed', async () => {
    const stream = new HeldInput();
    const failure = new Error('EIO');
    stream.on('error', () => undefined);
    stream.destroy(failure);

    await expect(readOwnedChunk({ stream, signal: unaborted() })).rejects.toBe(failure);
  });

  it('rejects with the failure of a stream that failed without being destroyed, and stops listening to it', async () => {
    const stream = new Readable({ read: () => undefined, autoDestroy: false });
    stream.push(null);
    expect(() => stream.push('late')).toThrow();

    await expect(readOwnedChunk({ stream, signal: unaborted() })).rejects.toBe(stream.errored);
    await stopsListening(stream);
  });

  it('rejects when reading the stream throws', async () => {
    const failure = new Error('read failed');
    const stream = new (class extends HeldInput {
      override read(size?: number): unknown {
        if (size !== 0) throw failure;
        return super.read(size);
      }
    })();
    stream.push(Buffer.from('typed'));

    await expect(readOwnedChunk({ stream, signal: unaborted() })).rejects.toBe(failure);
    expect(listening(stream)).toEqual(noListeners);
  });

  it('wipes and refuses a chunk it read as the stream failed, and still hears the late error event', async () => {
    const chunk = Buffer.from('typed');
    const failure = new Error('EIO');
    const stream = new Readable({
      read() {
        this.push(chunk);
        this.destroy(failure);
      },
    });

    await expect(readOwnedChunk({ stream, signal: unaborted() })).rejects.toBe(failure);
    await new Promise<void>((resolve) => {
      stream.once('close', resolve);
    });

    expect(zeroed(chunk)).toBe(true);
    await stopsListening(stream);
  });

  it('wipes a chunk it read as the stream was destroyed and returns ended', async () => {
    const chunk = Buffer.from('typed');
    const stream = new Readable({
      read() {
        this.push(chunk);
        this.destroy();
      },
    });

    expect(await readOwnedChunk({ stream, signal: unaborted() })).toEqual({ kind: 'ended' });
    expect(zeroed(chunk)).toBe(true);
    await stopsListening(stream);
  });

  it('stops listening to its signal once it returns a chunk', async () => {
    const stream = new HeldInput();
    stream.push(Buffer.from('typed'));
    const { signal } = new AbortController();

    const read = await readOwnedChunk({ stream, signal });

    expect({ read, abortListeners: getEventListeners(signal, 'abort').length }).toEqual({
      read: { kind: 'chunk', bytes: Buffer.from('typed') },
      abortListeners: 0,
    });
  });

  it('wipes a chunk it read as the stream was destroyed and returns ended, when the stream emits no close event', async () => {
    const chunk = Buffer.from('typed');
    const stream = new Readable({
      emitClose: false,
      read() {
        this.push(chunk);
        this.destroy();
      },
    });

    expect(await readOwnedChunk({ stream, signal: unaborted() })).toEqual({ kind: 'ended' });
    expect(zeroed(chunk)).toBe(true);
  });

  it('returns ended for a stream whose destruction began before the read and finishes later without a close event', async () => {
    let finishDestroy: (() => void) | undefined;
    const stream = new Readable({
      read: () => undefined,
      emitClose: false,
      destroy: (error, callback) => {
        finishDestroy = () => {
          callback(error);
        };
      },
    });
    stream.destroy();

    const reading = readOwnedChunk({ stream, signal: unaborted() });
    await turns(1);
    finishDestroy?.();

    expect(await reading).toEqual({ kind: 'ended' });
    await stopsListening(stream);
  });

  it('returns abandoned at once when its signal was already aborted, and takes nothing', async () => {
    const stream = new HeldInput();
    stream.push(Buffer.from('typed'));
    const controller = new AbortController();
    controller.abort();

    const read = await readOwnedChunk({ stream, signal: controller.signal });

    expect({ read, unread: stream.readableLength }).toEqual({
      read: { kind: 'abandoned' },
      unread: 5,
    });
    expect(listening(stream)).toEqual(noListeners);
  });

  it('returns abandoned when its signal aborts while it waits, and takes nothing typed after', async () => {
    const stream = new HeldInput();
    const controller = new AbortController();

    const reading = readOwnedChunk({ stream, signal: controller.signal });
    controller.abort();
    stream.push(Buffer.from('typed'));

    expect(await reading).toEqual({ kind: 'abandoned' });
    expect({ unread: stream.readableLength, listening: listening(stream) }).toEqual({
      unread: 5,
      listening: noListeners,
    });
  });
});

describe('reading one owned chunk settles on the events of the stream itself', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const frozenClosureChecks = (): void => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  };

  it('returns ended when the stream closes', async () => {
    frozenClosureChecks();
    const stream = new HeldInput();

    const reading = readOwnedChunk({ stream, signal: unaborted() });
    stream.destroy();

    expect(await reading).toEqual({ kind: 'ended' });
  });

  it('returns ended when a stream that is not destroyed at its end ends', async () => {
    frozenClosureChecks();
    const stream = new Readable({ read: () => undefined, autoDestroy: false });

    const reading = readOwnedChunk({ stream, signal: unaborted() });
    stream.push(null);

    expect(await reading).toEqual({ kind: 'ended' });
  });

  it('returns ended for a stream that already ended and is not destroyed', async () => {
    frozenClosureChecks();
    const stream = new Readable({ read: () => undefined, autoDestroy: false });
    stream.push(null);
    stream.resume();
    await once(stream, 'end');

    expect(await readOwnedChunk({ stream, signal: unaborted() })).toEqual({ kind: 'ended' });
  });

  it('keeps listening for the close of a stream it gave up on, then stops once it closes', async () => {
    frozenClosureChecks();
    let finishDestroy: (() => void) | undefined;
    const stream = new Readable({
      read: () => undefined,
      destroy: (error, callback) => {
        finishDestroy = () => {
          callback(error);
        };
      },
    });
    const controller = new AbortController();

    const reading = readOwnedChunk({ stream, signal: controller.signal });
    stream.destroy();
    controller.abort();
    const read = await reading;
    const awaitingClose = stream.listenerCount('close') > 0;
    const closed = once(stream, 'close');
    finishDestroy?.();
    await closed;

    expect({ read, awaitingClose, listening: listening(stream) }).toEqual({
      read: { kind: 'abandoned' },
      awaitingClose: true,
      listening: noListeners,
    });
  });

  it('keeps listening for the failure of a stream it gave up on, then stops once that failure arrives', async () => {
    frozenClosureChecks();
    let finishDestroy: (() => void) | undefined;
    const stream = new Readable({
      read: () => undefined,
      emitClose: false,
      destroy: (_error, callback) => {
        finishDestroy = () => {
          callback(new Error('EIO'));
        };
      },
    });
    const controller = new AbortController();

    const reading = readOwnedChunk({ stream, signal: controller.signal });
    stream.destroy();
    controller.abort();
    const read = await reading;
    const awaitingFailure = stream.listenerCount('error') > 0;
    const failed = once(stream, 'error');
    finishDestroy?.();
    await failed;

    expect({ read, awaitingFailure, listening: listening(stream) }).toEqual({
      read: { kind: 'abandoned' },
      awaitingFailure: true,
      listening: noListeners,
    });
  });
});

describe('a bounded read of piped input', () => {
  const pipedSecret = 'piped-secret-bytes';

  const abandonedRead = async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const listenersBefore = listening(stream);
    const tracking = trackSecretBuffers(pipedSecret);
    let heldWhileReading = false;
    try {
      const reading = readBounded(stream, 64, controller.signal);
      stream.write(Buffer.from(pipedSecret));
      await turns(1);
      heldWhileReading = tracking.holding() > 0;
      controller.abort();
      await expect(reading).rejects.toThrow('the read was abandoned');
    } finally {
      tracking.stop();
    }
    return { stream, listenersBefore, heldWhileReading, holding: tracking.holding() };
  };

  it('returns every byte up to the end of the stream and wipes each chunk it copied', async () => {
    const chunks = [Buffer.from('first-'), Buffer.from('second')];
    const stream = new PassThrough();

    const reading = readBounded(stream, 64);
    for (const chunk of chunks) stream.write(chunk);
    stream.end();

    expect((await reading).toString('utf8')).toBe('first-second');
    expect(chunks.every(zeroed)).toBe(true);
  });

  it('stops at its limit, destroys the stream, and returns exactly the limit', async () => {
    const stream = new PassThrough();

    const reading = readBounded(stream, 4);
    stream.write(Buffer.from('abcdef'));

    expect((await reading).toString('utf8')).toBe('abcd');
    expect(stream.destroyed).toBe(true);
  });

  it('reads a stream that an earlier reader left paused', async () => {
    const stream = new PassThrough();
    stream.pause();

    const reading = readBounded(stream, 64);
    stream.end(Buffer.from('typed'));

    expect((await reading).toString('utf8')).toBe('typed');
  });

  it('rejects with the stream error and leaves no copy of what it had read', async () => {
    const stream = new PassThrough();
    const failure = new Error('EIO');
    const tracking = trackSecretBuffers(pipedSecret);
    let heldWhileReading = false;
    try {
      const reading = readBounded(stream, 64);
      stream.write(Buffer.from(pipedSecret));
      await turns(1);
      heldWhileReading = tracking.holding() > 0;
      stream.destroy(failure);
      await expect(reading).rejects.toBe(failure);
    } finally {
      tracking.stop();
    }

    expect({ heldWhileReading, holding: tracking.holding() }).toEqual({
      heldWhileReading: true,
      holding: 0,
    });
  });

  it('leaves no copy of what it had read when its signal aborts', async () => {
    const abandoned = await abandonedRead();

    expect({
      heldWhileReading: abandoned.heldWhileReading,
      holding: abandoned.holding,
    }).toEqual({ heldWhileReading: true, holding: 0 });
  });

  it('leaves the stream open, paused and unread for the next reader when its signal aborts', async () => {
    const abandoned = await abandonedRead();

    abandoned.stream.write(Buffer.from('later'));

    expect({
      paused: abandoned.stream.isPaused(),
      destroyed: abandoned.stream.destroyed,
      unread: abandoned.stream.readableLength,
      listeners: listening(abandoned.stream),
    }).toEqual({
      paused: true,
      destroyed: false,
      unread: 5,
      listeners: abandoned.listenersBefore,
    });
  });

  it('abandons the read and leaves the input unread when its signal had aborted before the read began', async () => {
    const stream = new PassThrough();

    const reading = readBounded(stream, 64, AbortSignal.abort());
    stream.end(Buffer.from('typed-ahead'));
    const read = await reading.then(
      (bytes) => ({ kind: 'read', text: bytes.toString('utf8') }),
      (cause: unknown) => ({ kind: 'abandoned', message: String(cause) }),
    );

    expect({ read, unread: stream.readableLength, listeners: listening(stream) }).toEqual({
      read: { kind: 'abandoned', message: 'Error: the read was abandoned' },
      unread: 'typed-ahead'.length,
      listeners: noListeners,
    });
  });

  it('stops listening to the stream and its signal once the stream ends', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();

    const reading = readBounded(stream, 64, controller.signal);
    stream.end(Buffer.from('done'));
    const read = await reading;

    expect({
      read: read.toString('utf8'),
      data: stream.listenerCount('data'),
      abortListeners: getEventListeners(controller.signal, 'abort').length,
    }).toEqual({ read: 'done', data: 0, abortListeners: 0 });
  });
});

const launchedStdin = Object.getOwnPropertyDescriptor(process, 'stdin');

const asStdin = (stream: object): void => {
  Object.defineProperty(process, 'stdin', { value: stream, configurable: true });
};

const restoreStdin = (): void => {
  if (launchedStdin !== undefined) Object.defineProperty(process, 'stdin', launchedStdin);
};

describe('answering caller request lines from stdin', () => {
  afterEach(restoreStdin);

  const answered = async (input: {
    readonly limit: number;
    readonly typed: (stdin: PassThrough) => void;
  }) => {
    const stdin = new PassThrough();
    asStdin(stdin);
    const lines: string[] = [];
    const answering = answerCallerRequestLines(input.limit, async (line) => {
      lines.push(line);
    });
    input.typed(stdin);
    await answering;
    return { lines, stdin };
  };

  it('answers each line in order, across chunks, and ignores an unterminated last line', async () => {
    const { lines } = await answered({
      limit: 64,
      typed: (stdin) => {
        stdin.write('first\nsec');
        stdin.write('ond\nthird\nunterminated');
        stdin.end();
      },
    });

    expect(lines).toEqual(['first', 'second', 'third']);
  });

  it('keeps reading a partial line exactly at its limit', async () => {
    const { lines } = await answered({
      limit: 4,
      typed: (stdin) => {
        stdin.write('abcd');
        setImmediate(() => {
          stdin.end('\n');
        });
      },
    });

    expect(lines).toEqual(['abcd']);
  });

  it('stops reading, and pauses stdin, once a partial line passes its limit', async () => {
    const { lines, stdin } = await answered({
      limit: 4,
      typed: (stdin) => {
        stdin.write('ok\nabcde');
      },
    });
    stdin.write('more\n');
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect({
      lines,
      ended: stdin.readableEnded,
      paused: stdin.isPaused(),
      unread: stdin.readableLength,
    }).toEqual({ lines: ['ok'], ended: false, paused: true, unread: 5 });
  });

  it('reads nothing when stdin is a terminal', async () => {
    const terminal = new PassThrough();
    Reflect.setPrototypeOf(terminal, ReadStream.prototype);
    asStdin(terminal);
    const lines: string[] = [];

    await answerCallerRequestLines(64, async (line) => {
      lines.push(line);
    });

    expect(lines).toEqual([]);
  });
});

describe('the process secret input', () => {
  afterEach(restoreStdin);

  it.each([
    ['a terminal', true, true],
    ['not a terminal', false, false],
    ['of unknown kind', undefined, false],
  ])('reports stdin that is %s', (_kind, isTTY, terminal) => {
    asStdin(Object.assign(new PassThrough(), { isTTY }));

    expect(processStdinIsTerminal()).toBe(terminal);
  });

  it('refuses a terminal stdin that cannot disable echo', () => {
    asStdin(Object.assign(new PassThrough(), { isTTY: true }));

    expect(() => processSecretInput()).toThrow(new TypeError('stdin cannot disable echo'));
  });

  it.each([
    ['a terminal that can disable echo', { isTTY: true, setRawMode: () => undefined }],
    ['piped stdin', { isTTY: false }],
  ])('reads from %s', (_kind, shape) => {
    const stdin = Object.assign(new PassThrough(), shape);
    asStdin(stdin);

    expect(processSecretInput()).toBe(stdin);
  });
});
