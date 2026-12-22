import { Readable, Writable } from 'node:stream';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiClientMarkers } from '../src/integration/ai-client-markers.js';
import {
  loginPassphraseReadLimit,
  confirmLoginPassphrasePrompt,
  controllingTerminalFor,
  loginPassphrasePrompt,
  markerConfirmationPhrase,
  markerConfirmationPrompt,
  markerNotice,
  readLoginPassphrase,
  markerGate,
  readRuledCommandSecret,
  readNewLoginPassphrase,
  terminalPromptWaitMilliseconds,
  type LoginPassphrasePurpose,
  type PassphraseSource,
} from '../src/integration/login-passphrase.js';
import {
  cancelledAnswerText,
  confirmationTooSmallText,
  loginRefusalTexts,
  mismatchedLoginPassphraseText,
  outputNotTerminalText,
  isAnswerEcho,
  nothingUnread,
  onceTheCommandReads,
  PromptedTerminal,
  promptedTerminal,
  promptedTerminalTypingAhead,
  separateTerminal,
  StuckTerminal,
  terminalWritten,
  TypedTerminal,
  UnreadableTerminal,
  UnreadInput,
  unreadAfterTheCommand,
  unshownAnswerText,
  written,
} from './passphrase-terminal-harness.js';
import {
  advancedPastDrainLimit,
  fakeStreamingTimers,
  streamIntervalMilliseconds,
  typedAfter,
} from './streaming-terminal.js';
import type { SecretInputStream, SecretRead } from '../src/integration/secret-input.js';

const passphrase = 'login-rule-passphrase-4471';

afterEach(() => {
  vi.useRealTimers();
});

const source = (overrides: Partial<PassphraseSource> = {}) => {
  const stderr = written();
  const descriptorReads: number[] = [];
  const value: PassphraseSource = {
    stdin: Readable.from([Buffer.from(`${passphrase}\n`)]) as SecretInputStream,
    stderr: stderr.stream,
    stdinIsTTY: false,
    readFileDescriptor: ({ fd }) => {
      descriptorReads.push(fd);
      return Buffer.from(`${passphrase}\n`);
    },
    env: {},
    platform: 'linux',
    ...(overrides.platform === 'win32' ? {} : { controllingTerminal: () => undefined }),
    ...overrides,
  };
  return { value, stderr: stderr.text, descriptorReads };
};

const read = (input: {
  readonly source: PassphraseSource;
  readonly automation: boolean;
  readonly secretFd?: number;
  readonly purpose?: LoginPassphrasePurpose;
}): Promise<SecretRead> =>
  Effect.runPromise(
    readLoginPassphrase({
      source: input.source,
      purpose: input.purpose ?? 'login',
      secretFd: input.secretFd,
      readLimit: loginPassphraseReadLimit,
      automation: input.automation,
    }),
  );

const valueOf = (result: SecretRead): string =>
  result.kind === 'secret' ? result.reveal((text) => text) : `rejected: ${result.message}`;

const marked = { CLAUDECODE: '1' } as const;

const drainAfterTheWaitMilliseconds = 100;

describe('the login passphrase terminal rule', () => {
  it('refuses a piped login passphrase without the automation flag and leaves stdin unread', async () => {
    const stdin = new UnreadInput();
    const result = await read({ source: source({ stdin }).value, automation: false });
    expect(result).toEqual({ kind: 'rejected', message: loginRefusalTexts.terminalRequired });
    expect(stdin.reads).toBe(0);
  });

  it('refuses a login passphrase descriptor without the automation flag and leaves it unread', async () => {
    const input = source();
    const result = await read({ source: input.value, automation: false, secretFd: 3 });
    expect(result).toEqual({ kind: 'rejected', message: loginRefusalTexts.terminalRequired });
    expect(input.descriptorReads).toEqual([]);
  });

  it('accepts a piped login passphrase with the automation flag when no marker is set', async () => {
    expect(valueOf(await read({ source: source().value, automation: true }))).toBe(passphrase);
  });

  it('accepts a login passphrase descriptor with the automation flag when no marker is set', async () => {
    const input = source();
    expect(valueOf(await read({ source: input.value, automation: true, secretFd: 3 }))).toBe(
      passphrase,
    );
    expect(input.descriptorReads).toEqual([3]);
  });

  it.each(aiClientMarkers)(
    'refuses a piped login passphrase with the automation flag when %s is set and no terminal can confirm it',
    async (marker) => {
      const stdin = new UnreadInput();
      const result = await read({
        source: source({ stdin, env: { [marker]: 'set' } }).value,
        automation: true,
      });
      expect(result).toEqual({
        kind: 'rejected',
        message: loginRefusalTexts.confirmationUnavailable,
      });
      expect(stdin.reads).toBe(0);
    },
  );

  it('asks the human to type exactly the word confirm', () => {
    expect(markerConfirmationPhrase).toBe('confirm');
    expect(markerConfirmationPrompt).toBe(
      'An AI agent may have started this command. If you are running it yourself, type "confirm" to continue: ',
    );
  });

  it('refuses a terminal stdin that cannot hide typing with the terminal refusal, not advice to pipe the passphrase', async () => {
    const stdin = new UnreadInput();
    const result = await read({
      source: source({ stdin, stdinIsTTY: true }).value,
      automation: false,
    });
    expect(result).toEqual({ kind: 'rejected', message: loginRefusalTexts.terminalRequired });
    expect(stdin.reads).toBe(0);
  });

  it('refuses a terminal whose raw mode does not take effect with the terminal refusal, without a prompt or a read', async () => {
    const stdin = new StuckTerminal();
    const input = source({ stdin, stdinIsTTY: true });
    const result = await read({ source: input.value, automation: false });
    expect(result).toEqual({ kind: 'rejected', message: loginRefusalTexts.terminalRequired });
    expect(input.stderr()).toBe('');
    expect(stdin.reads).toBe(0);
  });

  it('refuses with the terminal rule, not advice to pipe the passphrase, when the terminal read itself fails', async () => {
    const stdin = new UnreadableTerminal();
    const result = await read({
      source: source({ stdin, stdinIsTTY: true }).value,
      automation: false,
    });
    expect(result).toEqual({
      kind: 'rejected',
      message: loginRefusalTexts.terminalUnreadable,
    });
    expect(loginRefusalTexts.terminalUnreadable).not.toContain('--secret-fd');
  });

  it('treats a marker with an empty value as unset', async () => {
    const result = await read({
      source: source({ env: { CLAUDECODE: '' } }).value,
      automation: true,
    });
    expect(valueOf(result)).toBe(passphrase);
  });

  it('reads the piped passphrase with the automation flag once the human types the confirmation at the controlling terminal', async () => {
    const confirming = separateTerminal([markerConfirmationPhrase]);
    const result = await read({
      source: source({ env: marked, controllingTerminal: () => confirming.terminal }).value,
      automation: true,
    });
    expect(valueOf(result)).toBe(passphrase);
    expect(confirming.output.text()).toBe(
      `${markerConfirmationPrompt}${markerConfirmationPhrase}\n`,
    );
    expect(confirming.input.rawModes).toEqual([true, false]);
    expect(confirming.released()).toBe(1);
  });

  it('shows the confirmation prompt only after the controlling terminal reports raw mode', async () => {
    const input = new PromptedTerminal([markerConfirmationPhrase]);
    const states: { readonly text: string; readonly raw: boolean }[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        states.push({ text: String(chunk), raw: input.isRaw });
        input.answerPrompt();
        callback();
      },
    });
    Object.assign(output, { isTTY: true });
    const result = await read({
      source: source({
        env: marked,
        controllingTerminal: () => ({ input, output, release: () => undefined }),
      }).value,
      automation: true,
    });
    expect(valueOf(result)).toBe(passphrase);
    expect(states[0]).toEqual({ text: markerConfirmationPrompt, raw: true });
    expect(states.every((state) => state.raw)).toBe(true);
    expect(input.rawModes).toEqual([true, false]);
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
    'refuses the confirmation, writes no prompt, leaves stdin unread, and releases the terminal when switching to raw mode %s',
    async (_name, onRaw) => {
      class UnprotectedTerminal extends UnreadInput {
        isRaw = false;
        setRawMode(mode: boolean): this {
          if (mode) onRaw();
          return this;
        }
      }
      const confirming = new UnprotectedTerminal();
      const output = terminalWritten();
      const stdin = new UnreadInput();
      let released = 0;
      const result = await read({
        source: source({
          stdin,
          env: marked,
          controllingTerminal: () => ({
            input: confirming,
            output: output.stream,
            release: () => {
              released += 1;
            },
          }),
        }).value,
        automation: true,
      });
      expect(result).toEqual({
        kind: 'rejected',
        message: loginRefusalTexts.confirmationUnavailable,
      });
      expect(output.text()).toBe('');
      expect(confirming.reads).toBe(0);
      expect(stdin.reads).toBe(0);
      expect(released).toBe(1);
    },
  );

  it('refuses a confirm typed before its prompt appeared, even when the human then types something else', async () => {
    const confirming = separateTerminal(['no']);
    confirming.input.push(Buffer.from(`${markerConfirmationPhrase}\r`));
    const stdin = new UnreadInput();
    const result = await read({
      source: source({ stdin, env: marked, controllingTerminal: () => confirming.terminal }).value,
      automation: true,
    });
    expect(result).toEqual({
      kind: 'rejected',
      message: loginRefusalTexts.confirmationMismatch,
    });
    expect(confirming.output.text()).toBe(`\r\u001b[K${markerConfirmationPrompt}no\n`);
    expect(stdin.reads).toBe(0);
    expect(confirming.released()).toBe(1);
  });

  it('cancels on a Ctrl-C typed before the confirmation prompt, as at the prompt, and lets go of the terminal', async () => {
    const confirming = separateTerminal([markerConfirmationPhrase]);
    confirming.input.push(Buffer.from('\u0003'));
    const stdin = new UnreadInput();
    const result = await read({
      source: source({ stdin, env: marked, controllingTerminal: () => confirming.terminal }).value,
      automation: true,
    });
    expect(result).toEqual({
      kind: 'rejected',
      message: cancelledAnswerText,
    });
    expect(confirming.output.text()).toBe('');
    expect(confirming.input.destroyed).toBe(true);
    expect(stdin.reads).toBe(0);
    expect(confirming.released()).toBe(1);
  });

  it.each([
    { key: 'Ctrl-C', byte: '\u0003' },
    { key: 'Ctrl-D', byte: '\u0004' },
  ])(
    'cancels the confirmation at $key typed at the prompt, says the answer was cancelled, and ends the prompt line',
    async ({ byte }) => {
      const confirming = separateTerminal([`co${byte}`]);
      const stdin = new UnreadInput();
      const result = await read({
        source: source({ stdin, env: marked, controllingTerminal: () => confirming.terminal })
          .value,
        automation: true,
      });
      expect(result).toEqual({ kind: 'rejected', message: cancelledAnswerText });
      expect(confirming.output.text()).toBe(`${markerConfirmationPrompt}co\n`);
      expect(stdin.reads).toBe(0);
      expect(confirming.released()).toBe(1);
    },
  );

  it.each([
    [
      'stderr is piped or redirected',
      () => written(),
      'The confirmation prompt is shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.',
    ],
    [
      'the terminal is too small for the prompt and its answer',
      () => {
        const output = terminalWritten();
        Object.assign(output.stream, { rows: 1, columns: 10 });
        return output;
      },
      'The terminal is too small to show the confirmation prompt with its answer, or its window changed while the prompt was open. The prompt took no answer. Make the terminal larger and run the command again.',
    ],
  ])(
    'refuses the confirmation without showing it when %s, and says so without naming terms',
    async (_case, outputFor, refusal) => {
      const confirming = new PromptedTerminal([markerConfirmationPhrase]);
      const output = outputFor();
      const stdin = new UnreadInput();
      const result = await read({
        source: source({
          stdin,
          env: marked,
          controllingTerminal: () => ({
            input: confirming,
            output: output.stream,
            release: () => undefined,
          }),
        }).value,
        automation: true,
      });
      expect({ result, shown: output.text(), reads: stdin.reads }).toEqual({
        result: { kind: 'rejected', message: refusal },
        shown: '',
        reads: 0,
      });
    },
  );

  it('refuses a confirmation longer than the prompt shows, even when it starts with confirm, and leaves stdin unread', async () => {
    const confirming = separateTerminal(['confirmed']);
    const stdin = new UnreadInput();
    const result = await read({
      source: source({ stdin, env: marked, controllingTerminal: () => confirming.terminal }).value,
      automation: true,
    });
    expect(result).toEqual({ kind: 'rejected', message: unshownAnswerText });
    expect(confirming.output.text()).toBe(`${markerConfirmationPrompt}confirm\n`);
    expect(stdin.reads).toBe(0);
    expect(confirming.released()).toBe(1);
  });

  it('refuses a mistyped confirmation, leaves stdin unread, and releases the controlling terminal', async () => {
    const confirming = separateTerminal(['confirn']);
    const stdin = new UnreadInput();
    const result = await read({
      source: source({ stdin, env: marked, controllingTerminal: () => confirming.terminal }).value,
      automation: true,
    });
    expect(result).toEqual({
      kind: 'rejected',
      message: loginRefusalTexts.confirmationMismatch,
    });
    expect(stdin.reads).toBe(0);
    expect(confirming.released()).toBe(1);
  });

  it('refuses and leaves stdin unread when the controlling terminal is too small to show the confirmation prompt', async () => {
    const confirming = separateTerminal([markerConfirmationPhrase]);
    Object.assign(confirming.output.stream, { rows: 1, columns: 30 });
    const stdin = new UnreadInput();
    const result = await read({
      source: source({ stdin, env: marked, controllingTerminal: () => confirming.terminal }).value,
      automation: true,
    });
    expect(result).toEqual({
      kind: 'rejected',
      message: confirmationTooSmallText,
    });
    expect(confirming.output.text()).toBe('');
    expect(stdin.reads).toBe(0);
  });

  it('with a marker set, writes the notice line and reads a passphrase typed at the terminal without asking for the typed confirmation', async () => {
    const terminal = promptedTerminal([passphrase]);
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    const result = await read({ source: input.value, automation: false });
    expect(valueOf(result)).toBe(passphrase);
    expect(terminal.output.text()).toBe(
      'An AI agent may have started this command. Type your passphrase only if you started it yourself.\nLogin passphrase: \n',
    );
  });

  it('with a marker set, discards a passphrase typed before the notice line and its prompt and takes the one typed after', async () => {
    const terminal = promptedTerminal([passphrase]);
    terminal.input.push(Buffer.from('typed-before-the-notice\r'));
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    const result = await read({ source: input.value, automation: false });
    expect(valueOf(result)).toBe(passphrase);
    expect(terminal.output.text()).toBe(`${markerNotice}\n\r\u001b[K${loginPassphrasePrompt}\n`);
  });

  it('without a marker, takes a passphrase typed at the terminal before its prompt appeared', async () => {
    const terminal = promptedTerminal(['never-read']);
    terminal.input.push(Buffer.from(`${passphrase}\r`));
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
    });
    const result = await read({ source: input.value, automation: false });
    expect(valueOf(result)).toBe(passphrase);
    expect(terminal.output.text()).toBe(`${loginPassphrasePrompt}\n`);
  });

  it('with a marker set, refuses a passphrase typed at the terminal when stderr is not a terminal, before any notice, prompt, or read', async () => {
    const terminal = new TypedTerminal([passphrase]);
    const input = source({ stdin: terminal, stdinIsTTY: true, env: marked });
    const result = await read({ source: input.value, automation: false });
    expect(result).toEqual({
      kind: 'rejected',
      message: outputNotTerminalText,
    });
    expect(input.stderr()).toBe('');
    expect(terminal.rawModes).toEqual([]);
  });

  it('shows the marker notice once in a command, not again for the repeated new passphrase', async () => {
    const terminal = promptedTerminal([passphrase, passphrase]);
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    expect(valueOf(await read({ source: input.value, automation: false, purpose: 'new' }))).toBe(
      passphrase,
    );
    expect(
      valueOf(await read({ source: input.value, automation: false, purpose: 'confirm-new' })),
    ).toBe(passphrase);
    expect(terminal.output.text()).toBe(
      `${markerNotice}\nLogin passphrase: \nConfirm login passphrase: \n`,
    );
  });

  it('with a marker set, discards typing from before the confirm prompt and takes the new login passphrase typed after it', async () => {
    const terminal = promptedTerminalTypingAhead({
      answers: [passphrase, passphrase],
      afterTheFirstAnswer: 'typed-before-the-confirm\r',
    });
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    expect(valueOf(await read({ source: input.value, automation: false, purpose: 'new' }))).toBe(
      passphrase,
    );
    expect(
      valueOf(await read({ source: input.value, automation: false, purpose: 'confirm-new' })),
    ).toBe(passphrase);
    expect(terminal.output.text()).toBe(
      `${markerNotice}\n${loginPassphrasePrompt}\n\r\u001b[K${confirmLoginPassphrasePrompt}\n`,
    );
  });

  it('gives up on a terminal passphrase prompt that receives no input after the fixed wait', async () => {
    vi.useFakeTimers();
    const terminal = new TypedTerminal([]);
    let settled = false;
    const pending = read({
      source: source({ stdin: terminal, stdinIsTTY: true }).value,
      automation: false,
    }).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(terminalPromptWaitMilliseconds - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(drainAfterTheWaitMilliseconds);
    expect(await pending).toEqual({
      kind: 'rejected',
      message: loginRefusalTexts.terminalTimeout,
    });
    expect(terminal.isRaw).toBe(false);
  });

  it('pauses stdin after a terminal prompt gives up, so the waiting read no longer holds the process open', async () => {
    vi.useFakeTimers();
    const terminal = new TypedTerminal([]);
    let pauses = 0;
    terminal.on('pause', () => {
      pauses += 1;
    });
    const pending = read({
      source: source({ stdin: terminal, stdinIsTTY: true }).value,
      automation: false,
    });
    await vi.advanceTimersByTimeAsync(terminalPromptWaitMilliseconds);
    await vi.advanceTimersByTimeAsync(drainAfterTheWaitMilliseconds);
    expect(await pending).toEqual({
      kind: 'rejected',
      message: loginRefusalTexts.terminalTimeout,
    });
    expect(pauses).toBe(1);
  });

  it('gives up on a marker confirmation prompt that receives no input after the fixed wait and releases the terminal', async () => {
    vi.useFakeTimers();
    const confirming = separateTerminal([]);
    const stdin = new UnreadInput();
    const pending = read({
      source: source({ stdin, env: marked, controllingTerminal: () => confirming.terminal }).value,
      automation: true,
    });
    for (let step = 0; step < 200 && confirming.output.text() === ''; step += 1) {
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(confirming.output.text()).toBe(markerConfirmationPrompt);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(terminalPromptWaitMilliseconds);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(drainAfterTheWaitMilliseconds);
    expect(await pending).toEqual({
      kind: 'rejected',
      message: loginRefusalTexts.terminalTimeout,
    });
    expect(stdin.reads).toBe(0);
    expect(confirming.released()).toBe(1);
  });
});

describe('the marker rule for a secret other than a passphrase', () => {
  it.each([
    ['piped on standard input', undefined],
    ['read from a descriptor', 5],
  ] as const)(
    'with a marker set and stderr not a terminal, reads a secret %s without a notice, a confirmation or a refusal',
    async (_name, secretFd) => {
      const input = source({ env: marked, stdinIsTTY: false });
      const read = await Effect.runPromise(
        readRuledCommandSecret({
          ...input.value,
          markerGate: markerGate(),
          secretFd,
          login: false,
          readLimit: 64,
        }),
      );
      expect(read.kind === 'secret' && read.reveal((text) => text)).toBe(passphrase);
      expect(input.stderr()).toBe('');
    },
  );
});

describe('the login passphrase terminal rule on native Windows', () => {
  const windows = (overrides: Partial<PassphraseSource> = {}) =>
    source({ platform: 'win32', ...overrides }).value;

  it('opens no console beside stdin on native Windows', () => {
    expect(controllingTerminalFor('win32')()).toBeUndefined();
  });

  it('refuses a command without a console instead of waiting on its input', async () => {
    const stdin = new UnreadInput();
    const result = await read({ source: windows({ stdin }), automation: false });
    expect(result).toEqual({ kind: 'rejected', message: loginRefusalTexts.terminalRequired });
    expect(stdin.reads).toBe(0);
  });

  it('refuses a command without a console when a marker is set, even with the automation flag', async () => {
    const stdin = new UnreadInput();
    const result = await read({ source: windows({ stdin, env: marked }), automation: true });
    expect(result).toEqual({
      kind: 'rejected',
      message: loginRefusalTexts.confirmationUnavailable,
    });
    expect(stdin.reads).toBe(0);
  });

  it('reads --secret-fd 0 with redirected stdin only with the automation flag', async () => {
    const refused = source({ platform: 'win32' });
    expect(await read({ source: refused.value, automation: false, secretFd: 0 })).toEqual({
      kind: 'rejected',
      message: loginRefusalTexts.terminalRequired,
    });
    expect(refused.descriptorReads).toEqual([]);
    const accepted = source({ platform: 'win32' });
    expect(valueOf(await read({ source: accepted.value, automation: true, secretFd: 0 }))).toBe(
      passphrase,
    );
    expect(accepted.descriptorReads).toEqual([0]);
  });

  it('reads the passphrase at the console with a marker set after the notice, without the typed confirmation, when stdin is the console', async () => {
    const terminal = promptedTerminal([passphrase]);
    const result = await read({
      source: windows({
        stdin: terminal.input,
        stderr: terminal.output.stream,
        stdinIsTTY: true,
        env: marked,
      }),
      automation: false,
    });
    expect(valueOf(result)).toBe(passphrase);
    expect(terminal.output.text()).toBe(`${markerNotice}\nLogin passphrase: \n`);
  });
});

const confirmingWhileMoreArrives = (answer: string, arriving: string) => {
  const input = new TypedTerminal([]);
  let released = 0;
  const output = terminalWritten((chunk) => {
    if (isAnswerEcho(chunk)) return;
    onceTheCommandReads(input, () => {
      input.push(Buffer.from(answer));
      typedAfter(input, arriving, streamIntervalMilliseconds);
    });
  });
  return {
    input,
    terminal: {
      input,
      output: output.stream,
      release: () => {
        released += 1;
      },
    },
    released: () => released,
  };
};

describe('the login marker confirmation that refuses the answer it read', () => {
  it('takes the line arriving after a confirmation that is not the phrase, so the shell is left none of it', async () => {
    fakeStreamingTimers();
    const confirming = confirmingWhileMoreArrives('no\r', 'left over\r');
    const stdin = new UnreadInput();

    const result = await advancedPastDrainLimit(
      read({
        source: source({ stdin, env: marked, controllingTerminal: () => confirming.terminal })
          .value,
        automation: true,
      }),
    );

    expect({ result, unread: await unreadAfterTheCommand(confirming.input) }).toEqual({
      result: { kind: 'rejected', message: loginRefusalTexts.confirmationMismatch },
      unread: nothingUnread,
    });
    expect({ reads: stdin.reads, released: confirming.released() }).toEqual({
      reads: 0,
      released: 1,
    });
  });
});

const typingThenMoreArriving = (answers: readonly string[], arriving: string) => {
  const input = new PromptedTerminal(answers);
  let prompts = 0;
  const output = terminalWritten((chunk) => {
    if (isAnswerEcho(chunk)) return;
    prompts += 1;
    input.answerPrompt();
    if (prompts === answers.length) typedAfter(input, arriving, streamIntervalMilliseconds);
  });
  return { input, output };
};

describe('the new login passphrase prompt that refuses the entries it read', () => {
  it('takes the line arriving after two entries that do not match, so the shell is left none of it', async () => {
    fakeStreamingTimers();
    const terminal = typingThenMoreArriving([passphrase, `${passphrase}-other`], 'left over\r');

    const result = await advancedPastDrainLimit(
      Effect.runPromise(
        readNewLoginPassphrase({
          source: source({
            stdin: terminal.input,
            stderr: terminal.output.stream,
            stdinIsTTY: true,
          }).value,
          secretFd: undefined,
          readLimit: loginPassphraseReadLimit,
          automation: false,
          confirm: true,
        }),
      ),
    );

    expect({
      result: valueOf(result),
      unread: await unreadAfterTheCommand(terminal.input),
    }).toEqual({
      result: `rejected: ${mismatchedLoginPassphraseText}`,
      unread: nothingUnread,
    });
  });
});
