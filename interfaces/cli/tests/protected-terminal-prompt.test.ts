import { createHash, randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import { matching } from '../../../tests/matchers.js';
import { Secret } from '@stendar/control/resources';
import {
  echoedAnswerAfterPrompt,
  inRawTerminalMode,
  rawTerminalAvailable,
  readCommandSecret,
  readProtectedLine,
  readRawTerminalLine,
  wipedOnFailure,
  withProtectedTerminalPrompt,
  type ProtectedTerminalMode,
  type ReadFileDescriptor,
  type SecretInputStream,
  type SecretRead,
  widenTerminalQuietWindow,
  nothingReadBeforeThePrompt,
  refusedWithNothingUnread,
  typedAheadRuling,
} from '../src/integration/secret-input.js';
import { WatchedScreen } from '../src/integration/watched-screen.js';
import {
  cancelledAnswerText,
  cancelledSecretText,
  inputEndedText,
  mismatchedLoginPassphraseText,
  nothingUnread,
  onceTheCommandReads,
  PipedInput,
  stillArrivingText,
  trackSecretAllocations,
  trackSecretBuffers,
  trackTypedByteArrays,
  TypedTerminal,
  UnreadInput,
  UnrestorableTerminal,
  unreadAfterTheCommand,
  unshownAnswerText,
  written,
} from './passphrase-terminal-harness.js';
import {
  advancedPastDrainLimit,
  drainLimitMilliseconds,
  fakeStreamingTimers,
  StreamingTerminal,
} from './streaming-terminal.js';
import {
  answerInOrder,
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
      typedAhead: typedAheadRuling('keep'),
    }),
  );

type ModeStep = 'switches' | 'ignores' | 'throws';

class ModeTerminal extends UnreadInput {
  readonly rawModes: boolean[] = [];
  isRaw: boolean;
  private readonly steps: { readonly enter: ModeStep; readonly restore: ModeStep };
  constructor(
    steps: { readonly enter: ModeStep; readonly restore: ModeStep },
    initiallyRaw = false,
  ) {
    super();
    this.steps = steps;
    this.isRaw = initiallyRaw;
  }
  setRawMode(mode: boolean): this {
    const step = this.rawModes.length === 0 ? this.steps.enter : this.steps.restore;
    this.rawModes.push(mode);
    if (step === 'throws') throw new Error('the terminal mode could not be changed');
    if (step === 'switches') this.isRaw = mode;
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

  it('asks for a credential when the command gives no prompt', async () => {
    const shown = written();

    await Effect.runPromise(
      readCommandSecret({
        stdin: new TypedTerminal(['typed']),
        stderr: shown.stream,
        stdinIsTTY: true,
        secretFd: undefined,
        login: true,
        readFileDescriptor: () => {
          throw new Error('this read uses the terminal');
        },
        readLimit: 16,
        typedAhead: typedAheadRuling('keep'),
      }),
    );

    expect(shown.text()).toBe('Credential: \n');
  });

  it.each([
    ['ignores', 'switches'],
    ['throws', 'switches'],
    ['throws', 'throws'],
  ] as const)(
    'refuses with the protected-terminal refusal, writes no prompt, leaves the typing unread, and leaves the terminal in its prior mode when the terminal %s the switch to raw mode and %s the switch back',
    async (enter, restore) => {
      const terminal = new ModeTerminal({ enter, restore });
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

describe('a protected terminal secret read whose input ends before Enter', () => {
  it.each([
    ['without a prompt timeout', undefined],
    ['with a prompt timeout', { milliseconds: 60_000, message: 'timed out' }],
  ] as const)(
    'refuses the passphrase typed so far and takes none of it as the secret, %s',
    async (_wait, terminalWait) => {
      const terminal = new TypedTerminal([]);
      terminal.push(Buffer.from(typedSecret));
      terminal.push(null);

      const read = await Effect.runPromise(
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
          typedAhead: typedAheadRuling('keep'),
          ...(terminalWait === undefined ? {} : { terminalWait }),
        }),
      );

      expect(read).toEqual({ kind: 'rejected', message: inputEndedText });
    },
  );
});

describe('a protected terminal secret read typed past its byte limit', () => {
  it('refuses the passphrase as too long only after the Enter that ends it, so none of that typing is left for the shell', async () => {
    const terminal = new TypedTerminal([]);
    onceTheCommandReads(terminal, () => {
      onceTheCommandReads(terminal, () => {
        terminal.push(Buffer.from('tail\r'));
      });
      terminal.push(Buffer.from('p'.repeat(40)));
    });

    const read = await Effect.runPromise(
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
        readLimit: 16,
        typedAhead: typedAheadRuling('keep'),
      }),
    );

    expect({ read, left: await unreadAfterTheCommand(terminal) }).toEqual({
      read: { kind: 'rejected', message: 'invalid-secret: too-long' },
      left: nothingUnread,
    });
  });

  it('zeroes the chunk that took the passphrase past its byte limit before it waits for the Enter', async () => {
    const terminal = new TypedTerminal([]);
    const pastLimit = Buffer.from('p'.repeat(40));
    let zeroedWhileWaiting: boolean | undefined;
    onceTheCommandReads(terminal, () => {
      onceTheCommandReads(terminal, () => {
        zeroedWhileWaiting = pastLimit.every((byte) => byte === 0);
        terminal.push(Buffer.from('tail\r'));
      });
      terminal.push(pastLimit);
    });

    const read = await Effect.runPromise(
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
        readLimit: 16,
        typedAhead: typedAheadRuling('keep'),
      }),
    );

    expect({ read, zeroedWhileWaiting }).toEqual({
      read: { kind: 'rejected', message: 'invalid-secret: too-long' },
      zeroedWhileWaiting: true,
    });
  });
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
    readCommandSecret({
      stdin: stream,
      stderr: output,
      stdinIsTTY: true,
      secretFd: undefined,
      login: false,
      prompt: 'Type it: ',
      readFileDescriptor: () => Buffer.alloc(0),
      readLimit: 63,
      terminalRefusals: { unavailable: 'unavailable', unreadable: 'unreadable' },
      typedAhead: typedAheadRuling(typedAhead),
    }),
  ).then((read) => {
    if (read.kind === 'rejected') return `rejected: ${read.message}`;
    const text = read.reveal((value) => value);
    read.wipe();
    return text;
  });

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
      expect(() => widenTerminalQuietWindow(widenedTo)).toThrow(
        new RangeError('the quiet window must be finite'),
      );
    },
  );

  it('refuses before writing its prompt, and closes the terminal, when input keeps arriving for over a second without a pause', async () => {
    fakeStreamingTimers();
    const terminal = new StreamingTerminal('typed-ahead\r');
    const prompted = written();
    try {
      const line = await advancedPastDrainLimit(rawLine(terminal, prompted.stream, 'discard'));

      expect({ line, prompt: prompted.text(), closed: terminal.destroyed }).toEqual({
        line: `rejected: ${stillArrivingText}`,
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
        typedAhead: typedAheadRuling('keep'),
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
        typedAhead: typedAheadRuling('keep'),
      }),
    ).finally(tracking.stop);

    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(tracking.counts().tracked).toBeGreaterThan(1);
    expect(tracking.counts().unwiped).toBe(0);
  });

  it('dies with only the restore failure when restoring the prior mode throws after Ctrl-C cancelled the read', async () => {
    const exit = await Effect.runPromiseExit(
      readCommandSecret({
        stdin: new UnrestorableTerminal(['\u0003']),
        stderr: written().stream,
        stdinIsTTY: true,
        secretFd: undefined,
        login: true,
        prompt: 'Login passphrase: ',
        readFileDescriptor: () => {
          throw new Error('this read uses the terminal');
        },
        readLimit: 8192,
        typedAhead: typedAheadRuling('keep'),
      }),
    );

    expect(
      Exit.isFailure(exit)
        ? exit.cause.reasons.filter(Cause.isDieReason).map((reason) => String(reason.defect))
        : [],
    ).toEqual(['Error: the terminal mode could not be restored']);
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
        refusal: refusedWithNothingUnread({
          nothingUnread: nothingReadBeforeThePrompt(),
          message: 'refused',
        }),
        typedAhead: typedAheadRuling('keep'),
        read: () => Effect.succeed(completed),
        discard: (read) => {
          discarded.push(read);
        },
      }),
    );

    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(discarded).toEqual([completed]);
  });

  it('dies when a read uses the token that settles the terminal after the prompt released it, and leaves input typed after the release for the shell', async () => {
    const terminal = new TypedTerminal([]);
    let kept: ProtectedTerminalMode | undefined;

    await Effect.runPromise(
      withProtectedTerminalPrompt({
        stream: terminal,
        output: written().stream,
        prompt: 'Login passphrase: ',
        refusal: refusedWithNothingUnread({
          nothingUnread: nothingReadBeforeThePrompt(),
          message: 'refused',
        }),
        typedAhead: typedAheadRuling('keep'),
        read: (held) =>
          Effect.sync(() => {
            kept = held;
            return { kind: 'secret' } as const;
          }),
        discard: () => undefined,
      }),
    );
    terminal.push(Buffer.from('typed-after-the-prompt'));
    if (kept === undefined) throw new Error('the read kept no token');
    const exit = await Effect.runPromiseExit(kept.drained());

    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    expect(await unreadAfterTheCommand(terminal)).toBe('typed-after-the-prompt');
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
          typedAhead: typedAheadRuling('keep'),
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
            typedAhead: typedAheadRuling('keep'),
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
            typedAhead: typedAheadRuling('keep'),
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
    'ends each unlock passphrase prompt line so the next output starts on its own line',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });
      const prompts = ['Unlock passphrase: ', 'Confirm unlock passphrase: '];

      const run = await typeAtEachPrompt({ caller: 'unlock', prompts });

      expect(run.code, run.transcript).toBe(0);
      for (const prompt of prompts) expect(run.transcript).toContain(`${prompt}\r\n`);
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
  options: {
    readonly newPassphrase?: boolean;
    readonly readLimit?: number;
    readonly login?: boolean;
  } = {},
): Promise<SecretRead> =>
  Effect.runPromise(
    readCommandSecret({
      stdin,
      stderr: written().stream,
      stdinIsTTY: false,
      secretFd: undefined,
      login: options.login ?? true,
      ...(options.newPassphrase === undefined ? {} : { newPassphrase: options.newPassphrase }),
      readFileDescriptor: () => {
        throw new Error('this read uses stdin');
      },
      readLimit: options.readLimit ?? 8192,
      typedAhead: typedAheadRuling('keep'),
    }),
  );

const mismatched = ['one-passphrase', 'another-passphrase'] as const;
const typedWhileRefusing = 'left over';
const afterTheAnswerLine = '\r\n';

const mismatchedAtTerminal = (input: {
  readonly caller: 'unlock' | 'login';
  readonly prompts: readonly [string, string];
  readonly typed: string;
}): Promise<PtyRun> =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => [input.caller, reportPath, '0'],
    boundMilliseconds: promptBoundMilliseconds,
    leftoverAfterExit: true,
    widensQuietWindow: true,
    onTranscript: answerInOrder([
      { after: input.prompts[0], type: `${mismatched[0]}\r` },
      { after: input.prompts[1], type: `${mismatched[1]}\r` },
      { after: afterTheAnswerLine, type: input.typed },
    ]),
  });

const mismatchRows = [
  {
    caller: 'login',
    prompts: ['Login passphrase: ', 'Confirm login passphrase: '],
    refusal: mismatchedLoginPassphraseText,
  },
  {
    caller: 'unlock',
    prompts: ['Unlock passphrase: ', 'Confirm unlock passphrase: '],
    refusal: 'The unlock passphrase entries did not match.',
  },
] as const satisfies readonly {
  readonly caller: 'unlock' | 'login';
  readonly prompts: readonly [string, string];
  readonly refusal: string;
}[];

describe('two passphrase entries that do not match on a real terminal', () => {
  it.for(mismatchRows)(
    'takes the typing that arrives while the $caller prompt refuses the entries, so none of it reaches the shell or the screen',
    { timeout: testBoundMilliseconds },
    async (row, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await mismatchedAtTerminal({ ...row, typed: typedWhileRefusing });

      expect(run.report, run.transcript).toEqual({ kind: 'rejected', message: row.refusal });
      expect(run.leftoverAfterExit, run.transcript).toBe('');
      expect(run.transcript).not.toContain(typedWhileRefusing);
      expect(run.code, run.transcript).toBe(0);
    },
  );

  it.for(mismatchRows)(
    'says the answer was cancelled when Ctrl-C arrives while the $caller prompt refuses the entries, and exits by itself',
    { timeout: testBoundMilliseconds },
    async (row, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await mismatchedAtTerminal({ ...row, typed: '\u0003' });

      expect(run.report, run.transcript).toEqual({
        kind: 'rejected',
        message: cancelledAnswerText,
      });
      expect(run.leftoverAfterExit, run.transcript).toBe('');
      expect(run.code, run.transcript).toBe(0);
    },
  );
});

const waitedPrompt = 'Waited passphrase: ';
const waitedMilliseconds = 400;
const typedAfterTheWait = 'se-battery\r';
const typedAcrossTheExpiry = 'correct-horse-battery\r';
const keyGapMilliseconds = 120;

describe('a protected terminal secret prompt whose wait runs out on a real terminal', () => {
  it(
    'refuses with the wait message and leaves the keys typed across the expiry for neither the shell nor the screen',
    { timeout: testBoundMilliseconds },
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });
      let typedFirstHalf = false;

      const run = await runHarnessAtTerminal({
        harness,
        args: (reportPath) => ['waited', reportPath, '0'],
        boundMilliseconds: promptBoundMilliseconds,
        leftoverAfterExit: true,
        widensQuietWindow: true,
        onTranscript: (transcript, type) => {
          if (typedFirstHalf || !transcript.includes(waitedPrompt)) return;
          typedFirstHalf = true;
          type('correct-hor');
          setTimeout(() => type(typedAfterTheWait), waitedMilliseconds + 100);
        },
      });

      expect(run.report, run.transcript).toEqual({
        kind: 'rejected',
        message: 'The waited prompt received no input in time.',
      });
      expect(run.leftoverAfterExit, run.transcript).toBe('');
      expect(run.transcript).not.toContain('battery');
      expect(run.code, run.transcript).toBe(0);
    },
  );

  it(
    'leaves nothing for the shell when the keys keep arriving one every 120 ms across the expiry at the production quiet window',
    { timeout: testBoundMilliseconds },
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });
      let startedTyping = false;

      const run = await runHarnessAtTerminal({
        harness,
        args: (reportPath) => ['waited', reportPath, '0'],
        boundMilliseconds: promptBoundMilliseconds,
        leftoverAfterExit: true,
        onTranscript: (transcript, type) => {
          if (startedTyping || !transcript.includes(waitedPrompt)) return;
          startedTyping = true;
          [...typedAcrossTheExpiry].forEach((key, index) => {
            setTimeout(() => type(key), index * keyGapMilliseconds);
          });
        },
      });

      expect(run.report, run.transcript).toEqual({
        kind: 'rejected',
        message: 'The waited prompt received no input in time.',
      });
      expect(run.leftoverAfterExit, run.transcript).toBe('');
      expect(run.transcript).not.toContain('battery');
      expect(run.code, run.transcript).toBe(0);
    },
  );
});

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

const secretBytes = (read: SecretRead): unknown =>
  read.kind === 'secret' ? read.revealBytes((bytes) => [...bytes]) : read;

const fromDescriptor = (readFileDescriptor: ReadFileDescriptor) =>
  Effect.runPromise(
    readCommandSecret({
      stdin: new UnreadInput(),
      stderr: written().stream,
      stdinIsTTY: false,
      secretFd: 3,
      login: true,
      readFileDescriptor,
      readLimit: 16,
      typedAhead: typedAheadRuling('keep'),
    }),
  );

const descriptorHolding =
  (text: string): ReadFileDescriptor =>
  ({ limit }) =>
    Buffer.from(Buffer.from(text).subarray(0, limit));

describe('a secret read from a caller descriptor', () => {
  it('refuses a descriptor it cannot read with the descriptor refusal', async () => {
    expect(
      await fromDescriptor(() => {
        throw new Error('EIO');
      }),
    ).toEqual({
      kind: 'rejected',
      message:
        'The secret descriptor could not be read. Pass the secret on stdin or with --secret-fd.',
    });
  });
});

describe('the bounds of a command secret', () => {
  const atBound = 'k'.repeat(16);

  it('takes a piped secret exactly at its bound', async () => {
    const read = await readPiped(new PipedInput([Buffer.from(atBound)]), { readLimit: 16 });

    expect(secretBytes(read)).toEqual([...Buffer.from(atBound)]);
  });

  it('takes a piped credential that is not UTF-8 when it is not a new passphrase', async () => {
    const read = await readPiped(new PipedInput([Buffer.from([0x61, 0xff, 0x0a])]));

    expect(secretBytes(read)).toEqual([0x61, 0xff]);
  });

  it('refuses a piped credential over its bound as not accepted by the protocol when it is not the login passphrase', async () => {
    expect(
      await readPiped(new PipedInput([Buffer.from(`${atBound}k`)]), {
        readLimit: 16,
        login: false,
      }),
    ).toEqual({ kind: 'rejected', message: 'The credential is not accepted by the protocol.' });
  });

  it('takes a descriptor secret exactly at its bound and refuses one a byte longer', async () => {
    const reads = [
      secretBytes(await fromDescriptor(descriptorHolding(atBound))),
      secretBytes(await fromDescriptor(descriptorHolding(`${atBound}k`))),
    ];

    expect(reads).toEqual([
      [...Buffer.from(atBound)],
      { kind: 'rejected', message: 'invalid-secret: too-long' },
    ]);
  });

  it('takes a secret typed at the terminal exactly at its bound', async () => {
    const read = await Effect.runPromise(
      readCommandSecret({
        stdin: new TypedTerminal([atBound]),
        stderr: written().stream,
        stdinIsTTY: true,
        secretFd: undefined,
        login: true,
        prompt: 'Login passphrase: ',
        readFileDescriptor: () => {
          throw new Error('this read uses the terminal');
        },
        readLimit: 16,
        typedAhead: typedAheadRuling('keep'),
      }),
    );

    expect(secretBytes(read)).toEqual([...Buffer.from(atBound)]);
  });

  it('refuses a secret typed at the terminal one byte past its bound as too long', async () => {
    const read = await Effect.runPromise(
      readCommandSecret({
        stdin: new TypedTerminal([`${atBound}k`]),
        stderr: written().stream,
        stdinIsTTY: true,
        secretFd: undefined,
        login: true,
        prompt: 'Login passphrase: ',
        readFileDescriptor: () => {
          throw new Error('this read uses the terminal');
        },
        readLimit: 16,
        typedAhead: typedAheadRuling('keep'),
      }),
    );

    expect(read).toEqual({ kind: 'rejected', message: 'invalid-secret: too-long' });
  });
});

describe('raw mode availability', () => {
  it('reports raw mode available only for input that can switch it', () => {
    expect([
      rawTerminalAvailable(new UnreadInput()),
      rawTerminalAvailable(new TypedTerminal([])),
    ]).toEqual([false, true]);
  });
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

describe('the protected terminal secret prompt leaves no copy of the typed secret', () => {
  it.each([
    ['ends the line', `${typedSecret}\r`, 'secret'],
    ['cancels it with Ctrl-C', `${typedSecret}\u0003`, 'rejected'],
    ['types past the read limit and then Enter', `${typedSecret.repeat(600)}\r`, 'rejected'],
  ] as const)('when the person %s', async (_typing, typed, kind) => {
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
    const counts = arrays.counts();

    expect({ kind: read.kind, chunk: zeroed(chunk), unwiped: counts.unwiped }).toEqual({
      kind,
      chunk: true,
      unwiped: 0,
    });
    expect(counts.tracked).toBeGreaterThan(0);
  });

  it.each([
    [
      'ends',
      (terminal: TypedTerminal) => {
        terminal.push(null);
      },
      'rejected',
    ],
    [
      'fails',
      (terminal: TypedTerminal) => {
        terminal.destroy(new Error('EIO'));
      },
      'rejected',
    ],
  ] as const)('when the terminal %s after part of a line', async (_ending, ending, kind) => {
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
    const counts = arrays.counts();

    expect({ kind: read.kind, chunk: zeroed(chunk), unwiped: counts.unwiped }).toEqual({
      kind,
      chunk: true,
      unwiped: 0,
    });
    expect(counts.tracked).toBeGreaterThan(0);
  });

  it('when the read is interrupted after part of a line', async () => {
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
          typedAhead: typedAheadRuling('keep'),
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
    const counts = arrays.counts();

    expect(counts.unwiped).toBe(0);
    expect(counts.tracked).toBeGreaterThan(0);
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
      const first = await readProtectedLine(terminal, 64, new AbortController().signal);
      expect(first.kind === 'line' && first.bytes.toString('utf8')).toBe('first');
      const prompted = written((chunk) => {
        if (chunk === 'Type yes: ') {
          onceTheCommandReads(terminal, () => {
            terminal.push(Buffer.from('yes\r'));
          });
        }
      });
      answer = await Effect.runPromise(
        WatchedScreen.whileAsking(prompted.stream, (screen) =>
          echoedAnswerAfterPrompt({
            stream: terminal,
            output: prompted.stream,
            prompt: 'Type yes: ',
            typedAheadShown: false,
            echo: { limit: 3, screen },
            byteLimit: 64,
          }),
        ),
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

const drainedInRawMode = (terminal: SecretInputStream) =>
  inRawTerminalMode(
    terminal,
    () => Effect.die(new Error('the terminal did not switch to raw mode')),
    (held) => held.drained(),
  );

const inRaw = async (terminal: SecretInputStream) => {
  let used = 0;
  let rawWhileUsed = false;
  const result = await Effect.runPromise(
    inRawTerminalMode(
      terminal,
      () => Effect.succeed('unavailable'),
      () =>
        Effect.sync(() => {
          used += 1;
          rawWhileUsed = terminal.isRaw === true;
          return 'used';
        }),
    ),
  );
  return { result, used, rawWhileUsed };
};

describe('running a terminal step in raw mode', () => {
  it('runs the step in raw mode and restores the prior cooked mode', async () => {
    const terminal = new ModeTerminal({ enter: 'switches', restore: 'switches' });

    expect({ ...(await inRaw(terminal)), raw: terminal.isRaw }).toEqual({
      result: 'used',
      used: 1,
      rawWhileUsed: true,
      raw: false,
    });
  });

  it('runs the step and leaves a terminal that was already raw in raw mode', async () => {
    const terminal = new ModeTerminal({ enter: 'switches', restore: 'switches' }, true);

    expect({ ...(await inRaw(terminal)), raw: terminal.isRaw }).toEqual({
      result: 'used',
      used: 1,
      rawWhileUsed: true,
      raw: true,
    });
  });

  it.each(['ignores', 'throws'] as const)(
    'reports raw mode unavailable without running the step when the terminal %s the switch to raw',
    async (enter) => {
      const terminal = new ModeTerminal({ enter, restore: 'switches' });

      expect({ ...(await inRaw(terminal)), raw: terminal.isRaw }).toEqual({
        result: 'unavailable',
        used: 0,
        rawWhileUsed: false,
        raw: false,
      });
    },
  );

  it.each(['ignores', 'throws'] as const)(
    'reports raw mode unavailable after the step when the terminal %s the restore of its prior mode',
    async (restore) => {
      const terminal = new ModeTerminal({ enter: 'switches', restore });

      expect(await inRaw(terminal)).toEqual({
        result: 'unavailable',
        used: 1,
        rawWhileUsed: true,
      });
    },
  );

  it('reports raw mode unavailable without running the step for input that cannot switch mode', async () => {
    expect(await inRaw(new UnreadInput())).toEqual({
      result: 'unavailable',
      used: 0,
      rawWhileUsed: false,
    });
  });
});

describe('the protected terminal secret prompt with a prompt timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const waitedRead = (terminal: SecretInputStream, milliseconds: number) =>
    Effect.runPromise(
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
        typedAhead: typedAheadRuling('keep'),
        terminalWait: { milliseconds, message: 'timed out' },
      }),
    );

  it('refuses with its timeout message when nothing is typed in time', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);

    const read = waitedRead(terminal, 1000);
    await vi.advanceTimersByTimeAsync(1000 + terminalQuietMilliseconds * 2);

    expect(await read).toEqual({ kind: 'rejected', message: 'timed out' });
  });

  it('refuses with its timeout message and leaves no keystroke for the shell when the wait runs out while a passphrase is being typed', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);

    const read = waitedRead(terminal, 1000);
    await vi.advanceTimersByTimeAsync(990);
    terminal.push(Buffer.from('correct-hor'));
    await vi.advanceTimersByTimeAsync(20);
    terminal.push(Buffer.from('se-batt'));
    await vi.advanceTimersByTimeAsync(10);
    terminal.push(Buffer.from('ery\r'));
    await vi.advanceTimersByTimeAsync(terminalQuietMilliseconds * 2);

    expect({ read: await read, left: await unreadAfterTheCommand(terminal) }).toEqual({
      read: { kind: 'rejected', message: 'timed out' },
      left: nothingUnread,
    });
  });

  it('leaves no copy of a passphrase, and no timer running, when its line ends after the wait ran out', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);
    const started = Buffer.from('k');
    const finished = Buffer.from(`${typedSecret}\r`);
    const tracking = trackSecretBuffers(typedSecret);
    let holding: number;
    let read: unknown;
    try {
      const reading = waitedRead(terminal, 1000);
      await vi.advanceTimersByTimeAsync(990);
      terminal.push(started);
      await vi.advanceTimersByTimeAsync(200);
      terminal.push(finished);
      await vi.advanceTimersByTimeAsync(terminalQuietMilliseconds * 2);
      read = await reading;
      holding = tracking.holding();
    } finally {
      tracking.stop();
    }

    expect({ read, holding, timers: vi.getTimerCount() }).toEqual({
      read: { kind: 'rejected', message: 'timed out' },
      holding: 0,
      timers: 0,
    });
  });

  it.each([
    ['too long', 'p'.repeat(9000), 'invalid-secret: too-long'],
    ['ended', null, inputEndedText],
  ] as const)(
    'refuses a passphrase as %s, not as timed out, when that happens after the wait ran out',
    async (_ending, typedAfterTheWait, message) => {
      fakeStreamingTimers();
      const terminal = new TypedTerminal([]);

      const read = waitedRead(terminal, 1000);
      await vi.advanceTimersByTimeAsync(990);
      terminal.push(Buffer.from('k'));
      await vi.advanceTimersByTimeAsync(200);
      terminal.push(typedAfterTheWait === null ? null : Buffer.from(`${typedAfterTheWait}\r`));
      await vi.advanceTimersByTimeAsync(terminalQuietMilliseconds * 2);

      expect(await read).toEqual({ kind: 'rejected', message });
    },
  );

  it('refuses a passphrase typed past its limit after the wait ran out, as still arriving rather than timed out, when keys keep arriving after its Enter', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);
    let settled = false;

    const read = waitedRead(terminal, 1000);
    void read.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(990);
    terminal.push(Buffer.from('k'));
    await vi.advanceTimersByTimeAsync(200);
    terminal.push(Buffer.from(`${'p'.repeat(9000)}\r`));
    for (let typed = 0; typed < 200; typed += 1) {
      if (settled) break;
      terminal.push(Buffer.from('k'));
      await vi.advanceTimersByTimeAsync(20);
    }
    const settledWhileKeysArrived = settled;

    expect({ settledWhileKeysArrived, read: await read }).toEqual({
      settledWhileKeysArrived: true,
      read: { kind: 'rejected', message: stillArrivingText },
    });
  });

  it('takes a line typed before the wait runs out even when the typing pauses for more than a second', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);

    const reading = waitedRead(terminal, 60_000);
    await vi.advanceTimersByTimeAsync(5);
    terminal.push(Buffer.from(typedSecret.slice(0, 4)));
    await vi.advanceTimersByTimeAsync(2000);
    terminal.push(Buffer.from(`${typedSecret.slice(4)}\r`));
    const read = await reading;

    expect(read.kind === 'secret' && read.reveal((text) => text)).toBe(typedSecret);
  });

  it('keeps reading for one second of quiet after the wait runs out when a key was typed before it, then refuses with its timeout message and leaves nothing for the shell', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);
    let settled = false;

    const read = waitedRead(terminal, 1000);
    void read.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(500);
    terminal.push(Buffer.from('correct-hor'));
    await vi.advanceTimersByTimeAsync(1400);
    const settledBeforeThePause = settled;
    await vi.advanceTimersByTimeAsync(100 + terminalQuietMilliseconds * 2);

    expect({
      settledBeforeThePause,
      read: await read,
      left: await unreadAfterTheCommand(terminal),
      timers: vi.getTimerCount(),
    }).toEqual({
      settledBeforeThePause: false,
      read: { kind: 'rejected', message: 'timed out' },
      left: nothingUnread,
      timers: 0,
    });
  });

  it('cancels with the cancelled message, not its timeout message, on Ctrl-C typed after the wait ran out', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);

    const read = waitedRead(terminal, 1000);
    await vi.advanceTimersByTimeAsync(990);
    terminal.push(Buffer.from('correct-hor'));
    await vi.advanceTimersByTimeAsync(200);
    terminal.push(Buffer.from('\u0003'));
    await vi.advanceTimersByTimeAsync(terminalQuietMilliseconds * 2);

    expect(await read).toEqual({ kind: 'rejected', message: cancelledSecretText });
  });

  it('stops reading 30 seconds after the wait ran out while keys never pause for a second, and refuses with its timeout message', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);
    let settled = false;

    const read = waitedRead(terminal, 1000);
    void read.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(990);
    let elapsed = 990;
    while (elapsed < 1000 + 30_000 + 1000) {
      if (settled) break;
      terminal.push(Buffer.from('k'));
      await vi.advanceTimersByTimeAsync(500);
      elapsed += 500;
    }

    expect({
      endedAfterTheCap: elapsed > 1000 + 30_000 && elapsed <= 1000 + 30_000 + 1000,
      read: await read,
    }).toEqual({
      endedAfterTheCap: true,
      read: { kind: 'rejected', message: 'timed out' },
    });
  });

  it('takes the line typed in time and leaves no timer running', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);

    const read = waitedRead(terminal, 60_000);
    await vi.advanceTimersByTimeAsync(5);
    terminal.push(Buffer.from(`${typedSecret}\r`));
    const secret = await read;

    expect({
      secret: secret.kind === 'secret' && secret.reveal((text) => text),
      timers: vi.getTimerCount(),
    }).toEqual({ secret: typedSecret, timers: 0 });
  });

  it('cancels with the cancelled message, not its timeout message, on Ctrl-C typed in time', async () => {
    const terminal = new TypedTerminal([`${typedSecret}\u0003`]);

    expect(await waitedRead(terminal, 60_000)).toEqual({
      kind: 'rejected',
      message: cancelledSecretText,
    });
  });
});

describe('a protected terminal line read that discards typed-ahead input, after an earlier read kept part of a line back', () => {
  it('wipes what the earlier read kept back when Ctrl-C typed ahead of its prompt cancels it', async () => {
    const terminal = new TypedTerminal([]);
    const typed = Buffer.from(`first\r${typedSecret}\r`);
    const tracking = trackSecretBuffers(typedSecret);
    const reads: string[] = [];
    let holding: number;
    try {
      terminal.push(typed);
      reads.push(await rawLine(terminal, written().stream, 'keep'));
      terminal.push(Buffer.from('\u0003'));
      reads.push(await rawLine(terminal, written().stream, 'discard'));
      holding = tracking.holding();
    } finally {
      tracking.stop();
    }

    expect({ reads, holding }).toEqual({
      reads: ['first', `rejected: ${cancelledSecretText}`],
      holding: 0,
    });
  });

  it('drops what the earlier read kept back when it drains typed-ahead input', async () => {
    const terminal = new TypedTerminal([]);
    terminal.push(Buffer.from('first\rkept\r'));
    const first = await rawLine(terminal, written().stream, 'keep');

    const drained = await Effect.runPromise(drainedInRawMode(terminal));
    terminal.push(Buffer.from('typed-after\r'));

    expect({ first, drained, next: await rawLine(terminal, written().stream, 'keep') }).toEqual({
      first: 'first',
      drained: matching.objectContaining({ kind: 'settled', typedAheadShown: false }),
      next: 'typed-after',
    });
  });
});

describe('draining typed-ahead input from a terminal', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const settledState = async (terminal: TypedTerminal) => {
    for (let turn = 0; turn < 100 && !terminal.isPaused() && !terminal.destroyed; turn += 1) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    return {
      timers: vi.getTimerCount(),
      readable: terminal.listenerCount('readable'),
      end: terminal.listenerCount('end'),
      error: terminal.listenerCount('error'),
      paused: terminal.isPaused(),
      destroyed: terminal.destroyed,
    };
  };

  const listenersGone = { timers: 0, readable: 0, end: 0, error: 0 };

  it('settles once the terminal is quiet, then leaves no timer running and stops listening', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);
    terminal.push(Buffer.from('typed-ahead'));

    const draining = Effect.runPromise(drainedInRawMode(terminal));
    await vi.advanceTimersByTimeAsync(terminalQuietMilliseconds * 2);

    expect({ drained: await draining, state: await settledState(terminal) }).toEqual({
      drained: matching.objectContaining({ kind: 'settled', typedAheadShown: true }),
      state: { ...listenersGone, paused: true, destroyed: false },
    });
  });

  it('settles when the input ends before the terminal is quiet, then leaves no timer running and stops listening', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);
    terminal.push(Buffer.from('typed-ahead'));

    const draining = Effect.runPromise(drainedInRawMode(terminal));
    terminal.push(null);
    const drained = await draining;

    expect({ drained, state: await settledState(terminal) }).toEqual({
      drained: matching.objectContaining({ kind: 'settled', typedAheadShown: true }),
      state: matching.objectContaining({ ...listenersGone, destroyed: true }),
    });
  });

  it('settles when the terminal fails during the drain', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);
    terminal.push(Buffer.from('typed-ahead'));

    const draining = Effect.runPromise(drainedInRawMode(terminal));
    terminal.destroy(new Error('EIO'));

    expect(await draining).toEqual(
      matching.objectContaining({ kind: 'settled', typedAheadShown: true }),
    );
  });

  it('reports the drain interrupted when Ctrl-C was typed ahead', async () => {
    fakeStreamingTimers();
    const terminal = new TypedTerminal([]);
    terminal.push(Buffer.from('typed\u0003'));

    const draining = Effect.runPromise(drainedInRawMode(terminal));
    await vi.advanceTimersByTimeAsync(terminalQuietMilliseconds * 2);

    expect((await draining).kind).toBe('interrupted');
  });
});

describe('an echoed protected terminal line that did not show every character', () => {
  it('refuses the line and leaves no copy of it', async () => {
    const answer = randomBytes(8).toString('hex');
    const typed = Buffer.from(`${answer}\t\r`);
    const terminal = new TypedTerminal([]);
    const tracking = trackSecretBuffers(answer);
    let read: unknown;
    let holding: number;
    try {
      const prompted = written((chunk) => {
        if (chunk !== 'Answer: ') return;
        onceTheCommandReads(terminal, () => {
          terminal.push(typed);
        });
      });
      read = await Effect.runPromise(
        WatchedScreen.whileAsking(prompted.stream, (screen) =>
          readRawTerminalLine({
            stream: terminal,
            output: prompted.stream,
            prompt: 'Answer: ',
            shownAs: { kind: 'echoed', limit: 64, tooSmall: 'too small', screen },
            limit: 64,
            wait: undefined,
            refusals: { unavailable: 'unavailable', unreadable: 'unreadable' },
          }),
        ),
      );
      holding = tracking.holding();
    } finally {
      tracking.stop();
    }

    expect({ read, holding, typed: zeroed(typed) }).toEqual({
      read: { kind: 'rejected', message: unshownAnswerText },
      holding: 0,
      typed: true,
    });
  });
});

describe('an echoed protected terminal line whose echo fails partway through a chunk', () => {
  it('refuses the line as unreadable and leaves no copy of the characters after the failed echo', async () => {
    const answer = randomBytes(8).toString('hex');
    const typed = Buffer.from(`k${answer}\r`);
    const terminal = new TypedTerminal([]);
    const tracking = trackSecretBuffers(answer);
    let read: unknown;
    let holding: number;
    try {
      const prompted = written((chunk) => {
        if (chunk === 'k') throw new Error('the echo could not be written');
        if (chunk !== 'Answer: ') return;
        onceTheCommandReads(terminal, () => {
          terminal.push(typed);
        });
      });
      read = await Effect.runPromise(
        WatchedScreen.whileAsking(prompted.stream, (screen) =>
          readRawTerminalLine({
            stream: terminal,
            output: prompted.stream,
            prompt: 'Answer: ',
            shownAs: { kind: 'echoed', limit: 64, tooSmall: 'too small', screen },
            limit: 64,
            wait: undefined,
            refusals: { unavailable: 'unavailable', unreadable: 'unreadable' },
          }),
        ),
      );
      holding = tracking.holding();
    } finally {
      tracking.stop();
    }

    expect({ read, holding, typed: zeroed(typed) }).toEqual({
      read: { kind: 'rejected', message: 'unreadable' },
      holding: 0,
      typed: true,
    });
  });
});
