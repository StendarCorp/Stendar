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
import { matching } from '../../../tests/matchers.js';
import { readChoice } from '../src/integration/ceremony.js';
import { readProtectedLine, refusalAfterProtectedRead } from '../src/integration/secret-input.js';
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

const shownAgain = 'The terminal window changed, so this is shown again. Type the answer again.\n';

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

const typingAtEachShowing = (
  stdin: TypingTerminal,
  prompt: string,
  typed: readonly ((output: TerminalOutput) => void)[],
) =>
  new TerminalOutput(
    standard,
    atEachShowing(prompt, (output, showing) => {
      onceTheCommandReads(stdin, () => typed[showing - 1]?.(output));
    }),
  );

const signalled = (signals: number) => (): void => {
  for (let sent = 0; sent < signals; sent += 1) windowSignal();
};

const resizedThenSignalled =
  (signals: number) =>
  (output: TerminalOutput): void => {
    output.resize({ rows: 30, columns: 90 });
    signalled(signals)();
  };

describe('askConsent and askProtectedLine show the terms again whenever the terminal window changed', () => {
  it.each([
    { change: 'a resize that arrives as one signal', changed: resizedThenSignalled(1) },
    { change: 'a resize that arrives as two signals', changed: resizedThenSignalled(2) },
    { change: 'one signal with no visible size change', changed: signalled(1) },
    { change: 'three signals with no visible size change', changed: signalled(3) },
    {
      change: 'a resize that no signal reported',
      changed: (output: TerminalOutput) => output.resizeSilently({ rows: 30, columns: 90 }),
    },
  ])(
    'takes no yes typed before $change was noticed, and confirms the yes typed after',
    async ({ changed }) => {
      const stdin = new TypingTerminal([]);
      const listening = process.listenerCount('SIGWINCH');
      const prompt = 'Terms\n\nType yes: ';
      const stderr = typingAtEachShowing(stdin, prompt, [
        (output) => {
          stdin.typeNow('yes\r');
          changed(output);
        },
        () => stdin.typeNow('yes\r'),
      ]);

      const outcome = await Effect.runPromise(
        askConsent({ stderr, input: terminalOf(stdin) }, () => yesScreen(literal(prompt))),
      );

      expect({
        outcome,
        shown: stderr.text.replace(`${prompt}yes\n${shownAgain}`, `${prompt}\n${shownAgain}`),
        listening: process.listenerCount('SIGWINCH'),
      }).toEqual({
        outcome: 'confirmed',
        shown: `${prompt}\n${shownAgain}${prompt}yes\n`,
        listening,
      });
    },
  );

  it('takes the no typed after the terms were shown again, not the yes typed before', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = typingAtEachShowing(stdin, 'Type yes: ', [
      () => {
        stdin.typeNow('yes\r');
        windowSignal();
      },
      () => stdin.typeNow('no\r'),
    ]);

    expect(await askedOnce(stdin, stderr)).toBe('declined');
  });

  it('does not join what was typed before the change to what is typed after the terms were shown again', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = typingAtEachShowing(stdin, 'Type yes: ', [
      () => {
        stdin.typeNow('ye');
        setImmediate(windowSignal);
      },
      () => stdin.typeNow('s\r'),
    ]);

    expect({ outcome: await askedOnce(stdin, stderr), shown: stderr.text }).toEqual({
      outcome: 'declined',
      shown: `Type yes: ye\n${shownAgain}Type yes: s\n`,
    });
  });

  it('takes no answer from a paste of several answers that spans the change', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = typingAtEachShowing(stdin, 'Type yes: ', [
      () => {
        stdin.typeNow('yes\ryes\r');
        windowSignal();
        setImmediate(() => stdin.typeNow('yes\ryes\r'));
        onceTheCommandReads(stdin, () => stdin.typeNow('yes\ryes\r'));
      },
      () => stdin.typeNow('no\r'),
    ]);

    expect(await askedOnce(stdin, stderr)).toBe('declined');
    expect(stderr.text.endsWith(`\n${shownAgain}Type yes: no\n`)).toBe(true);
  });

  it.each([
    { ends: 'Ctrl-C while they still arrive', typed: '\u0003', outcome: 'declined', showings: 1 },
    { ends: 'a yes once they stop', typed: 'yes\r', outcome: 'confirmed', showings: 2 },
  ])(
    'shows the terms again only once a flood of signals stops, and $ends ends the prompt',
    async ({ typed, outcome, showings }) => {
      const stdin = new TypingTerminal([]);
      let flooding = true;
      const flood = (): void => {
        if (!flooding) return;
        windowSignal();
        setImmediate(flood);
      };
      let shown = 0;
      const stderr = new TerminalOutput(
        standard,
        atEachShowing('Type yes: ', (_output, showing) => {
          shown = showing;
          if (showing === 2) {
            onceTheCommandReads(stdin, () => stdin.typeNow(typed));
            return;
          }
          flood();
          onceTheCommandReads(stdin, () => {
            onceTheCommandReads(stdin, () => {
              onceTheCommandReads(stdin, () => {
                if (typed === '\u0003') stdin.typeNow(typed);
                else flooding = false;
              });
            });
          });
        }),
      );

      try {
        expect({ outcome: await askedOnce(stdin, stderr), showings: shown }).toEqual({
          outcome,
          showings,
        });
      } finally {
        flooding = false;
      }
    },
  );

  it.each([
    { name: 'Ctrl-C just before the signal', key: '\u0003', signalFirst: false },
    { name: 'Ctrl-C right after the signal', key: '\u0003', signalFirst: true },
    { name: 'Ctrl-C after an Enter and before the signal', key: 'yes\r\u0003', signalFirst: false },
    { name: 'Ctrl-D just before the signal', key: '\u0004', signalFirst: false },
    { name: 'Ctrl-D right after the signal', key: '\u0004', signalFirst: true },
    { name: 'Ctrl-D after an Enter and before the signal', key: 'yes\r\u0004', signalFirst: false },
  ])('ends the prompt at $name, and shows nothing again', async ({ key, signalFirst }) => {
    const answers = [];
    for (const prompt of ['Type yes: ', choicePrompt]) {
      const stdin = new TypingTerminal([]);
      const stderr = typingAtEachShowing(stdin, prompt, [
        () => {
          if (signalFirst) windowSignal();
          stdin.typeNow(key);
          setImmediate(windowSignal);
        },
      ]);
      answers.push(
        prompt === choicePrompt
          ? typedText(await protectedChoice(stdin, stderr))
          : await askedOnce(stdin, stderr),
      );
      expect(stderr.text).not.toContain(shownAgain);
    }

    expect(answers).toEqual(['declined', cancelledAnswerText]);
  });

  const linkedSteps = (stdin: PromptedTerminal, stderr: TerminalOutput, accepted: string[]) =>
    Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () => [
        {
          above: literal('Above\n'),
          steps: ['first', 'yes'].map((phrase) => ({
            shown: phrase === 'first' ? literal('Terms\n\nType first: ') : literal('Type yes: '),
            echo: phrase,
            accepts: (answer: string) => {
              accepted.push(answer);
              return answer === phrase;
            },
          })),
        },
      ]),
    );

  it('shows the whole screen again when the window changes at a later step, and keeps the earlier answer without asking for it twice', async () => {
    const stdin = new TypingTerminal([]);
    const accepted: string[] = [];
    let yesShown = 0;
    const stderr = new TerminalOutput(standard, (_output, chunk) => {
      if (chunk.endsWith('Type first: '))
        onceTheCommandReads(stdin, () => stdin.typeNow('first\r'));
      if (!chunk.endsWith('Type yes: ')) return;
      yesShown += 1;
      if (yesShown === 1) windowSignal();
      else onceTheCommandReads(stdin, () => stdin.typeNow('yes\r'));
    });

    expect({
      outcome: await linkedSteps(stdin, stderr, accepted),
      shown: stderr.text,
      accepted,
    }).toEqual({
      outcome: 'confirmed',
      shown: `Above\nTerms\n\nType first: first\nType yes: \n${shownAgain}Above\nTerms\n\nType first: first\nType yes: yes\n`,
      accepted: ['first', 'yes'],
    });
  });

  it('shows the whole screen with the later step when the window changes between two steps', async () => {
    const stdin = new TypingTerminal([]);
    const accepted: string[] = [];
    const stderr = new TerminalOutput(standard, (_output, chunk) => {
      if (chunk.endsWith('Type first: ')) {
        onceTheCommandReads(stdin, () => {
          stdin.typeNow('first\r');
          onceTheCommandReads(stdin, windowSignal);
        });
      }
      if (chunk.endsWith('Type yes: ')) onceTheCommandReads(stdin, () => stdin.typeNow('yes\r'));
    });

    expect({
      outcome: await linkedSteps(stdin, stderr, accepted),
      shown: stderr.text,
      accepted,
    }).toEqual({
      outcome: 'confirmed',
      shown: `Above\nTerms\n\nType first: first\n${shownAgain}Above\nTerms\n\nType first: first\nType yes: yes\n`,
      accepted: ['first', 'yes'],
    });
  });

  it('refuses, and shows nothing again, once the terms no longer fit, even after the window grows back', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = typingAtEachShowing(stdin, 'Type yes: ', [
      (output) => {
        output.resize({ rows: 2, columns: 80 });
        windowSignal();
        output.resize(standard);
        windowSignal();
        stdin.typeNow('yes\r');
      },
    ]);

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        yesScreen(literal('A\nB\nC\n\nType yes: ')),
      ),
    );

    expect(outcome).toBe('terminal-too-small');
    expect(stderr.text).not.toContain(shownAgain);
  });

  it.each([
    { typed: 'before the change', enterFirst: true },
    { typed: 'after the change', enterFirst: false },
  ])(
    'refuses without waiting for another key when the terms stop fitting after it dropped an Enter typed $typed',
    async ({ enterFirst }) => {
      const enterThenTooSmall = (prompt: string) => {
        const stdin = new TypingTerminal([]);
        const stderr = typingAtEachShowing(stdin, prompt, [
          (output) => {
            if (enterFirst) stdin.typeNow('yes\r');
            output.resize({ rows: 20, columns: 70 });
            if (!enterFirst) stdin.typeNow('yes\r');
            onceTheCommandReads(stdin, () => output.resize({ rows: 1, columns: 20 }));
          },
        ]);
        return { stdin, stderr };
      };
      const terms = literal('A\nB\nC\n\nType yes: ');
      const asked = enterThenTooSmall(terms);
      const chosen = enterThenTooSmall(choicePrompt);

      const refused = [
        await Effect.runPromise(
          askConsent({ stderr: asked.stderr, input: terminalOf(asked.stdin) }, () =>
            yesScreen(terms),
          ),
        ),
        typedText(await protectedChoice(chosen.stdin, chosen.stderr)),
      ];

      expect(`${asked.stderr.text}${chosen.stderr.text}`).not.toContain(shownAgain);
      expect(refused).toEqual(['terminal-too-small', choiceRefusals.tooSmall]);
    },
  );

  it('shows no later screen once the terms stopped fitting between two screens, even after the window grows back', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = typingAtEachShowing(stdin, 'Type yes: ', [
      (output) => {
        stdin.typeNow('yes\r');
        onceTheCommandReads(stdin, () => {
          output.resize({ rows: 1, columns: 80 });
          output.resize(standard);
        });
      },
    ]);

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        [literal('One\n\nType yes: '), literal('Two\n\nType yes: ')].map((shown) => ({
          above: literal(''),
          steps: [phraseStep({ shown, phrase: 'yes' })],
        })),
      ),
    );

    expect({ outcome, shown: stderr.text }).toEqual({
      outcome: 'terminal-too-small',
      shown: 'One\n\nType yes: yes\n',
    });
  });

  it('refuses when the terms stop fitting while it waits to show them again', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = typingAtEachShowing(stdin, 'Type yes: ', [
      (output) => {
        windowSignal();
        onceTheCommandReads(stdin, () => {
          output.resizeSilently({ rows: 2, columns: 80 });
          onceTheCommandReads(stdin, () => stdin.typeNow('yes\r'));
        });
      },
    ]);

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        yesScreen(literal('A\nB\nC\n\nType yes: ')),
      ),
    );

    expect(outcome).toBe('terminal-too-small');
    expect(stderr.text).not.toContain(shownAgain);
  });

  it('takes only the choice typed after the question was shown again, and leaves no copy of what was typed before', async () => {
    const stdin = new TypingTerminal([]);
    const before = 'qzxwv';
    const stderr = typingAtEachShowing(stdin, choicePrompt, [
      () => {
        stdin.typeNow(before);
        setImmediate(windowSignal);
      },
      () => stdin.typeNow('decline\r'),
    ]);
    const tracking = trackSecretBuffers(before);
    let typed: Buffer | { readonly message: string };
    try {
      typed = await protectedChoice(stdin, stderr);
    } finally {
      tracking.stop();
    }

    expect({ typed: typedText(typed), shown: stderr.text, holding: tracking.holding() }).toEqual({
      typed: 'decline',
      shown: `${choicePrompt}${before}\n${shownAgain}${choicePrompt}decline\n`,
      holding: 0,
    });
  });
});

describe('a question that ended gives the terminal back within one second, while keys keep arriving', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  interface Typing {
    readonly atFirst: (stdin: TypingTerminal) => void;
    readonly at?: Readonly<Record<number, (stdin: TypingTerminal, output: TerminalOutput) => void>>;
    readonly pauses?: { readonly from: number; readonly to: number };
  }

  const readers = [
    {
      reader: 'terms',
      cancelled: 'declined',
      tooSmall: 'terminal-too-small',
      stillArriving: 'input-still-arriving',
    },
    {
      reader: 'choice',
      cancelled: cancelledAnswerText,
      tooSmall: choiceRefusals.tooSmall,
      stillArriving: stillArrivingText,
    },
  ] as const;
  const cancelKeys = [
    { key: 'Ctrl-C', typed: '\u0003' },
    { key: 'Ctrl-D', typed: '\u0004' },
  ] as const;
  const cancelled = readers.flatMap((asked) =>
    cancelKeys.map((cancel) => ({ ...asked, ...cancel })),
  );

  const released = async (reader: (typeof readers)[number]['reader'], typing: Typing) => {
    fakeStreamingTimers();
    const stdin = new TypingTerminal([]);
    let elapsed = Number.NaN;
    const stderr = typingAtEachShowing(stdin, reader === 'terms' ? 'Type yes: ' : choicePrompt, [
      () => {
        elapsed = 0;
        typing.atFirst(stdin);
      },
    ]);
    const ended: { readonly said: string; readonly after: number }[] = [];
    const pending = (
      reader === 'terms' ? askedOnce(stdin, stderr) : protectedChoice(stdin, stderr).then(typedText)
    ).then((said) => {
      ended.push({ said, after: elapsed });
    });
    while (ended.length === 0 && !(elapsed > drainLimitMilliseconds * 3)) {
      elapsed += 1;
      typing.at?.[elapsed]?.(stdin, stderr);
      const paused =
        typing.pauses !== undefined && elapsed > typing.pauses.from && elapsed < typing.pauses.to;
      if (!paused && elapsed % streamIntervalMilliseconds === 0) stdin.typeNow('y');
      await vi.advanceTimersByTimeAsync(1);
    }
    await pending;
    return {
      said: ended[0]?.said,
      after: ended[0]?.after ?? Number.NaN,
      raw: stdin.isRaw,
      askedAgain: stderr.text.includes(shownAgain),
      leftForTheShell: stdin.readableLength,
      timers: vi.getTimerCount(),
    };
  };

  const givenBack = { raw: false, askedAgain: false, leftForTheShell: 0, timers: 0 };

  it.each(cancelled.flatMap((asked) => [150, 900].map((pressed) => ({ ...asked, pressed }))))(
    'counts the second from $key pressed $pressed ms after a resize, at a $reader prompt',
    async ({ reader, typed, cancelled: said, pressed }) => {
      const { after, ...ending } = await released(reader, {
        atFirst: windowSignal,
        at: { [pressed]: (stdin) => stdin.typeNow(typed) },
      });

      expect(ending).toEqual({ said, ...givenBack });
      expect(after - pressed).toBeGreaterThanOrEqual(drainLimitMilliseconds - 1);
      expect(after - pressed).toBeLessThanOrEqual(drainLimitMilliseconds + 2);
    },
  );

  it.each(cancelled)(
    'counts the second from the Enter of an answer that is too long, not again from $key after it, at a $reader prompt',
    async ({ reader, key, typed, cancelled: said, stillArriving }) => {
      const { after, ...ending } = await released(reader, {
        atFirst: (stdin) => stdin.typeNow(`${'x'.repeat(70)}\r`),
        at: { 900: (stdin) => stdin.typeNow(typed) },
      });

      expect(ending).toEqual({ said: key === 'Ctrl-C' ? said : stillArriving, ...givenBack });
      expect(after).toBeLessThanOrEqual(drainLimitMilliseconds + 2);
    },
  );

  it.each([
    { when: 'later', withEnter: '', later: '\u0003' },
    { when: 'in the same burst as the Enter', withEnter: '\u0003', later: 'y' },
  ])(
    'keeps the same second, and says cancelled, when a hidden answer is refused in a second step after Ctrl-C $when',
    async ({ withEnter, later }) => {
      fakeStreamingTimers();
      const stdin = new TypingTerminal([]);
      const keys = streamedInto(stdin, 'y');
      let said: string | undefined;
      stdin.typeNow(`too long\r${withEnter}`);
      keys.start();
      typedAfter(stdin, later, drainLimitMilliseconds * 0.9);
      const pending = readProtectedLine(stdin, 3, new AbortController().signal)
        .then((read) =>
          Effect.runPromise(
            refusalAfterProtectedRead({
              stream: stdin,
              text: { refused: read.kind, cancelled: cancelledAnswerText },
            }),
          ),
        )
        .then((refusal) => {
          said = refusal.message;
        });
      try {
        await vi.advanceTimersByTimeAsync(drainLimitMilliseconds + streamIntervalMilliseconds);

        expect({ said, raw: stdin.isRaw }).toEqual({ said: cancelledAnswerText, raw: false });
      } finally {
        keys.stop();
        await advancedPastDrainLimit(pending);
      }
    },
  );

  it.each(readers)(
    'still refuses held keys at a $reader prompt that a second resize left unable to fit, when no answer was typed',
    async ({ reader, stillArriving }) => {
      const pauses = { from: 800, to: 870 };
      const { after, ...ending } = await released(reader, {
        atFirst: windowSignal,
        at: {
          [pauses.from + 10]: (_stdin, output) => output.resize({ rows: 1, columns: 8 }),
        },
        pauses,
      });

      expect(ending).toEqual({ said: stillArriving, ...givenBack });
      expect(after).toBeLessThan(pauses.to + drainLimitMilliseconds);
    },
  );

  it.each([
    ...readers.map((asked) => ({
      ...asked,
      key: 'an Enter',
      typed: 'yes\r',
      said: asked.tooSmall,
    })),
    ...cancelled.map((asked) => ({ ...asked, said: asked.cancelled })),
  ])(
    'does not wait for quiet twice when $key was typed during a resize and the next one leaves the $reader prompt unable to fit',
    async ({ reader, typed, said }) => {
      const pauses = { from: 800, to: 870 };
      const { after, ...ending } = await released(reader, {
        atFirst: windowSignal,
        at: {
          [pauses.from - 100]: (stdin) => stdin.typeNow(typed),
          [pauses.from + 10]: (_stdin, output) => output.resize({ rows: 1, columns: 8 }),
        },
        pauses,
      });

      expect(ending).toEqual({ said, ...givenBack });
      expect(after).toBeLessThan(pauses.to);
    },
  );
});

describe('askConsent and askProtectedLine bound the wait for a quiet keyboard after the terminal window changed', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses with the still-arriving reason when input never stops for a second after the change', async () => {
    fakeStreamingTimers();
    const said = [];
    for (const prompt of ['Type yes: ', choicePrompt]) {
      const stdin = new TypingTerminal([]);
      const stream = streamedInto(stdin, 'yes\r');
      const stderr = typingAtEachShowing(stdin, prompt, [
        () => {
          windowSignal();
          stream.start();
        },
      ]);
      try {
        said.push(
          prompt === choicePrompt
            ? typedText(await advancedPastDrainLimit(protectedChoice(stdin, stderr)))
            : await advancedPastDrainLimit(askedOnce(stdin, stderr)),
        );
      } finally {
        stream.stop();
      }
      expect(stderr.text).not.toContain(shownAgain);
    }

    expect(said).toEqual(['input-still-arriving', stillArrivingText]);
  });

  it('ends a choice whose wait ran out while it was typed when the window then changes, and does not ask for it again', async () => {
    fakeStreamingTimers();
    const stdin = new TypingTerminal([]);
    const stderr = typingAtEachShowing(stdin, choicePrompt, [() => stdin.typeNow('gl')]);
    const pending = protectedChoice(stdin, stderr, {
      milliseconds: drainLimitMilliseconds,
      message: 'no choice in time',
    });
    await vi.advanceTimersByTimeAsync(drainLimitMilliseconds + quietMilliseconds * 2);
    windowSignal();
    const typed = await advancedPastDrainLimit(pending);

    expect({ typed: typedText(typed), shown: stderr.text }).toEqual({
      typed: 'no choice in time',
      shown: `${choicePrompt}gl\n`,
    });
  });

  it('ends a choice at its one wait, however often the question was shown again', async () => {
    fakeStreamingTimers();
    const stdin = new TypingTerminal([]);
    let now = 0;
    const shownAt: number[] = [];
    const stderr = new TerminalOutput(
      standard,
      atEachShowing(choicePrompt, () => {
        shownAt.push(now);
      }),
    );
    const ended: { readonly at: number; readonly said: string }[] = [];

    const pending = protectedChoice(stdin, stderr, {
      milliseconds: drainLimitMilliseconds,
      message: 'no choice in time',
    }).then((typed) => {
      ended.push({ at: now, said: typedText(typed) });
    });
    while (ended.length === 0 && now < drainLimitMilliseconds * 2) {
      now += 1;
      if (now === (shownAt.at(-1) ?? now) + 30) windowSignal();
      await vi.advanceTimersByTimeAsync(1);
    }
    await pending;

    expect(ended[0]?.said).toBe('no choice in time');
    expect(shownAt.length).toBeGreaterThan(5);
    expect((ended[0]?.at ?? 0) - (shownAt[0] ?? 0)).toBeLessThan(drainLimitMilliseconds * 1.1);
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
  resizeWithoutEvent(size: Size): void {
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
      if (output instanceof NodeTerminalOutput) output.resizeWithoutEvent({ rows: 2, columns: 80 });
      stdin.answerPrompt();
    });

    const outcome = await Effect.runPromise(
      askConsent({ stderr, input: terminalOf(stdin) }, () =>
        yesScreen(literal('A\nB\nC\n\nType yes: ')),
      ),
    );

    expect(outcome).toBe('terminal-too-small');
  });

  it('declines a yes when a signal finds the terminal shrunk and only the cached size is stale, even after the window grows back', async () => {
    const stdin = new TypingTerminal([]);
    const stderr = new NodeTerminalOutput(
      standard,
      atEachShowing('Type yes: ', (output) => {
        if (!(output instanceof NodeTerminalOutput)) return;
        onceTheCommandReads(stdin, () => {
          output.resizeWithoutEvent({ rows: 2, columns: 80 });
          windowSignal();
          output.resizeWithoutEvent(standard);
          windowSignal();
          stdin.typeNow('yes\r');
        });
      }),
    );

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
      if (output instanceof NodeTerminalOutput) output.resizeWithoutEvent({ rows: 1, columns: 30 });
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

  it.each([
    { when: 'while it was typed', resizedAt: 'd' },
    { when: 'between showing the prompt and reading the answer', resizedAt: choicePrompt },
  ])(
    'asks for the choice again after the terminal width changed $when, and takes the choice corrected with backspace at the new width',
    async ({ resizedAt }) => {
      const stdin = new PromptedTerminal(['declinX\u007fe', 'globaX\u007fl']);
      let resized = false;
      const stderr = new TerminalOutput(standard, (output, chunk) => {
        if (!resized && chunk === resizedAt) {
          resized = true;
          output.resize({ rows: 24, columns: 120 });
        }
        if (!isAnswerEcho(chunk)) stdin.answerPrompt();
      });

      const typed = await protectedChoice(stdin, stderr);

      expect({ typed: typedText(typed), shown: stderr.text }).toEqual({
        typed: 'global',
        shown: matching.stringContaining(
          `\n${shownAgain}${choicePrompt}globaX\r\u001b[K${choicePrompt}global\n`,
        ),
      });
    },
  );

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
