import { createHash, randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import { Secret } from '@stendar/control/resources';
import {
  echoedAnswerAfterPrompt,
  readCommandSecret,
  readProtectedLine,
  readRawTerminalLine,
  stillArrivingMessage,
  wipedOnFailure,
  withProtectedTerminalPrompt,
  type SecretInputStream,
  type SecretRead,
  widenTerminalQuietWindow,
} from '../src/integration/secret-input.js';
import {
  cancelledSecretText,
  PipedInput,
  trackSecretAllocations,
  trackSecretBuffers,
  trackTypedByteArrays,
  TypedTerminal,
  UnreadInput,
  UnrestorableTerminal,
  onceTheCommandReads,
  written,
} from './passphrase-terminal-harness.js';
import {
  advancedPastDrainLimit,
  drainLimitMilliseconds,
  fakeStreamingTimers,
  StreamingTerminal,
} from './streaming-terminal.js';
import {
  harnessProcessId,
  harnessTestBound,
  inCookedMode,
  processWaitingOrGone,
  realTerminalReason,
  runHarnessAtTerminal,
  scriptAvailable,
  type PtyRun,
  signalOnceReady,
  waitingRecheckMilliseconds,
  type SignalOnceReady,
} from './pty-driver.js';
import { recordProcess } from '@stendar/control/resources/process-signal';

const terminalQuietMilliseconds = 50;

const protectedTerminalRefusal =
  'A protected terminal is required. Pass the secret on stdin or with --secret-fd.';
const typedSecret = randomBytes(16).toString('hex');
const harness = fileURLToPath(new URL('./protected-prompt-pty-harness.ts', import.meta.url));
const promptBoundMilliseconds = 15_000;
const testBoundMilliseconds = Number(harnessTestBound(promptBoundMilliseconds));
const outputStallMilliseconds = 400;
const rawStateAtEachWrite = (terminal: SecretInputStream) => {
  const states: { readonly text: string; readonly raw: boolean }[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      states.push({ text: String(chunk), raw: terminal.isRaw === true });
      callback();
    },
  });
  return { stream, states };
};

const readAtTerminal = (stdin: SecretInputStream, stderr: Writable): Promise<SecretRead> =>
  Effect.runPromise(
    readCommandSecret({
      stdin,
      stderr,
      stdinIsTTY: true,
      secretFd: undefined,
      login: true,
      prompt: 'Login passphrase: ',
      readFileDescriptor: () => {
        throw new Error('this read uses the terminal');
      },
      readLimit: 8192,
    }),
  );

class UnprotectedTerminal extends UnreadInput {
  isRaw = false;
  readonly rawModes: boolean[] = [];
  constructor(private readonly onRaw: () => void) {
    super();
  }
  setRawMode(mode: boolean): this {
    this.rawModes.push(mode);
    if (mode) this.onRaw();
    return this;
  }
}

describe('the protected terminal secret prompt', () => {
  it('publishes the prompt only after the terminal reports raw mode, then restores the prior mode', async () => {
    const terminal = new TypedTerminal([typedSecret]);
    const output = rawStateAtEachWrite(terminal);

    const read = await readAtTerminal(terminal, output.stream);

    expect(read.kind === 'secret' && read.reveal((text) => text)).toBe(typedSecret);
    expect(output.states).toEqual([
      { text: 'Login passphrase: ', raw: true },
      { text: '\n', raw: true },
    ]);
    expect(terminal.rawModes).toEqual([true, false]);
    expect(terminal.isRaw).toBe(false);
  });

  it('takes Ctrl-D as a byte of the secret, because only Ctrl-C cancels a secret prompt', async () => {
    const terminal = new TypedTerminal(['ab\u0004cd']);
    const output = written();

    const read = await readAtTerminal(terminal, output.stream);

    expect(read.kind === 'secret' && read.reveal((text) => text)).toBe('ab\u0004cd');
    expect(output.text()).toBe('Login passphrase: \n');
  });

  it.each([
    ['leaves the terminal mode unchanged', () => undefined],
    [
      'throws',
      () => {
        throw new Error('the terminal mode could not be changed');
      },
    ],
  ])(
    'refuses with the protected-terminal refusal, writes no prompt, leaves the typing unread, and restores the prior mode when switching to raw mode %s',
    async (_name, onRaw) => {
      const terminal = new UnprotectedTerminal(onRaw);
      const output = rawStateAtEachWrite(terminal);

      const read = await readAtTerminal(terminal, output.stream);

      expect(read).toEqual({ kind: 'rejected', message: protectedTerminalRefusal });
      expect(output.states).toEqual([]);
      expect(terminal.reads).toBe(0);
      expect(terminal.isRaw).toBe(false);
      expect(terminal.rawModes).toEqual([true, false]);
    },
  );
});

const typeAtEachPrompt = (input: {
  readonly caller: 'unlock' | 'login';
  readonly prompts: readonly string[];
}): Promise<PtyRun> => {
  let cursor = 0;
  let next = 0;
  return runHarnessAtTerminal({
    harness,
    args: (reportPath) => [input.caller, reportPath, String(outputStallMilliseconds)],
    boundMilliseconds: promptBoundMilliseconds,
    onTranscript: (transcript, type) => {
      for (let prompt = input.prompts[next]; prompt !== undefined; prompt = input.prompts[next]) {
        const index = transcript.indexOf(prompt, cursor);
        if (index < 0) return;
        cursor = index + prompt.length;
        type(`${typedSecret}\r`);
        next += 1;
      }
    },
  });
};

const typedSecretDigest = createHash('sha256').update(typedSecret).digest('hex');

const signalledAtFirstPrompt = (input: {
  readonly caller: 'unlock' | 'login';
  readonly prompt: string;
  readonly signal: NodeJS.Signals;
}): Promise<PtyRun & { readonly sent: boolean }> => {
  let send: SignalOnceReady | undefined;
  return runHarnessAtTerminal({
    harness,
    args: (reportPath) => [input.caller, reportPath, '0'],
    boundMilliseconds: promptBoundMilliseconds,
    terminalModeAfterExit: true,
    onTranscript: (transcript) => {
      const pid = harnessProcessId(transcript);
      if (send !== undefined || pid === undefined || !transcript.includes(input.prompt)) return;
      const owned = recordProcess(pid);
      if (owned === undefined) return;
      send = signalOnceReady({
        owned,
        signal: input.signal,
        ready: processWaitingOrGone,
        recheckMilliseconds: waitingRecheckMilliseconds,
      });
    },
  })
    .then((run) => ({ ...run, sent: send?.sent() ?? false }))
    .finally(() => send?.cancel());
};

const terminationRows = [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] as const;

const passphrasePrompts = [
  ['unlock', 'Unlock passphrase: '],
  ['login', 'Login passphrase: '],
] as const;

const rawLine = (
  stream: SecretInputStream,
  output: Writable,
  typedAhead: 'keep' | 'discard',
): Promise<string> =>
  Effect.runPromise(
    readRawTerminalLine({
      stream,
      output,
      prompt: 'Type it: ',
      shownAs: { kind: 'hidden' },
      limit: 64,
      wait: undefined,
      refusals: { unavailable: 'unavailable', unreadable: 'unreadable' },
      typedAhead,
    }),
  ).then((line) =>
    Buffer.isBuffer(line)
      ? line.toString('utf8')
      : line.kind === 'rejected'
        ? `rejected: ${line.message}`
        : line.kind,
  );

describe('a protected terminal line read that discards typed-ahead input', () => {
  it('discards a line an earlier read in the same command kept back, and reads only what is typed after its prompt', async () => {
    const terminal = new TypedTerminal(['first', 'typed-ahead']);
    expect(await rawLine(terminal, written().stream, 'keep')).toBe('first');

    const prompted = written(() => {
      onceTheCommandReads(terminal, () => {
        terminal.push(Buffer.from('typed-after\r'));
      });
    });
    expect(await rawLine(terminal, prompted.stream, 'discard')).toBe('typed-after');
    expect(prompted.text()).toBe('Type it: \n');
  });
});

const promptedOnceQuiet = {
  promptBeforeQuiet: '',
  promptOnceQuiet: 'Type it: ',
  line: 'typed-after',
};

const promptTimesWhenWidenedTo = async (widenedTo: number, waited: number) => {
  fakeStreamingTimers();
  widenTerminalQuietWindow(widenedTo);
  try {
    const terminal = new TypedTerminal([]);
    const prompted = written();
    const line = rawLine(terminal, prompted.stream, 'discard');
    await vi.advanceTimersByTimeAsync(waited - 1);
    const promptBeforeQuiet = prompted.text();
    await vi.advanceTimersByTimeAsync(2);
    const promptOnceQuiet = prompted.text();
    terminal.push(Buffer.from('typed-after\r'));
    return { promptBeforeQuiet, promptOnceQuiet, line: await line };
  } finally {
    widenTerminalQuietWindow(terminalQuietMilliseconds);
  }
};

describe('a protected terminal line read while typed-ahead input keeps arriving', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not take the terminal as quiet when input it has not read yet arrived as the quiet window ended, and discards that input', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);
    const prompted = written();
    const line = rawLine(terminal, prompted.stream, 'discard');

    await vi.advanceTimersByTimeAsync(terminalQuietMilliseconds);
    terminal.push(Buffer.from('typed-ahead\r'));
    await vi.advanceTimersByTimeAsync(1);
    const promptWhileUnread = prompted.text();
    await vi.advanceTimersByTimeAsync(terminalQuietMilliseconds + 1);
    terminal.push(Buffer.from('typed-after\r'));

    expect({ promptWhileUnread, line: await line, prompt: prompted.text() }).toEqual({
      promptWhileUnread: '',
      line: 'typed-after',
      prompt: '\r\u001b[KType it: \n',
    });
  });

  it.each([
    ['narrower than its least quiet window', 0, terminalQuietMilliseconds],
    ['wider than half its drain limit', 10 * drainLimitMilliseconds, drainLimitMilliseconds / 2],
  ])(
    'keeps its quiet window within its bounds when asked for one %s',
    async (_asked, widenedTo, waited) => {
      expect(await promptTimesWhenWidenedTo(widenedTo, waited)).toEqual(promptedOnceQuiet);
    },
  );

  it('waits a widened quiet window before its prompt', async () => {
    const widened = 3 * terminalQuietMilliseconds;

    expect(await promptTimesWhenWidenedTo(widened, widened)).toEqual(promptedOnceQuiet);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses to widen its quiet window to %s',
    (widenedTo) => {
      expect(() => widenTerminalQuietWindow(widenedTo)).toThrow(RangeError);
    },
  );

  it('refuses before writing its prompt, and closes the terminal, when input keeps arriving for over a second without a pause', async () => {
    fakeStreamingTimers();
    const terminal = new StreamingTerminal('typed-ahead\r');
    const prompted = written();
    try {
      const line = await advancedPastDrainLimit(rawLine(terminal, prompted.stream, 'discard'));

      expect({ line, prompt: prompted.text(), closed: terminal.destroyed }).toEqual({
        line: `rejected: ${stillArrivingMessage}`,
        prompt: '',
        closed: true,
      });
    } finally {
      terminal.stopStreaming();
    }
  });
});

describe('the protected terminal secret prompt when the terminal mode cannot be restored', () => {
  it('leaves no copy of the typed passphrase in memory when restoring the prior mode throws after the read', async () => {
    const terminal = new UnrestorableTerminal([typedSecret]);
    const tracking = trackSecretAllocations(typedSecret);
    const exit = await Effect.runPromiseExit(
      readCommandSecret({
        stdin: terminal,
        stderr: written().stream,
        stdinIsTTY: true,
        secretFd: undefined,
        login: true,
        prompt: 'Login passphrase: ',
        readFileDescriptor: () => {
          throw new Error('this read uses the terminal');
        },
        readLimit: 8192,
      }),
    ).finally(tracking.stop);

    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(tracking.counts().tracked).toBeGreaterThan(0);
    expect(tracking.counts().unwiped).toBe(0);
  });

  it('leaves no copy of a confirmation typed ahead of its prompt when restoring the prior mode throws after the first read', async () => {
    const terminal = new UnrestorableTerminal([`${typedSecret}\r${typedSecret}`]);
    const tracking = trackSecretAllocations(typedSecret);
    const exit = await Effect.runPromiseExit(
      readCommandSecret({
        stdin: terminal,
        stderr: written().stream,
        stdinIsTTY: true,
        secretFd: undefined,
        login: true,
        prompt: 'Login passphrase: ',
        readFileDescriptor: () => {
          throw new Error('this read uses the terminal');
        },
        readLimit: 8192,
      }),
    ).finally(tracking.stop);

    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(tracking.counts().tracked).toBeGreaterThan(1);
    expect(tracking.counts().unwiped).toBe(0);
  });

  it('hands the completed read to discard and still dies when restoring the prior mode throws', async () => {
    const terminal = new UnrestorableTerminal([]);
    const completed = { kind: 'secret' } as const;
    const discarded: unknown[] = [];

    const exit = await Effect.runPromiseExit(
      withProtectedTerminalPrompt({
        stream: terminal,
        output: written().stream,
        prompt: 'Login passphrase: ',
        refusal: { kind: 'rejected' } as const,
        typedAhead: { kind: 'keep' },
        read: Effect.succeed(completed),
        discard: (read) => {
          discarded.push(read);
        },
      }),
    );

    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(discarded).toEqual([completed]);
  });
});

describe('a protected terminal secret read that is interrupted', () => {
  it('ends the prompt line when the read is interrupted while the prompt waits', async () => {
    const terminal = new TypedTerminal([]);
    const prompted = written();
    try {
      const fiber = Effect.runFork(
        readCommandSecret({
          stdin: terminal,
          stderr: prompted.stream,
          stdinIsTTY: true,
          secretFd: undefined,
          login: true,
          prompt: 'Login passphrase: ',
          readFileDescriptor: () => {
            throw new Error('this read uses the terminal');
          },
          readLimit: 8192,
        }),
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
      await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
    } finally {
      terminal.destroy();
    }

    expect(prompted.text()).toBe('Login passphrase: \n');
  });

  it.each([
    ['with a prompt timeout', { milliseconds: 60_000, message: 'timed out' }],
    ['without a prompt timeout', undefined],
  ] as const)(
    'stops reading when the read is interrupted and copies no line typed after it, %s',
    async (_wait, terminalWait) => {
      const terminal = new TypedTerminal([]);
      const late = Buffer.from(`${typedSecret}\r${typedSecret}\r`);
      const tracking = trackSecretAllocations(typedSecret);
      try {
        const fiber = Effect.runFork(
          readCommandSecret({
            stdin: terminal,
            stderr: written().stream,
            stdinIsTTY: true,
            secretFd: undefined,
            login: true,
            prompt: 'Login passphrase: ',
            readFileDescriptor: () => {
              throw new Error('this read uses the terminal');
            },
            readLimit: 8192,
            ...(terminalWait === undefined ? {} : { terminalWait }),
          }),
        );
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
        const exit = await Effect.runPromise(
          Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))),
        );
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        terminal.push(late);
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });
      } finally {
        tracking.stop();
        late.fill(0);
        terminal.destroy();
      }
      expect(tracking.counts()).toMatchObject({ tracked: 0, unwiped: 0 });
    },
  );

  it.each([
    ['with a prompt timeout', { milliseconds: 60_000, message: 'timed out' }],
    ['without a prompt timeout', undefined],
  ] as const)(
    'leaves no copy of a line, or of the input typed after it, when the interruption lands after the read took them from the terminal, %s',
    async (_wait, terminalWait) => {
      const entered = randomBytes(16).toString('hex');
      const typedAhead = randomBytes(16).toString('hex');
      const chunk = Buffer.from(`${entered}\r${typedAhead}\r`);
      const terminal = new TypedTerminal([]);
      const trackEntered = trackSecretAllocations(entered);
      const trackTypedAhead = trackSecretAllocations(typedAhead);
      try {
        const fiber = Effect.runFork(
          readCommandSecret({
            stdin: terminal,
            stderr: written().stream,
            stdinIsTTY: true,
            secretFd: undefined,
            login: true,
            prompt: 'Login passphrase: ',
            readFileDescriptor: () => {
              throw new Error('this read uses the terminal');
            },
            readLimit: 8192,
            ...(terminalWait === undefined ? {} : { terminalWait }),
          }),
        );
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
        terminal.push(chunk);
        process.nextTick(() => {
          Effect.runFork(Fiber.interrupt(fiber));
        });
        const exit = await Effect.runPromise(Fiber.await(fiber));
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      } finally {
        trackTypedAhead.stop();
        trackEntered.stop();
        chunk.fill(0);
        terminal.destroy();
      }
      expect(trackEntered.counts().tracked).toBeGreaterThan(0);
      expect(trackEntered.counts().unwiped).toBe(0);
      expect(trackTypedAhead.counts().tracked).toBeGreaterThan(0);
      expect(trackTypedAhead.counts().unwiped).toBe(0);
    },
  );
});

describe('the protected terminal secret prompt on a real terminal', () => {
  it(
    'never echoes an unlock passphrase typed the moment each prompt appears, even when terminal output is slow',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });
      const prompts = ['Unlock passphrase: ', 'Confirm unlock passphrase: '];

      const run = await typeAtEachPrompt({ caller: 'unlock', prompts });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toEqual({ kind: 'unlock', sha256: typedSecretDigest });
      for (const prompt of prompts) expect(run.transcript).toContain(prompt);
      expect(run.transcript).not.toContain(typedSecret);
    },
    testBoundMilliseconds,
  );

  it(
    'never echoes a new login passphrase typed the moment each prompt appears, even when terminal output is slow',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });
      const prompts = ['Login passphrase: ', 'Confirm login passphrase: '];

      const run = await typeAtEachPrompt({ caller: 'login', prompts });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toEqual({ kind: 'secret', sha256: typedSecretDigest });
      for (const prompt of prompts) expect(run.transcript).toContain(prompt);
      expect(run.transcript).not.toContain(typedSecret);
    },
    testBoundMilliseconds,
  );
});

const readPiped = (
  stdin: SecretInputStream,
  options: { readonly newPassphrase?: boolean; readonly readLimit?: number } = {},
): Promise<SecretRead> =>
  Effect.runPromise(
    readCommandSecret({
      stdin,
      stderr: written().stream,
      stdinIsTTY: false,
      secretFd: undefined,
      login: true,
      ...(options.newPassphrase === undefined ? {} : { newPassphrase: options.newPassphrase }),
      readFileDescriptor: () => {
        throw new Error('this read uses stdin');
      },
      readLimit: options.readLimit ?? 8192,
    }),
  );

describe('the protected terminal secret prompt on a real terminal when the command is signalled', () => {
  it.for(
    passphrasePrompts.flatMap(([caller, prompt]) =>
      terminationRows.map(([signal, status]) => ({ caller, signal, status, prompt })),
    ),
  )(
    'exits the $caller passphrase prompt by itself on $signal with status $status and the terminal back in cooked mode',
    { timeout: testBoundMilliseconds },
    async ({ caller, signal, status, prompt }, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await signalledAtFirstPrompt({ caller, prompt, signal });

      expect(run.sent, run.transcript).toBe(true);
      expect(run.code, run.transcript).toBe(status);
      expect(run.report, run.transcript).toBeUndefined();
      expect(inCookedMode(run.terminalModeAfterExit), run.terminalModeAfterExit).toBe(true);
    },
  );
});

describe('a secret read from piped stdin', () => {
  it.each([
    ['in one chunk', 'paced', 1],
    ['split across chunks that arrive one at a time', 'paced', 3],
    ['split across chunks that are all waiting before the read', 'buffered', 3],
  ] as const)(
    'returns the secret and leaves no copy of it once wiped, %s',
    async (_shape, arrival, pieces) => {
      const secret = randomBytes(32).toString('hex');
      const text = `${secret}\n`;
      const size = Math.ceil(text.length / pieces);
      const chunks = Array.from({ length: pieces }, (_, index) =>
        Buffer.from(text.slice(index * size, (index + 1) * size)),
      );
      const stdin = new PipedInput(chunks, 'end', arrival);
      const tracking = trackSecretBuffers(secret);
      const counts: number[] = [];
      try {
        const read = await readPiped(stdin);
        expect(read.kind).toBe('secret');
        if (read.kind !== 'secret') return;
        expect(read.reveal((text) => text)).toBe(secret);
        counts.push(tracking.holding());
        read.wipe();
        counts.push(tracking.holding());
      } finally {
        tracking.stop();
      }
      expect(counts[0]).toBeGreaterThan(0);
      expect(counts[1]).toBe(0);
      expect(stdin.zeroed()).toBe(true);
    },
  );

  it.each([
    [
      'refuses bytes that are not UTF-8',
      { newPassphrase: true },
      (secret: string) => [Buffer.from(secret), Buffer.from([0xff, 0x0a])],
      'end',
      'invalid-secret: invalid-unicode',
    ],
    [
      'refuses input over the bound',
      { readLimit: 48 },
      (secret: string) => [Buffer.from(`${secret}${secret}\n`)],
      'end',
      'invalid-secret: too-long',
    ],
    [
      'cannot finish reading the stream',
      {},
      (secret: string) => [Buffer.from(secret)],
      'fail',
      'The secret could not be read. Pass the secret on stdin or with --secret-fd.',
    ],
  ] as const)(
    'leaves no copy of the secret when it %s',
    async (_refusal, options, chunksOf, after, message) => {
      const secret = randomBytes(16).toString('hex');
      const stdin = new PipedInput(chunksOf(secret), after);
      const tracking = trackSecretBuffers(secret);
      try {
        expect(await readPiped(stdin, options)).toEqual({ kind: 'rejected', message });
      } finally {
        tracking.stop();
      }
      expect(tracking.holding()).toBe(0);
      expect(stdin.zeroed()).toBe(true);
    },
  );

  it.each([
    ['in one chunk', 'paced', 1],
    ['across chunks that are all waiting before the read', 'buffered', 3],
  ] as const)(
    'stops reading a stream that does not end once the input passes the bound, and leaves no copy of it, %s',
    async (_shape, arrival, pieces) => {
      const secret = randomBytes(16).toString('hex');
      const chunks = Array.from({ length: pieces }, () => Buffer.from(`${secret}${secret}`));
      const stdin = new PipedInput(chunks, 'wait', arrival);
      const tracking = trackSecretBuffers(secret);
      try {
        expect(await readPiped(stdin, { readLimit: 48 })).toEqual({
          kind: 'rejected',
          message: 'invalid-secret: too-long',
        });
      } finally {
        tracking.stop();
      }
      expect(stdin.destroyed).toBe(true);
      expect(tracking.holding()).toBe(0);
      expect(stdin.zeroed()).toBe(true);
    },
  );
});

describe('a secret held while a later read runs', () => {
  it.each([
    ['dies', Effect.die(new Error('the terminal mode could not be restored'))],
    ['is interrupted', Effect.interrupt],
  ])('is wiped when the later read %s', async (_ending, later) => {
    const bytes = Buffer.from(typedSecret);
    const held = Secret.adopt(bytes);

    const exit = await Effect.runPromiseExit(later.pipe(wipedOnFailure(held)));

    expect(Exit.isFailure(exit)).toBe(true);
    expect({ wiped: held.wiped, zeroed: bytes.every((byte) => byte === 0) }).toEqual({
      wiped: true,
      zeroed: true,
    });
  });

  it('stays readable when the later read succeeds', async () => {
    const held = Secret.adopt(Buffer.from(typedSecret));

    const later = await Effect.runPromise(Effect.succeed('confirmed').pipe(wipedOnFailure(held)));

    expect({ later, held: held.reveal((text) => text) }).toEqual({
      later: 'confirmed',
      held: typedSecret,
    });
  });
});

const zeroed = (bytes: Buffer): boolean => bytes.every((byte) => byte === 0);

const typedOnceReading = (terminal: TypedTerminal, then: () => void) =>
  written((chunk) => {
    if (chunk === 'Login passphrase: ') onceTheCommandReads(terminal, then);
  });

describe('the protected terminal secret prompt wipes the typed bytes it collected', () => {
  it.each([
    ['ends the line', `${typedSecret}\r`, 'secret'],
    ['cancels it with Ctrl-C', `${typedSecret}\u0003`, 'rejected'],
    ['types past the read limit', typedSecret.repeat(600), 'rejected'],
  ] as const)(
    'when the person %s, wiping the chunk it read and every array it typed into',
    async (_typing, typed, kind) => {
      const terminal = new TypedTerminal([]);
      const chunk = Buffer.from(typed);
      const arrays = trackTypedByteArrays(typedSecret);
      let read: SecretRead;
      try {
        read = await readAtTerminal(
          terminal,
          typedOnceReading(terminal, () => {
            terminal.push(chunk);
          }).stream,
        );
      } finally {
        arrays.stop();
      }
      if (read.kind === 'secret') read.wipe();

      expect({ kind: read.kind, chunk: zeroed(chunk), ...arrays.counts() }).toEqual({
        kind,
        chunk: true,
        tracked: 1,
        unwiped: 0,
      });
    },
  );

  it.each([
    [
      'ends',
      (terminal: TypedTerminal) => {
        terminal.push(null);
      },
      'secret',
    ],
    [
      'fails',
      (terminal: TypedTerminal) => {
        terminal.destroy(new Error('EIO'));
      },
      'rejected',
    ],
  ] as const)(
    'when the terminal %s after part of a line, wiping every array it typed into',
    async (_ending, ending, kind) => {
      const terminal = new TypedTerminal([]);
      const chunk = Buffer.from(typedSecret);
      const arrays = trackTypedByteArrays(typedSecret);
      let read: SecretRead;
      try {
        read = await readAtTerminal(
          terminal,
          typedOnceReading(terminal, () => {
            terminal.push(chunk);
            setImmediate(() => ending(terminal));
          }).stream,
        );
      } finally {
        arrays.stop();
      }
      if (read.kind === 'secret') read.wipe();

      expect({ kind: read.kind, chunk: zeroed(chunk), ...arrays.counts() }).toEqual({
        kind,
        chunk: true,
        tracked: 1,
        unwiped: 0,
      });
    },
  );

  it('when the read is interrupted after part of a line, wiping every array it typed into', async () => {
    const terminal = new TypedTerminal([]);
    const chunk = Buffer.from(typedSecret);
    const arrays = trackTypedByteArrays(typedSecret);
    try {
      const fiber = Effect.runFork(
        readCommandSecret({
          stdin: terminal,
          stderr: typedOnceReading(terminal, () => {
            terminal.push(chunk);
          }).stream,
          stdinIsTTY: true,
          secretFd: undefined,
          login: true,
          prompt: 'Login passphrase: ',
          readFileDescriptor: () => {
            throw new Error('this read uses the terminal');
          },
          readLimit: 8192,
        }),
      );
      await vi.waitFor(() => {
        expect(zeroed(chunk)).toBe(true);
      });
      const exit = await Effect.runPromise(
        Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))),
      );
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    } finally {
      arrays.stop();
      terminal.destroy();
    }

    expect(arrays.counts()).toEqual({ tracked: 1, unwiped: 0 });
  });
});

describe('a protected terminal line read that discards typed-ahead input wipes what it discards', () => {
  it('wipes the input typed before its prompt and reads only the line typed after it', async () => {
    const terminal = new TypedTerminal([]);
    const typedAhead = Buffer.from(`${typedSecret}\r`);
    terminal.push(typedAhead);
    const prompted = written((chunk) => {
      if (chunk === 'Type it: ') {
        onceTheCommandReads(terminal, () => {
          terminal.push(Buffer.from('typed-after\r'));
        });
      }
    });

    const line = await rawLine(terminal, prompted.stream, 'discard');

    expect({ line, typedAhead: zeroed(typedAhead) }).toEqual({
      line: 'typed-after',
      typedAhead: true,
    });
  });

  it('wipes the input that reached the terminal as its prompt appeared and reads only the line typed after it', async () => {
    const terminal = new TypedTerminal([]);
    const withPrompt = Buffer.from(`${typedSecret}\r`);
    const prompted = written((chunk) => {
      if (chunk !== 'Type it: ') return;
      terminal.push(withPrompt);
      onceTheCommandReads(terminal, () => {
        terminal.push(Buffer.from('typed-after\r'));
      });
    });

    const line = await rawLine(terminal, prompted.stream, 'discard');

    expect({ line, withPrompt: zeroed(withPrompt) }).toEqual({
      line: 'typed-after',
      withPrompt: true,
    });
  });

  it('cancels without its prompt, wipes the input, and closes the terminal when Ctrl-C was typed ahead of it', async () => {
    const terminal = new TypedTerminal([]);
    const typedAhead = Buffer.from(`${typedSecret}\u0003`);
    terminal.push(typedAhead);
    const prompted = written();

    const line = await rawLine(terminal, prompted.stream, 'discard');

    expect({
      line,
      prompt: prompted.text(),
      typedAhead: zeroed(typedAhead),
      closed: terminal.destroyed,
    }).toEqual({
      line: `rejected: ${cancelledSecretText}`,
      prompt: '',
      typedAhead: true,
      closed: true,
    });
  });

  it('cancels, wipes the input, and closes the terminal when Ctrl-C reached the terminal as its prompt appeared', async () => {
    const terminal = new TypedTerminal([]);
    const withPrompt = Buffer.from(`${typedSecret}\u0003`);
    const prompted = written((chunk) => {
      if (chunk === 'Type it: ') terminal.push(withPrompt);
    });

    const line = await rawLine(terminal, prompted.stream, 'discard');

    expect({
      line,
      prompt: prompted.text(),
      withPrompt: zeroed(withPrompt),
      closed: terminal.destroyed,
    }).toEqual({
      line: `rejected: ${cancelledSecretText}`,
      prompt: 'Type it: \n',
      withPrompt: true,
      closed: true,
    });
  });
});

describe('an echoed answer read after its prompt', () => {
  it('wipes the bytes an earlier read kept back and takes none of them as the answer', async () => {
    const terminal = new TypedTerminal([`first\r${typedSecret}`]);
    const tracking = trackSecretBuffers(typedSecret);
    let answer: unknown;
    try {
      const first = await readProtectedLine(terminal, 64);
      expect(Buffer.isBuffer(first) && first.toString('utf8')).toBe('first');
      const prompted = written((chunk) => {
        if (chunk === 'Type yes: ') {
          onceTheCommandReads(terminal, () => {
            terminal.push(Buffer.from('yes\r'));
          });
        }
      });
      answer = await Effect.runPromise(
        echoedAnswerAfterPrompt({
          stream: terminal,
          output: prompted.stream,
          prompt: 'Type yes: ',
          typedAheadShown: false,
          echo: { limit: 3, laidOutWidth: 80, currentWidth: () => 80 },
          byteLimit: 64,
        }),
      );
    } finally {
      tracking.stop();
    }

    expect({ answer, holding: tracking.holding() }).toEqual({
      answer: { kind: 'answered', answer: 'yes' },
      holding: 0,
    });
  });
});
