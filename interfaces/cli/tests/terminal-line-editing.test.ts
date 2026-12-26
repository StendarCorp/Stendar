import { PassThrough } from 'node:stream';
import { Effect, Fiber } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  echoedAnswerAfterPrompt,
  readOwnedProtectedLine,
  readProtectedLine,
  stripOneNewline,
  type EchoedAnswer,
} from '../src/integration/secret-input.js';
import { shownAgainNotice, WatchedScreen } from '../src/integration/watched-screen.js';
import {
  onceTheCommandReads,
  trackTypedByteArrays,
  TypedTerminal,
  written,
} from './passphrase-terminal-harness.js';

const backspace = '\u007f';
const unaborted = (): AbortSignal => new AbortController().signal;
const zeroed = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0);

const textOf = (line: Awaited<ReturnType<typeof readProtectedLine>>): unknown =>
  line.kind === 'line' ? line.bytes.toString('utf8') : line.kind;

const lineOf = async (typed: Buffer | string): Promise<unknown> => {
  const stream = new PassThrough();
  stream.end(Buffer.isBuffer(typed) ? typed : Buffer.from(typed));
  return textOf(await readProtectedLine(stream, 64, unaborted()));
};

const nextTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

describe('a protected line read edits the typed line', () => {
  it('removes a whole multi-byte character on each backspace', async () => {
    expect(await lineOf(`aé€😀${backspace}${backspace}${backspace}\n`)).toBe('a');
  });

  it('takes Ctrl-H as a backspace', async () => {
    expect(await lineOf('ab\u0008c\n')).toBe('ac');
  });

  it('ignores a backspace on an empty line', async () => {
    expect(await lineOf(`${backspace}ab\n`)).toBe('ab');
  });

  it('removes a lone continuation byte on a backspace', async () => {
    expect(await lineOf(Buffer.from([0x80, 0x7f, 0x61, 0x62, 0x0a]))).toBe('ab');
  });
});

describe('a protected line read with no interrupt signal', () => {
  it('refuses the unterminated line when the input ends', async () => {
    expect(await lineOf('tail')).toBe('ended');
  });

  it('keeps what follows a line for the next read, and discards everything typed after its limit', async () => {
    const stream = new PassThrough();
    stream.end(Buffer.from('one\rtwothree\n'));

    const lines = [
      textOf(await readProtectedLine(stream, 64, unaborted())),
      textOf(await readProtectedLine(stream, 3, unaborted())),
      textOf(await readProtectedLine(stream, 64, unaborted())),
    ];

    expect(lines).toEqual(['one', 'limit', 'ended']);
  });

  it('stops listening to the input and pauses it once it has read the line', async () => {
    const stream = new PassThrough();
    stream.write(Buffer.from('one\n'));

    const line = textOf(await readProtectedLine(stream, 64, unaborted()));
    await nextTurn();

    expect({
      line,
      readable: stream.listenerCount('readable'),
      data: stream.listenerCount('data'),
      paused: stream.isPaused(),
    }).toEqual({ line: 'one', readable: 0, data: 0, paused: true });
  });
});

const ownedLines = async (typed: string, limit: number, reads: number) => {
  const stream = new PassThrough();
  stream.write(Buffer.from(typed));
  const results: unknown[] = [];
  for (let read = 0; read < reads; read += 1) {
    const result = await readOwnedProtectedLine({ stream, limit, signal: unaborted() });
    results.push(
      result.kind === 'line' ? { ...result, bytes: result.bytes.toString('utf8') } : result.kind,
    );
  }
  return results;
};

describe('an owned protected line read', () => {
  it('ends a line at CR or LF and keeps the rest of the chunk for the next read', async () => {
    expect(await ownedLines('one\rtwo\n', 64, 2)).toEqual([
      { kind: 'line', bytes: 'one' },
      { kind: 'line', bytes: 'two' },
    ]);
  });

  it('reads a new chunk once a read has used every byte kept from the last one', async () => {
    const stream = new PassThrough();
    stream.write(Buffer.from('one\rtwo\r'));
    const lines = [
      await readOwnedProtectedLine({ stream, limit: 64, signal: unaborted() }),
      await readOwnedProtectedLine({ stream, limit: 64, signal: unaborted() }),
    ];
    stream.end(Buffer.from('three\r'));
    lines.push(await readOwnedProtectedLine({ stream, limit: 64, signal: unaborted() }));

    expect(
      lines.map((line) => (line.kind === 'line' ? line.bytes.toString('utf8') : line.kind)),
    ).toEqual(['one', 'two', 'three']);
  });

  it('stops at its limit, discards the typing up to the Enter after it, and keeps none of that chunk', async () => {
    const stream = new PassThrough();
    const chunk = Buffer.from('abcdef');
    stream.write(chunk);

    const reading = readOwnedProtectedLine({ stream, limit: 3, signal: unaborted() });
    stream.write(Buffer.from('xy\r'));
    const first = await reading;
    stream.end(Buffer.from('gh\n'));
    const second = await readOwnedProtectedLine({ stream, limit: 64, signal: unaborted() });

    expect({
      first: first.kind,
      second: second.kind === 'line' ? second.bytes.toString() : second.kind,
      chunk: zeroed(chunk),
    }).toEqual({
      first: 'limit',
      second: 'gh',
      chunk: true,
    });
  });

  it('refuses the unterminated line when the input ends', async () => {
    const stream = new PassThrough();
    stream.end(Buffer.from('tail'));

    const result = await readOwnedProtectedLine({ stream, limit: 64, signal: unaborted() });

    expect(result.kind).toBe('ended');
  });

  it('cancels on Ctrl-C and keeps none of the rest of that chunk', async () => {
    const stream = new PassThrough();
    stream.write(Buffer.from('ab\u0003cd\n'));

    const first = await readOwnedProtectedLine({ stream, limit: 64, signal: unaborted() });
    stream.end(Buffer.from('ef\n'));
    const second = await readOwnedProtectedLine({ stream, limit: 64, signal: unaborted() });

    expect({
      first,
      second: second.kind === 'line' ? second.bytes.toString('utf8') : second.kind,
    }).toEqual({ first: { kind: 'cancelled' }, second: 'ef' });
  });

  it('cancels when its signal aborts while it waits', async () => {
    const stream = new PassThrough();
    const controller = new AbortController();

    const reading = readOwnedProtectedLine({ stream, limit: 64, signal: controller.signal });
    controller.abort();

    expect(await reading).toEqual({ kind: 'cancelled' });
  });
});

describe('stripping one newline from piped secret input', () => {
  it.each([
    ['one trailing newline', 'secret\n', 'secret'],
    ['only the last of two trailing newlines', 'secret\n\n', 'secret\n'],
    ['nothing from input without a trailing newline', 'secret', 'secret'],
    ['only the newline of a trailing CRLF', 'secret\r\n', 'secret\r'],
    ['nothing from empty input', '', ''],
  ])('removes %s', (_case, input, expected) => {
    expect(stripOneNewline(Buffer.from(input)).toString('utf8')).toBe(expected);
  });
});

const prompt = 'Type yes: ';

const echoedAnswer = async (input: {
  readonly typed: readonly Buffer[];
  readonly byteLimit?: number;
  readonly resizedWith?: { readonly columns: number; readonly thenTyped: string };
  readonly after?: (terminal: TypedTerminal) => void;
}) => {
  const terminal = new TypedTerminal([]);
  const shown = written((chunk) => {
    if (input.resizedWith !== undefined && chunk === `\n${shownAgainNotice}${prompt}`) {
      const { thenTyped } = input.resizedWith;
      onceTheCommandReads(terminal, () => {
        terminal.push(Buffer.from(thenTyped));
      });
    }
    if (chunk !== prompt) return;
    onceTheCommandReads(terminal, () => {
      if (input.resizedWith !== undefined) terminalSize.columns = input.resizedWith.columns;
      for (const chunk of input.typed) terminal.push(chunk);
      if (input.after !== undefined) setImmediate(() => input.after?.(terminal));
    });
  });
  const terminalSize = Object.assign(shown.stream, { rows: 24, columns: 80 });
  const read: EchoedAnswer = await Effect.runPromise(
    WatchedScreen.whileAsking(shown.stream, (screen) => {
      screen.showNew({ counted: prompt, whole: prompt });
      return echoedAnswerAfterPrompt({
        stream: terminal,
        output: shown.stream,
        prompt,
        typedAheadShown: false,
        echo: { limit: 8, screen },
        byteLimit: input.byteLimit ?? 64,
      });
    }),
  );
  const answer = read.kind === 'answered' ? read : { kind: read.kind };
  return { answer, shown: shown.text() };
};

describe('an echoed answer read after its prompt edits and bounds the typed answer', () => {
  it('takes the trimmed line typed after the prompt and shows each character', async () => {
    expect(await echoedAnswer({ typed: [Buffer.from('  yes \r')] })).toEqual({
      answer: { kind: 'answered', answer: 'yes' },
      shown: `${prompt}  yes \n`,
    });
  });

  it('takes an answer typed across several chunks', async () => {
    expect(
      (await echoedAnswer({ typed: [Buffer.from('y'), Buffer.from('es'), Buffer.from('\n')] }))
        .answer,
    ).toEqual({ kind: 'answered', answer: 'yes' });
  });

  it('takes an answer whose characters arrive in separate reads', async () => {
    expect(
      (
        await echoedAnswer({
          typed: [Buffer.from('y')],
          after: (terminal) => {
            terminal.push(Buffer.from('es\r'));
          },
        })
      ).answer,
    ).toEqual({ kind: 'answered', answer: 'yes' });
  });

  it('removes a whole multi-byte character on backspace and takes the corrected answer, without redrawing a line that never showed it', async () => {
    expect(await echoedAnswer({ typed: [Buffer.from(`yeé${backspace}s\r`)] })).toEqual({
      answer: { kind: 'answered', answer: 'yes' },
      shown: `${prompt}yes\n`,
    });
  });

  it('redraws the line without the character a backspace removed', async () => {
    expect(await echoedAnswer({ typed: [Buffer.from(`yex${backspace}s\r`)] })).toEqual({
      answer: { kind: 'answered', answer: 'yes' },
      shown: `${prompt}yex\r\u001b[K${prompt}yes\n`,
    });
  });

  it('shows and takes printable characters up to the tilde', async () => {
    expect(await echoedAnswer({ typed: [Buffer.from('a ~\r')] })).toEqual({
      answer: { kind: 'answered', answer: 'a ~' },
      shown: `${prompt}a ~\n`,
    });
  });

  it('refuses an answer with a character it cannot show, and shows nothing typed after that character', async () => {
    expect(await echoedAnswer({ typed: [Buffer.from('y\tes\r')] })).toEqual({
      answer: { kind: 'answer-not-shown' },
      shown: `${prompt}y\n`,
    });
  });

  it('refuses an answer longer than it shows, though within its byte limit', async () => {
    expect(await echoedAnswer({ typed: [Buffer.from('abcdefghi\r')] })).toEqual({
      answer: { kind: 'answer-not-shown' },
      shown: `${prompt}abcdefgh\n`,
    });
  });

  it('asks again, and takes only the answer typed then, once a backspace cannot be redrawn on a resized terminal', async () => {
    expect(
      await echoedAnswer({
        typed: [Buffer.from(`ab${backspace}cd\r`)],
        resizedWith: { columns: 40, thenTyped: 'yes\r' },
      }),
    ).toEqual({
      answer: { kind: 'answered', answer: 'yes' },
      shown: `${prompt}ab\n${shownAgainNotice}${prompt}yes\n`,
    });
  });

  it('takes an answer exactly at its byte limit', async () => {
    expect((await echoedAnswer({ typed: [Buffer.from('yes\r')], byteLimit: 3 })).answer).toEqual({
      kind: 'answered',
      answer: 'yes',
    });
  });

  it('refuses an answer typed past its byte limit as not shown, even after a backspace', async () => {
    expect(
      (await echoedAnswer({ typed: [Buffer.from(`yess${backspace}\r`)], byteLimit: 3 })).answer,
    ).toEqual({ kind: 'answer-not-shown' });
  });

  it.each([
    ['Ctrl-C', '\u0003'],
    ['Ctrl-D', '\u0004'],
  ])('declines on %s', async (_key, key) => {
    expect((await echoedAnswer({ typed: [Buffer.from(`ye${key}s\r`)] })).answer).toEqual({
      kind: 'declined',
    });
  });

  it('declines when the input ends before the line does', async () => {
    expect(
      (
        await echoedAnswer({
          typed: [Buffer.from('ye')],
          after: (terminal) => {
            terminal.push(null);
          },
        })
      ).answer,
    ).toEqual({ kind: 'declined' });
  });

  it('reports the answer unreadable when the input fails before the line ends', async () => {
    expect(
      (
        await echoedAnswer({
          typed: [Buffer.from('ye')],
          after: (terminal) => {
            terminal.destroy(new Error('EIO'));
          },
        })
      ).answer,
    ).toEqual({ kind: 'unreadable' });
  });
});

describe('an echoed answer read after its prompt when it is interrupted', () => {
  it('stops reading and leaves what is typed afterwards unread', async () => {
    const terminal = new TypedTerminal([]);
    const reading = new Promise<void>((resolve) => {
      onceTheCommandReads(terminal, resolve);
    });
    const fiber = Effect.runFork(
      WatchedScreen.whileAsking(written().stream, (screen) =>
        echoedAnswerAfterPrompt({
          stream: terminal,
          output: written().stream,
          prompt,
          typedAheadShown: false,
          echo: { limit: 8, screen },
          byteLimit: 64,
        }),
      ),
    );
    await reading;

    await Effect.runPromise(Fiber.interrupt(fiber));
    terminal.push(Buffer.from('yes\r'));

    expect({
      readable: terminal.listenerCount('readable'),
      unread: terminal.readableLength,
    }).toEqual({ readable: 0, unread: 4 });
  });
});

describe('an echoed answer read after its prompt leaves no copy of what was typed', () => {
  const answer = 'qzxwv';

  it.each([
    ['answered', [`${answer}\r`], undefined, 8, 'answered'],
    [
      'refused as longer than its byte limit',
      [`${answer}${answer}\r`],
      undefined,
      8,
      'answer-not-shown',
    ],
    [
      'refused as longer than the prompt shows',
      [`${answer}${answer}\r`],
      undefined,
      64,
      'answer-not-shown',
    ],
    ['declined with Ctrl-C', [`${answer}\u0003`], undefined, 8, 'declined'],
    ['declined when the input ends', [answer], 'end', 8, 'declined'],
    ['unreadable when the input fails', [answer], 'fail', 8, 'unreadable'],
  ] as const)('when the answer is %s', async (_outcome, typed, ending, byteLimit, kind) => {
    const chunks = typed.map((text) => Buffer.from(text));
    const arrays = trackTypedByteArrays(answer);
    let read: Awaited<ReturnType<typeof echoedAnswer>>;
    try {
      read = await echoedAnswer({
        typed: chunks,
        byteLimit,
        ...(ending === undefined
          ? {}
          : {
              after: (terminal: TypedTerminal) => {
                if (ending === 'end') terminal.push(null);
                else terminal.destroy(new Error('EIO'));
              },
            }),
      });
    } finally {
      arrays.stop();
    }
    const counts = arrays.counts();

    expect({
      kind: read.answer.kind,
      chunks: chunks.every(zeroed),
      unwiped: counts.unwiped,
    }).toEqual({ kind, chunks: true, unwiped: 0 });
    expect(counts.tracked).toBeGreaterThan(0);
  });
});
