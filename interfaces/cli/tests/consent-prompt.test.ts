import { Writable } from 'node:stream';
import { WriteStream } from 'node:tty';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  askConsent as askedConsent,
  askProtectedLine,
  consentOutcomeOf,
  oneScreen,
  phraseStep,
  type ConsentOutcome,
  type ConsentScreens,
  type ConsentTerminal,
} from '../src/integration/consent-prompt.js';
import { readChoice } from '../src/integration/ceremony.js';
import { readProtectedLine } from '../src/integration/secret-input.js';
import {
  escaped,
  joined,
  literal,
  readableAfterResize,
  type TermsText,
} from '../src/integration/terminal-terms.js';
import {
  cancelledAnswerText,
  inputEndedText,
  isAnswerEcho,
  nothingUnread,
  onceTheCommandReads,
  PromptedTerminal,
  stillArrivingText,
  unreadAfterTheCommand,
  trackSecretBuffers,
  unshownAnswerText,
} from './passphrase-terminal-harness.js';
import {
  advancedPastDrainLimit,
  drainLimitMilliseconds,
  fakeStreamingTimers,
  StreamingTerminal,
  streamedInto,
  streamIntervalMilliseconds,
  typedAfter,
} from './streaming-terminal.js';

interface Size {
  readonly rows: number;
  readonly columns: number;
}

class TerminalOutput extends Writable {
  readonly isTTY = true;
  text = '';
  rows: number;
  columns: number;
  private window: Size;
  private readonly onWrite: (output: TerminalOutput, chunk: string) => void;
  constructor(
    size: Size,
    onWrite: (output: TerminalOutput, chunk: string) => void = () => undefined,
  ) {
    super();
    this.onWrite = onWrite;
    this.rows = size.rows;
    this.columns = size.columns;
    this.window = size;
  }
  override _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.text += String(chunk);
    this.onWrite(this, String(chunk));
    callback();
  }
  getWindowSize(): [number, number] {
    return [this.window.columns, this.window.rows];
  }
  resizeSilently(size: Size): void {
    this.window = size;
  }
  resize(size: Size): void {
    this.window = size;
    this.rows = size.rows;
    this.columns = size.columns;
    this.emit('resize');
  }
}

const standard: Size = { rows: 24, columns: 80 };

const answeringAfterPrompt =
  (stdin: PromptedTerminal) =>
  (_output: TerminalOutput, chunk: string): void => {
    if (!isAnswerEcho(chunk)) stdin.answerPrompt();
  };

const terminalOf = (stdin: PromptedTerminal | StreamingTerminal): ConsentTerminal => ({
  stdin,
  stdinIsTTY: true,
});

const yesScreen = (shown: TermsText): ConsentScreens =>
  oneScreen([phraseStep({ shown, phrase: 'yes' })]);

const askConsent = (
  runtime: Parameters<typeof askedConsent>[0],
  screensFor: Parameters<typeof askedConsent>[1],
): Effect.Effect<ConsentOutcome> => Effect.map(askedConsent(runtime, screensFor), consentOutcomeOf);

describe('askConsent on a terminal', () => {
  it('confirms the phrase typed after the terms and prompt appeared', async () => {
    const stdin = new PromptedTerminal(['yes']);
    const stderr = new TerminalOutput(standard, answeringAfterPrompt(stdin));

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        yesScreen(literal('Terms\n\nType yes: ')),
      ),
    );

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'confirmed',
      shown: 'Terms\n\nType yes: yes\n',
    });
  });

  it('does not count bytes left over from an earlier prompt as the answer', async () => {
    const stdin = new PromptedTerminal(['no']);
    stdin.push(Buffer.from('my passphrase\ryes\r'));
    const passphrase = await readProtectedLine(stdin, 1024, new AbortController().signal);
    expect(passphrase.kind === 'line' ? passphrase.bytes.toString('utf8') : passphrase).toBe(
      'my passphrase',
    );
    const stderr = new TerminalOutput(standard, answeringAfterPrompt(stdin));

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () => yesScreen(literal('Type yes: '))),
    );

    expect(outcome).toBe('declined');
  });

  it('refuses before showing anything when stdin is not a terminal', async () => {
    const stdin = new PromptedTerminal(['yes']);
    const stderr = new TerminalOutput(standard, answeringAfterPrompt(stdin));

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: { stdin, stdinIsTTY: false } }, () =>
        yesScreen(literal('Type yes: ')),
      ),
    );

    expect({ outcome, shown: stderr.text }).toEqual({ outcome: 'no-terminal', shown: '' });
  });

  it('refuses before showing anything when stderr is not a terminal', async () => {
    const stdin = new PromptedTerminal(['yes']);
    let shown = '';
    const stderr = new Writable({
      write(chunk, _encoding, callback) {
        shown += String(chunk);
        callback();
      },
    });

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () => yesScreen(literal('Type yes: '))),
    );

    expect({ outcome, shown }).toEqual({ outcome: 'output-not-terminal', shown: '' });
  });

  it('declines when there is no prompt to answer', async () => {
    const stdin = new PromptedTerminal(['yes']);
    const stderr = new TerminalOutput(standard, answeringAfterPrompt(stdin));

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () => []),
    );

    expect({ outcome, shown: stderr.text }).toEqual({ outcome: 'declined', shown: '' });
  });

  it('declines without showing anything when its only screen holds no prompt to answer', async () => {
    const stdin = new PromptedTerminal(['yes']);
    const stderr = new TerminalOutput(standard, answeringAfterPrompt(stdin));

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () => oneScreen([])),
    );

    expect({ outcome, shown: stderr.text }).toEqual({ outcome: 'declined', shown: '' });
  });

  it('declines without showing the terms when they and the typed phrase do not fit', async () => {
    const stdin = new PromptedTerminal(['yes']);
    const stderr = new TerminalOutput({ rows: 3, columns: 20 }, answeringAfterPrompt(stdin));

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        yesScreen(joined(literal('Terms\n\n'), escaped('p'.repeat(18)))),
      ),
    );

    expect({ outcome, shown: stderr.text }).toEqual({ outcome: 'terminal-too-small', shown: '' });
  });

  const correctedYesAt = async (prompt: TermsText, columns: number) => {
    const stdin = new PromptedTerminal(['yeX\u007fs']);
    const stderr = new TerminalOutput({ rows: 24, columns }, answeringAfterPrompt(stdin));
    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () => yesScreen(prompt)),
    );
    return { outcome, shown: stderr.text };
  };

  it('redraws the prompt row with the corrected answer when backspace erases a character, and confirms the corrected yes', async () => {
    expect(
      await correctedYesAt(literal('Terms\n\nType yes: '), 'Type yes: yes'.length + 1),
    ).toEqual({
      outcome: 'confirmed',
      shown: 'Terms\n\nType yes: yeX\r\u001b[KType yes: yes\n',
    });
  });

  it('declines a yes corrected with backspace when the prompt row and the longest answer would reach the last column, and confirms it one column wider', async () => {
    expect((await correctedYesAt(literal('Type yes: '), 'Type yes: yes'.length)).outcome).toBe(
      'answer-not-shown',
    );
    expect((await correctedYesAt(literal('Type yes: '), 'Type yes: yes'.length + 1)).outcome).toBe(
      'confirmed',
    );
  });

  it('counts only the last row of terms of several lines when it decides whether a corrected yes can be redrawn', async () => {
    const prompt = literal('Terms\n\nType yes: ');
    expect((await correctedYesAt(prompt, 'Type yes: yes'.length)).outcome).toBe('answer-not-shown');
    expect((await correctedYesAt(prompt, 'Type yes: yes'.length + 1)).outcome).toBe('confirmed');
  });

  it('redraws only the row the cursor is on when the prompt wraps, and confirms the corrected yes', async () => {
    expect(await correctedYesAt(literal('Please type yes: '), 12)).toEqual({
      outcome: 'confirmed',
      shown: 'Please type yes: yeX\r\u001b[Kyes: yes\n',
    });
  });

  it('declines a yes corrected with backspace when the wrapped row of the prompt and the longest answer would reach the last column', async () => {
    expect((await correctedYesAt(literal('Please type yes: '), 10)).outcome).toBe(
      'answer-not-shown',
    );
  });

  it('declines a yes when the terminal shrank silently before the answer was checked', async () => {
    const stdin = new PromptedTerminal(['yes']);
    const stderr = new TerminalOutput(standard, (output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      output.resizeSilently({ rows: 2, columns: 80 });
      stdin.answerPrompt();
    });

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        yesScreen(literal('A\nB\nC\n\nType yes: ')),
      ),
    );

    expect(outcome).toBe('terminal-too-small');
  });

  it('confirms a yes after a resize that still shows the terms', async () => {
    const stdin = new PromptedTerminal(['yes']);
    const stderr = new TerminalOutput(standard, (output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      output.resize({ rows: 30, columns: 80 });
      process.emit('SIGWINCH', 'SIGWINCH');
      stdin.answerPrompt();
    });

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        yesScreen(literal('A\nB\n\nType yes: ')),
      ),
    );

    expect(outcome).toBe('confirmed');
  });

  it('stops listening for window-change signals once it has the answer', async () => {
    const listening = process.listenerCount('SIGWINCH');
    const stdin = new PromptedTerminal(['yes']);
    const stderr = new TerminalOutput(standard, answeringAfterPrompt(stdin));

    await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () => yesScreen(literal('Type yes: '))),
    );

    expect(process.listenerCount('SIGWINCH')).toBe(listening);
  });

  it('declines before a later prompt when the earlier terms, their answer and that prompt no longer fit together', async () => {
    const stdin = new PromptedTerminal(['first', 'yes']);
    const stderr = new TerminalOutput({ rows: 3, columns: 80 }, answeringAfterPrompt(stdin));

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        oneScreen([
          phraseStep({ shown: literal('A\nB\nType first: '), phrase: 'first' }),
          phraseStep({ shown: literal('Type yes: '), phrase: 'yes' }),
        ]),
      ),
    );

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'terminal-too-small',
      shown: 'A\nB\nType first: first\n',
    });
  });

  it('confirms chained prompts when the terms and every prompt fit together', async () => {
    const stdin = new PromptedTerminal(['first', 'yes']);
    const stderr = new TerminalOutput({ rows: 4, columns: 80 }, answeringAfterPrompt(stdin));

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        oneScreen([
          phraseStep({ shown: literal('A\nB\nType first: '), phrase: 'first' }),
          phraseStep({ shown: literal('Type yes: '), phrase: 'yes' }),
        ]),
      ),
    );

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'confirmed',
      shown: 'A\nB\nType first: first\nType yes: yes\n',
    });
  });
});

const choicePrompt = 'Route approvals here? [global/decline] ';

const choiceRefusals = {
  unavailable: 'unavailable',
  unreadable: 'unreadable',
  outputNotTerminal: 'the choice needs stderr on a terminal',
  tooSmall: 'the choice does not fit',
};

const protectedChoice = (
  stdin: PromptedTerminal | StreamingTerminal,
  output: Writable,
  wait?: { readonly milliseconds: number; readonly message: string },
) =>
  Effect.runPromise(
    askProtectedLine({
      stream: stdin,
      output,
      prompt: choicePrompt,
      echo: 'decline',
      limit: 65,
      wait,
      refusals: choiceRefusals,
    }),
  );

const typedText = (typed: Buffer | { readonly message: string }): string =>
  Buffer.isBuffer(typed) ? typed.toString('utf8') : typed.message;

class TypingTerminal extends PromptedTerminal {
  typeNow(text: string): void {
    this.push(Buffer.from(text));
  }
}

const typedAfterPrompt =
  (stdin: TypingTerminal, typed: string) =>
  (_output: TerminalOutput, chunk: string): void => {
    if (!isAnswerEcho(chunk)) onceTheCommandReads(stdin, () => stdin.typeNow(typed));
  };

const askedOnce = (stdin: TypingTerminal, stderr: TerminalOutput) =>
  Effect.runPromise(
    askConsent({ stderr, input: terminalOf(stdin) }, () => yesScreen(literal('Type yes: '))),
  );

describe('askConsent shows no more of a typed answer than the fit check counted', () => {
  it('echoes the counted answer and nothing past it, and declines what it did not show', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, typedAfterPrompt(stdin, 'yesyesyes\r'));

    const outcome = await askedOnce(stdin, stderr);

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'answer-not-shown',
      shown: 'Type yes: yes\n',
    });
  });

  it('declines a yes padded past the counted width, since not all of it was shown', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, typedAfterPrompt(stdin, ' yes\r'));

    const outcome = await askedOnce(stdin, stderr);

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'answer-not-shown',
      shown: 'Type yes:  ye\n',
    });
  });

  it('erases a corrected character from the screen and confirms the corrected answer', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, typedAfterPrompt(stdin, 'yez\u007fs\r'));

    const outcome = await askedOnce(stdin, stderr);

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'confirmed',
      shown: 'Type yes: yez\r\u001b[KType yes: yes\n',
    });
  });

  it('declines on Ctrl-C at the prompt and ends the line', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, typedAfterPrompt(stdin, 'ye\u0003'));

    const outcome = await askedOnce(stdin, stderr);

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'declined',
      shown: 'Type yes: ye\n',
    });
  });

  it('reads the answer with the terminal in raw mode and restores the earlier mode after it', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, typedAfterPrompt(stdin, 'yes\r'));

    const outcome = await askedOnce(stdin, stderr);

    expect({ outcome, modes: stdin.rawModes, raw: stdin.isRaw }).toEqual({
      outcome: 'confirmed',
      modes: [true, false],
      raw: false,
    });
  });
});

const typedPastLimitThen =
  (stdin: TypingTerminal, afterEnter: () => void) =>
  (_output: TerminalOutput, chunk: string): void => {
    if (isAnswerEcho(chunk)) return;
    onceTheCommandReads(stdin, () => {
      onceTheCommandReads(stdin, () => {
        onceTheCommandReads(stdin, afterEnter);
        stdin.typeNow('tail\r');
      });
      stdin.typeNow('x'.repeat(70));
    });
  };

describe('askConsent after the Enter of an answer typed past its byte limit', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps discarding the burst that follows the Enter until the terminal goes quiet, so none of it is left for the shell', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(
      standard,
      typedPastLimitThen(stdin, () => stdin.typeNow('again\r')),
    );

    const outcome = await askedOnce(stdin, stderr);

    expect({ outcome, left: await unreadAfterTheCommand(stdin) }).toEqual({
      outcome: 'answer-not-shown',
      left: nothingUnread,
    });
  });

  it('declines as cancelled when Ctrl-C arrives after the Enter', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(
      standard,
      typedPastLimitThen(stdin, () => stdin.typeNow('\u0003')),
    );

    const outcome = await askedOnce(stdin, stderr);

    expect({ outcome, left: await unreadAfterTheCommand(stdin) }).toEqual({
      outcome: 'declined',
      left: nothingUnread,
    });
  });

  it('declines with the still-arriving reason when typing keeps arriving for a second after the Enter', async () => {
    fakeStreamingTimers();
    const stdin = new TypingTerminal([]);
    const stream = streamedInto(stdin, 'y');
    const stderr = new TerminalOutput(standard, typedPastLimitThen(stdin, stream.start));
    try {
      const outcome = await advancedPastDrainLimit(askedOnce(stdin, stderr));

      expect(outcome).toBe('input-still-arriving');
    } finally {
      stream.stop();
    }
  });
});

describe('askConsent between chained steps', () => {
  it('takes no answer to a later step that was typed before that step showed its prompt', async () => {
    const stdin = new TypingTerminal([]);
    let typedAhead = false;
    const stderr = new TerminalOutput(standard, (_output, chunk) => {
      if (chunk.endsWith('Type first: ')) {
        onceTheCommandReads(stdin, () => stdin.typeNow('first\r'));
      } else if (chunk === '\n' && !typedAhead) {
        typedAhead = true;
        stdin.typeNow('yes\r');
      } else if (chunk.endsWith('Type yes: ')) {
        onceTheCommandReads(stdin, () => stdin.typeNow('no\r'));
      }
    });

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        oneScreen([
          phraseStep({ shown: literal('A\nType first: '), phrase: 'first' }),
          phraseStep({ shown: literal('Type yes: '), phrase: 'yes' }),
        ]),
      ),
    );

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'declined',
      shown: 'A\nType first: first\n\r\u001b[KType yes: no\n',
    });
  });
});

describe('askConsent and askProtectedLine take no input that reached the terminal as the prompt appeared', () => {
  it('discards a yes that arrived in the same turn as the prompt and reads the answer typed after it', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, (_output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      stdin.typeNow('yes\r');
      onceTheCommandReads(stdin, () => stdin.typeNow('no\r'));
    });

    const outcome = await askedOnce(stdin, stderr);

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'declined',
      shown: 'Type yes: no\n',
    });
  });

  it('discards a choice that arrived in the same turn as the prompt and returns the choice typed after it', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, () => {
      stdin.typeNow('global\r');
      onceTheCommandReads(stdin, () => stdin.typeNow('decline\r'));
    });

    const typed = await protectedChoice(stdin, stderr);

    expect(typedText(typed)).toBe('decline');
  });

  it('declines and closes stdin when Ctrl-C arrived in the same turn as the prompt, so the command can exit by itself', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, (_output, chunk) => {
      if (!isAnswerEcho(chunk)) stdin.typeNow('\u0003');
    });

    const outcome = await askedOnce(stdin, stderr);

    expect({ outcome, shown: stderr.text, closed: stdin.destroyed }).toEqual({
      outcome: 'declined',
      shown: 'Type yes: \n',
      closed: true,
    });
  });

  it('refuses a choice at Ctrl-D without waiting for Enter, says the answer was cancelled, and ends the prompt line', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, typedAfterPrompt(stdin, 'dec\u0004'));

    const typed = await protectedChoice(stdin, stderr);

    expect({ said: typedText(typed), shown: stderr.text }).toEqual({
      said: cancelledAnswerText,
      shown: `${choicePrompt}dec\n`,
    });
  });

  it('refuses, ends the prompt line and closes stdin when Ctrl-C arrived in the same turn as the choice prompt, so the command can exit by itself', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, () => {
      stdin.typeNow('\u0003');
    });

    const typed = await protectedChoice(stdin, stderr);

    expect({
      said: typedText(typed),
      closed: stdin.destroyed,
      shown: stderr.text,
    }).toEqual({ said: cancelledAnswerText, closed: true, shown: `${choicePrompt}\n` });
  });
});

const shownAgain =
  'The terminal window changed, so this is shown again. Nothing you typed was taken.\n';

const clearedTypedAhead = '\r\u001b[K';

const windowSignal = (): void => {
  process.emit('SIGWINCH', 'SIGWINCH');
};

const atEachShowing = (
  prompt: string,
  act: (output: TerminalOutput, showing: number) => void,
): ((output: TerminalOutput, chunk: string) => void) => {
  let showing = 0;
  return (output, chunk) => {
    if (!chunk.endsWith(prompt)) return;
    showing += 1;
    act(output, showing);
  };
};

describe('askConsent and askProtectedLine show the terms again when a window-change signal may have hidden them', () => {
  it('confirms a yes typed at the second showing when one resize that still fits arrives as two signals', async () => {
    const stdin = new PromptedTerminal(['yes']);
    const listening = process.listenerCount('SIGWINCH');
    const stderr = new TerminalOutput(
      standard,
      atEachShowing('Type yes: ', (output, showing) => {
        if (showing === 1) {
          output.resize({ rows: 30, columns: 80 });
          windowSignal();
          windowSignal();
          return;
        }
        stdin.answerPrompt();
      }),
    );

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        yesScreen(literal('Terms\n\nType yes: ')),
      ),
    );

    expect({
      outcome,
      shown: stderr.text,
      listening: process.listenerCount('SIGWINCH'),
    }).toEqual({
      outcome: 'confirmed',
      shown: `Terms\n\nType yes: \n${shownAgain}Terms\n\nType yes: yes\n`,
      listening,
    });
  });

  it('does not count a yes typed before the signal, and takes the no typed after the terms were shown again', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(
      standard,
      atEachShowing('Type yes: ', (_output, showing) => {
        onceTheCommandReads(stdin, () => {
          stdin.typeNow(showing === 1 ? 'yes\r' : 'no\r');
          if (showing === 1) windowSignal();
        });
      }),
    );

    expect({ outcome: await askedOnce(stdin, stderr), shown: stderr.text }).toEqual({
      outcome: 'declined',
      shown: `Type yes: \n${clearedTypedAhead}${shownAgain}Type yes: no\n`,
    });
  });

  it('does not join what was typed before the signal to what is typed after the terms were shown again', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(
      standard,
      atEachShowing('Type yes: ', (_output, showing) => {
        onceTheCommandReads(stdin, () => {
          stdin.typeNow(showing === 1 ? 'ye' : 's\r');
          if (showing === 1) setImmediate(windowSignal);
        });
      }),
    );

    expect({ outcome: await askedOnce(stdin, stderr), shown: stderr.text }).toEqual({
      outcome: 'declined',
      shown: `Type yes: ye\n${shownAgain}Type yes: s\n`,
    });
  });

  it('takes no answer from a paste of several answers that spans the signal', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(
      standard,
      atEachShowing('Type yes: ', (_output, showing) => {
        onceTheCommandReads(stdin, () => {
          if (showing > 1) {
            stdin.typeNow('\u0003');
            return;
          }
          stdin.typeNow('yes\ryes\r');
          windowSignal();
          setImmediate(() => stdin.typeNow('yes\ryes\r'));
        });
      }),
    );

    expect({ outcome: await askedOnce(stdin, stderr), shown: stderr.text }).toEqual({
      outcome: 'declined',
      shown: `Type yes: \n${clearedTypedAhead}${shownAgain}Type yes: \n`,
    });
  });

  it.each([
    { ends: 'Ctrl-C while the signals still arrive', typed: '\u0003', outcome: 'declined' },
    { ends: 'a yes once they stop', typed: 'yes\r', outcome: 'confirmed' },
  ])('never traps anyone in a flood of signals: $ends ends it', async ({ typed, outcome }) => {
    const stdin = new TypingTerminal([]);
    let flooding = true;
    const flood = (): void => {
      if (!flooding) return;
      windowSignal();
      setImmediate(flood);
    };
    const stderr = new TerminalOutput(
      standard,
      atEachShowing('Type yes: ', (_output, showing) => {
        if (showing === 1) flood();
        if (showing !== 4) return;
        if (typed === 'yes\r') flooding = false;
        onceTheCommandReads(stdin, () => stdin.typeNow(typed));
      }),
    );

    try {
      expect(await askedOnce(stdin, stderr)).toBe(outcome);
    } finally {
      flooding = false;
    }
  });

  const cancelledJustBeforeTheSignal = (stdin: TypingTerminal, prompt: string, key: string) =>
    new TerminalOutput(
      standard,
      atEachShowing(prompt, (_output, showing) => {
        onceTheCommandReads(stdin, () => {
          stdin.typeNow(showing === 1 ? key : 'yes\r');
          if (showing === 1)
            setImmediate(() => {
              setImmediate(windowSignal);
            });
        });
      }),
    );

  it.each([
    { name: 'Ctrl-C', key: '\u0003' },
    { name: 'Ctrl-D', key: '\u0004' },
  ])('declines at $name even when the signal arrives right after it', async ({ key }) => {
    const stdin = new TypingTerminal([]);
    const stderr = cancelledJustBeforeTheSignal(stdin, 'Type yes: ', key);

    expect({ outcome: await askedOnce(stdin, stderr), shown: stderr.text }).toEqual({
      outcome: 'declined',
      shown: 'Type yes: \n',
    });
  });

  it('cancels a choice at Ctrl-C even when the signal arrives right after it', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = cancelledJustBeforeTheSignal(stdin, choicePrompt, '\u0003');

    const typed = await protectedChoice(stdin, stderr);

    expect({ said: typedText(typed), shown: stderr.text }).toEqual({
      said: cancelledAnswerText,
      shown: `${choicePrompt}\n`,
    });
  });

  it('asks every step of the screen again when the signal arrives at a later step', async () => {
    const stdin = new PromptedTerminal(['first', 'first', 'yes']);
    let yesShown = 0;
    const stderr = new TerminalOutput(standard, (_output, chunk) => {
      if (chunk.endsWith('Type yes: ')) yesShown += 1;
      if (chunk.endsWith('Type yes: ') && yesShown === 1) windowSignal();
      else if (/Type \w+: $/u.test(chunk)) stdin.answerPrompt();
    });

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        oneScreen([
          phraseStep({ shown: literal('Terms\n\nType first: '), phrase: 'first' }),
          phraseStep({ shown: literal('Type yes: '), phrase: 'yes' }),
        ]),
      ),
    );

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'confirmed',
      shown: `Terms\n\nType first: first\nType yes: \n${shownAgain}Terms\n\nType first: first\nType yes: yes\n`,
    });
  });

  it('refuses instead of asking again when the terms no longer fit after the signal', async () => {
    const stdin = new PromptedTerminal(['yes', 'yes']);
    const stderr = new TerminalOutput(
      standard,
      atEachShowing('Type yes: ', (output) => {
        windowSignal();
        output.resize({ rows: 2, columns: 80 });
        stdin.answerPrompt();
      }),
    );

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        yesScreen(literal('A\nB\nC\n\nType yes: ')),
      ),
    );

    expect(outcome).toBe('terminal-too-small');
    expect(stderr.text).not.toContain(shownAgain);
  });

  it('takes only the choice typed after the question was shown again', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(
      standard,
      atEachShowing(choicePrompt, (_output, showing) => {
        onceTheCommandReads(stdin, () => {
          stdin.typeNow(showing === 1 ? 'global\r' : 'decline\r');
          if (showing === 1) windowSignal();
        });
      }),
    );

    const typed = await protectedChoice(stdin, stderr);

    expect({ typed: typedText(typed), shown: stderr.text }).toEqual({
      typed: 'decline',
      shown: `${choicePrompt}\n${clearedTypedAhead}${shownAgain}${choicePrompt}decline\n`,
    });
  });

  it('ends a choice when its wait runs out, however often the question was shown again', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(
      standard,
      atEachShowing(choicePrompt, (_output, showing) => {
        if (showing < 20) windowSignal();
        else onceTheCommandReads(stdin, () => stdin.typeNow('global\r'));
      }),
    );

    const typed = await protectedChoice(stdin, stderr, {
      milliseconds: 200,
      message: 'no choice in time',
    });

    expect(typedText(typed)).toBe('no choice in time');
  });
});

class NodeTerminalOutput extends TerminalOutput {
  private shownSize: Size;
  private actualSize: Size;
  constructor(size: Size, onWrite: (output: TerminalOutput, chunk: string) => void) {
    super(size, onWrite);
    this.shownSize = size;
    this.actualSize = size;
  }
  override getWindowSize(): [number, number] {
    return [this.shownSize.columns, this.shownSize.rows];
  }
  resizeWithoutSignal(size: Size): void {
    this.actualSize = size;
  }
  _refreshSize(): void {
    this.shownSize = this.actualSize;
  }
}

describe('askConsent and askProtectedLine read the terminal size fresh when they check it', () => {
  it('relies on the refresh that Node terminal streams provide', () => {
    expect(typeof Reflect.get(WriteStream.prototype, '_refreshSize')).toBe('function');
  });

  it('declines a yes when the terminal shrank with no signal and the cached size is stale', async () => {
    const stdin = new PromptedTerminal(['yes']);
    const stderr = new NodeTerminalOutput(standard, (output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      if (output instanceof NodeTerminalOutput)
        output.resizeWithoutSignal({ rows: 2, columns: 80 });
      stdin.answerPrompt();
    });

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        yesScreen(literal('A\nB\nC\n\nType yes: ')),
      ),
    );

    expect(outcome).toBe('terminal-too-small');
  });

  it('refuses a choice when the terminal shrank with no signal and the cached size is stale', async () => {
    const stdin = new PromptedTerminal(['global']);
    const stderr = new NodeTerminalOutput(standard, (output) => {
      if (output instanceof NodeTerminalOutput)
        output.resizeWithoutSignal({ rows: 1, columns: 30 });
      stdin.answerPrompt();
    });

    const typed = await protectedChoice(stdin, stderr);

    expect(typedText(typed)).toBe(choiceRefusals.tooSmall);
  });
});

describe('askProtectedLine on a terminal', () => {
  it('refuses a choice whose input ends before Enter, though every character of it was shown', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, (_output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      onceTheCommandReads(stdin, () => {
        stdin.typeNow('global');
        stdin.push(null);
      });
    });

    const typed = await protectedChoice(stdin, stderr);

    expect({ said: typedText(typed), shown: stderr.text }).toEqual({
      said: inputEndedText,
      shown: `${choicePrompt}global\n`,
    });
  });

  it('keeps reading a choice typed past its byte limit through the Enter that ends it, so none of that typing is left for the shell', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, (_output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      onceTheCommandReads(stdin, () => {
        onceTheCommandReads(stdin, () => stdin.typeNow('tail\r'));
        stdin.typeNow('x'.repeat(70));
      });
    });

    const typed = await protectedChoice(stdin, stderr);

    expect({
      said: typedText(typed),
      shown: stderr.text,
      left: await unreadAfterTheCommand(stdin),
    }).toEqual({
      said: unshownAnswerText,
      shown: `${choicePrompt}${'x'.repeat('decline'.length)}\n`,
      left: nothingUnread,
    });
  });

  it('keeps discarding the burst that follows the Enter of a choice typed past its byte limit until the terminal goes quiet', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(standard, (_output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      onceTheCommandReads(stdin, () => {
        onceTheCommandReads(stdin, () => {
          onceTheCommandReads(stdin, () => stdin.typeNow('again\r'));
          stdin.typeNow('tail\rmore');
        });
        stdin.typeNow('x'.repeat(70));
      });
    });

    const typed = await protectedChoice(stdin, stderr);

    expect({ said: typedText(typed), left: await unreadAfterTheCommand(stdin) }).toEqual({
      said: unshownAnswerText,
      left: nothingUnread,
    });
  });

  it('says the answer was cancelled when Ctrl-C arrives after the Enter of a choice typed past its byte limit', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(
      standard,
      typedPastLimitThen(stdin, () => stdin.typeNow('\u0003')),
    );

    const typed = await protectedChoice(stdin, stderr);

    expect({ said: typedText(typed), left: await unreadAfterTheCommand(stdin) }).toEqual({
      said: cancelledAnswerText,
      left: nothingUnread,
    });
  });

  it('returns the line typed after the prompt appeared', async () => {
    const stdin = new PromptedTerminal(['global']);
    const stderr = new TerminalOutput(standard, answeringAfterPrompt(stdin));

    const typed = await protectedChoice(stdin, stderr);

    expect({ typed: typedText(typed), shown: stderr.text }).toEqual({
      typed: 'global',
      shown: `${choicePrompt}global\n`,
    });
  });

  it('refuses before showing the prompt when its output is not a terminal', async () => {
    const stdin = new PromptedTerminal(['global']);
    let shown = '';
    const piped = new Writable({
      write(chunk, _encoding, callback) {
        shown += String(chunk);
        stdin.answerPrompt();
        callback();
      },
    });

    const typed = await protectedChoice(stdin, piped);

    expect({ typed: typedText(typed), shown }).toEqual({
      typed: choiceRefusals.outputNotTerminal,
      shown: '',
    });
  });

  it('refuses before showing the prompt when the prompt and the longest answer do not fit', async () => {
    const stdin = new PromptedTerminal(['global']);
    const stderr = new TerminalOutput({ rows: 1, columns: 30 }, answeringAfterPrompt(stdin));

    const typed = await protectedChoice(stdin, stderr);

    expect({ typed: typedText(typed), shown: stderr.text }).toEqual({
      typed: choiceRefusals.tooSmall,
      shown: '',
    });
  });

  const correctedChoiceAt = async (typed: string, columns: number) => {
    const stdin = new PromptedTerminal([typed]);
    const stderr = new TerminalOutput({ rows: 24, columns }, answeringAfterPrompt(stdin));
    return typedText(await protectedChoice(stdin, stderr));
  };

  it('refuses a choice corrected with backspace when the prompt and the longest answer would reach the last column, and takes it one column wider', async () => {
    const edge = `${choicePrompt}decline`.length;
    expect(await correctedChoiceAt('declinX\u007fe', edge)).toBe(unshownAnswerText);
    expect(await correctedChoiceAt('declinX\u007fe', edge + 1)).toBe('decline');
  });

  const correctedAfterResize = async (resizedAt: (chunk: string) => boolean) => {
    const stdin = new PromptedTerminal(['declinX\u007fe']);
    const stderr = new TerminalOutput(standard, (output, chunk) => {
      if (resizedAt(chunk)) output.resize({ rows: 24, columns: 120 });
      if (!isAnswerEcho(chunk)) stdin.answerPrompt();
    });
    return typedText(await protectedChoice(stdin, stderr));
  };

  it('refuses a choice corrected with backspace after the terminal width changed while it was typed', async () => {
    expect(await correctedAfterResize((chunk) => chunk === 'd')).toBe(unshownAnswerText);
  });

  it('refuses a choice corrected with backspace after the terminal width changed between showing the prompt and reading the answer', async () => {
    expect(await correctedAfterResize((chunk) => chunk === choicePrompt)).toBe(unshownAnswerText);
  });

  it('refuses an answer when the terminal shrank silently before the answer was checked', async () => {
    const stdin = new PromptedTerminal(['global']);
    const stderr = new TerminalOutput(standard, (output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      output.resizeSilently({ rows: 1, columns: 30 });
      stdin.answerPrompt();
    });

    const typed = await protectedChoice(stdin, stderr);

    expect(typedText(typed)).toBe(choiceRefusals.tooSmall);
  });

  it('wipes the answer it read when it refuses it because the terminal shrank silently before the answer was checked', async () => {
    const answer = 'qzxwv';
    const stdin = new PromptedTerminal([answer]);
    const stderr = new TerminalOutput(standard, (output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      output.resizeSilently({ rows: 1, columns: 30 });
      stdin.answerPrompt();
    });
    const tracking = trackSecretBuffers(answer);
    let typed: Buffer | { readonly message: string };
    try {
      typed = await protectedChoice(stdin, stderr);
    } finally {
      tracking.stop();
    }

    expect({ typed: typedText(typed), holding: tracking.holding() }).toEqual({
      typed: choiceRefusals.tooSmall,
      holding: 0,
    });
  });

  it('says the answer was cancelled when it was cancelled after the terminal shrank silently', async () => {
    const stdin = new PromptedTerminal(['glo\u0003']);
    const stderr = new TerminalOutput(standard, (output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      output.resizeSilently({ rows: 1, columns: 30 });
      stdin.answerPrompt();
    });

    const typed = await protectedChoice(stdin, stderr);

    expect(typedText(typed)).toBe(cancelledAnswerText);
  });

  it('refuses an answer after a resize while it waited left the prompt unable to fit', async () => {
    const stdin = new PromptedTerminal(['global']);
    const stderr = new TerminalOutput(standard, (output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      output.resize({ rows: 1, columns: 30 });
      output.resize(standard);
      stdin.answerPrompt();
    });

    const typed = await protectedChoice(stdin, stderr);

    expect(typedText(typed)).toBe(choiceRefusals.tooSmall);
  });
});

describe('askConsent while typed-ahead input keeps arriving', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('declines without showing its prompt, and closes stdin, when a yes keeps arriving for over a second without a pause', async () => {
    fakeStreamingTimers();
    const stdin = new StreamingTerminal('yes\r');
    const stderr = new TerminalOutput(standard);
    try {
      const outcome = await advancedPastDrainLimit(
        Effect.runPromise(
          askConsent({ stderr, input: terminalOf(stdin) }, () => yesScreen(literal('Type yes: '))),
        ),
      );

      expect({ outcome, shown: stderr.text, closed: stdin.destroyed }).toEqual({
        outcome: 'input-still-arriving',
        shown: '',
        closed: true,
      });
    } finally {
      stdin.stopStreaming();
    }
  });

  it('shows its prompt and confirms a yes typed after it when typed-ahead input goes quiet within a second', async () => {
    fakeStreamingTimers();
    const stdin = new StreamingTerminal('yes\r');
    stdin.stopStreamingAfter(drainLimitMilliseconds / 2);
    const stderr = new TerminalOutput(standard, (_output, chunk) => {
      if (isAnswerEcho(chunk)) return;
      onceTheCommandReads(stdin, () => {
        stdin.push(Buffer.from('yes\r'));
      });
    });
    try {
      const outcome = await advancedPastDrainLimit(
        Effect.runPromise(
          askConsent({ stderr, input: terminalOf(stdin) }, () => yesScreen(literal('Type yes: '))),
        ),
      );

      expect({ outcome, shown: stderr.text }).toEqual({
        outcome: 'confirmed',
        shown: '\r\u001b[KType yes: yes\n',
      });
    } finally {
      stdin.stopStreaming();
    }
  });
});

const quietMilliseconds = 50;

describe('askConsent when stdin ends while it drains typed-ahead input', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops draining as soon as stdin ends, without waiting for the input to go quiet, and takes none of it as the answer', async () => {
    fakeStreamingTimers();
    const stdin = new TypingTerminal([]);
    stdin.typeNow('yes\r');
    stdin.push(null);
    const stderr = new TerminalOutput(standard);
    let outcome: string | undefined;

    const pending = Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () => yesScreen(literal('Type yes: '))),
    ).then((settled) => {
      outcome = settled;
    });
    for (let at = 1; at < quietMilliseconds; at += 1) await vi.advanceTimersByTimeAsync(1);

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'declined',
      shown: '\r\u001b[KType yes: \n',
    });
    await pending;
  });
});

describe('askProtectedLine while typed-ahead input keeps arriving', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses with the still-arriving reason when typing keeps arriving for a second after the Enter of a choice typed past its byte limit', async () => {
    fakeStreamingTimers();
    const stdin = new TypingTerminal([]);
    const stream = streamedInto(stdin, 'y');
    const stderr = new TerminalOutput(standard, typedPastLimitThen(stdin, stream.start));
    try {
      const typed = await advancedPastDrainLimit(protectedChoice(stdin, stderr));

      expect(typedText(typed)).toBe(stillArrivingText);
    } finally {
      stream.stop();
    }
  });

  it('refuses a choice typed past its byte limit as not shown, not as timed out, when its wait runs out while it discards the typing after Enter', async () => {
    fakeStreamingTimers();
    const stdin = new TypingTerminal([]);
    const stream = streamedInto(stdin, 'y');
    const waitMilliseconds = drainLimitMilliseconds / 5;
    const stderr = new TerminalOutput(
      standard,
      typedPastLimitThen(stdin, () => {
        stream.start();
        stream.stopAfter(waitMilliseconds * 2);
      }),
    );
    try {
      const typed = await advancedPastDrainLimit(
        Effect.runPromise(
          askProtectedLine({
            stream: stdin,
            output: stderr,
            prompt: choicePrompt,
            echo: 'decline',
            limit: 65,
            wait: { milliseconds: waitMilliseconds, message: 'timed out' },
            refusals: choiceRefusals,
          }),
        ),
      );

      expect(typedText(typed)).toBe(unshownAnswerText);
    } finally {
      stream.stop();
    }
  });

  it('says a choice typed past its byte limit was cancelled, not timed out, when Ctrl-C arrives after its wait ran out while it discards the typing after Enter', async () => {
    fakeStreamingTimers();
    const stdin = new TypingTerminal([]);
    const stream = streamedInto(stdin, 'y');
    const waitMilliseconds = drainLimitMilliseconds / 5;
    const stderr = new TerminalOutput(
      standard,
      typedPastLimitThen(stdin, () => {
        stream.start();
        stream.stopAfter(waitMilliseconds * 1.5);
        typedAfter(stdin, '\u0003', waitMilliseconds * 1.6);
      }),
    );
    try {
      const typed = await advancedPastDrainLimit(
        Effect.runPromise(
          askProtectedLine({
            stream: stdin,
            output: stderr,
            prompt: choicePrompt,
            echo: 'decline',
            limit: 65,
            wait: { milliseconds: waitMilliseconds, message: 'timed out' },
            refusals: choiceRefusals,
          }),
        ),
      );

      expect(typedText(typed)).toBe(cancelledAnswerText);
    } finally {
      stream.stop();
    }
  });

  it('refuses without showing its prompt and says that typed input kept arriving', async () => {
    fakeStreamingTimers();
    const stdin = new StreamingTerminal('global\r');
    const stderr = new TerminalOutput(standard);
    try {
      const typed = await advancedPastDrainLimit(protectedChoice(stdin, stderr));

      expect({ typed: typedText(typed), shown: stderr.text }).toEqual({
        typed: stillArrivingText,
        shown: '',
      });
    } finally {
      stdin.stopStreaming();
    }
  });
});

describe('readableAfterResize when the terminal grows wider', () => {
  it('counts rows at the width they were written, since a terminal that does not reflow keeps the earlier wrapping', () => {
    const text = [...Array.from({ length: 6 }, () => 'r'.repeat(70)), 'Type yes: yes'].join('\n');

    const readable = readableAfterResize({
      text,
      written: { screen: { rows: 24, columns: 60 }, width: 60 },
      now: { screen: { rows: 12, columns: 80 }, width: 80 },
    });

    expect(readable).toBe(false);
  });
});

describe('readableAfterResize when the terminal narrows', () => {
  const narrowed = (text: string): boolean =>
    readableAfterResize({
      text,
      written: { screen: { rows: 24, columns: 80 }, width: 80 },
      now: { screen: { rows: 24, columns: 60 }, width: 60 },
    });

  it('keeps a row of terms readable that stops one column short of the narrowed edge, and not one that reaches it', () => {
    expect(narrowed(`${'r'.repeat(59)}\nType yes: yes`)).toBe(true);
    expect(narrowed(`${'r'.repeat(60)}\nType yes: yes`)).toBe(false);
  });

  it('keeps a prompt row readable that wraps at the narrowed width while the screen still holds it', () => {
    expect(narrowed(`Terms\n${'p'.repeat(70)}`)).toBe(true);
  });
});

const typedThenMoreArriving =
  (stdin: TypingTerminal, answer: string, arriving: string) =>
  (_output: TerminalOutput, chunk: string): void => {
    if (isAnswerEcho(chunk)) return;
    onceTheCommandReads(stdin, () => {
      stdin.typeNow(answer);
      typedAfter(stdin, arriving, streamIntervalMilliseconds);
    });
  };

const refusalText = (answer: string | { readonly message: string }): string =>
  typeof answer === 'string' ? answer : answer.message;

describe('a setup choice prompt that refuses the answer it read', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('takes the line arriving after an answer that is none of its choices, so the shell is left none of it', async () => {
    fakeStreamingTimers();
    const stdin = new TypingTerminal([]);
    const stderr = new TerminalOutput(
      standard,
      typedThenMoreArriving(stdin, 'glbal\r', 'left over\r'),
    );

    const answer = await advancedPastDrainLimit(
      Effect.runPromise(readChoice({ stdin, stderr }, choicePrompt, ['global', 'decline'])),
    );

    expect({ refusal: refusalText(answer), unread: await unreadAfterTheCommand(stdin) }).toEqual({
      refusal: 'Choose one of global or decline.',
      unread: nothingUnread,
    });
  });
});
