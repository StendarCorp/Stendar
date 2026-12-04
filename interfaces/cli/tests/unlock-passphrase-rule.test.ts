import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiClientMarkers } from '../src/integration/ai-client-markers.js';
import {
  automationFlag,
  loginPassphraseReadLimit,
  loginPassphraseRefusals,
  markerConfirmationPhrase,
  markerConfirmationPrompt,
  markerGate,
  markerNotice,
  readLoginPassphrase,
  readRuledCommandSecret,
  terminalPromptWaitMilliseconds,
  type MarkerGate,
  type PassphraseSource,
} from '../src/integration/login-passphrase.js';
import {
  isAnswerEcho,
  nothingUnread,
  PromptedTerminal,
  promptedTerminal,
  promptedTerminalTypingAhead,
  separateTerminal,
  StuckTerminal,
  terminalWritten,
  TypedTerminal,
  unreadAfterTheCommand,
  UnreadableTerminal,
  UnreadInput,
  written,
} from './passphrase-terminal-harness.js';
import {
  advancedPastDrainLimit,
  fakeStreamingTimers,
  streamIntervalMilliseconds,
  typedAfter,
} from './streaming-terminal.js';
import {
  readUnlockPassphrase,
  type UnlockPassphraseRead,
} from '../src/integration/unlock-passphrase.js';

const unlock = 'unlock-rule-passphrase-8813';
const login = 'unlock-rule-login-passphrase-2207';
const loginFd = 4;

afterEach(() => {
  vi.useRealTimers();
});

const source = (overrides: Partial<PassphraseSource> = {}) => {
  const stderr = written();
  const descriptorReads: number[] = [];
  const value: PassphraseSource = {
    stdin: new UnreadInput(),
    stderr: stderr.stream,
    stdinIsTTY: false,
    readFileDescriptor: ({ fd }) => {
      descriptorReads.push(fd);
      return Buffer.from(`${fd === loginFd ? login : unlock}\n`);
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
  readonly unlockSecretFd?: number;
  readonly confirm?: boolean;
  readonly markerGate?: MarkerGate;
}): Promise<UnlockPassphraseRead> =>
  Effect.runPromise(
    readUnlockPassphrase({
      source: input.source,
      unlockSecretFd: input.unlockSecretFd,
      confirm: input.confirm ?? false,
      automation: input.automation,
      ...(input.markerGate === undefined ? {} : { markerGate: input.markerGate }),
    }),
  );

const valueOf = (result: UnlockPassphraseRead): string => {
  if (result.kind === 'rejected') return `rejected: ${result.message}`;
  const text = result.bytes.toString('utf8');
  result.bytes.fill(0);
  return text;
};

const marked = { CLAUDECODE: '1' } as const;

const readLogin = async (input: {
  readonly source: PassphraseSource;
  readonly secretFd?: number;
  readonly automation: boolean;
  readonly markerGate: MarkerGate;
}): Promise<string> => {
  const result = await Effect.runPromise(
    readLoginPassphrase({
      source: input.source,
      purpose: 'login',
      secretFd: input.secretFd,
      readLimit: loginPassphraseReadLimit,
      automation: input.automation,
      markerGate: input.markerGate,
    }),
  );
  return result.kind === 'secret' ? result.reveal((text) => text) : `rejected: ${result.message}`;
};

const drainAfterTheWaitMilliseconds = 100;

describe('the unlock passphrase terminal rule', () => {
  it('refuses an unlock passphrase descriptor without the automation flag and leaves it unread', async () => {
    const input = source();
    const result = await read({ source: input.value, automation: false, unlockSecretFd: 3 });
    expect(result).toEqual({ kind: 'rejected', message: loginPassphraseRefusals.terminalRequired });
    expect(input.descriptorReads).toEqual([]);
  });

  it('reads an unlock passphrase descriptor with the automation flag when no marker is set', async () => {
    const input = source();
    expect(valueOf(await read({ source: input.value, automation: true, unlockSecretFd: 3 }))).toBe(
      unlock,
    );
    expect(input.descriptorReads).toEqual([3]);
  });

  it('refuses a start without a terminal or descriptor with the terminal refusal and leaves stdin unread', async () => {
    const stdin = new UnreadInput();
    const result = await read({ source: source({ stdin }).value, automation: false });
    expect(result).toEqual({ kind: 'rejected', message: loginPassphraseRefusals.terminalRequired });
    expect(stdin.reads).toBe(0);
  });

  it('never reads a piped unlock passphrase, even with the automation flag', async () => {
    const stdin = new UnreadInput();
    const result = await read({ source: source({ stdin }).value, automation: true });
    expect(result.kind).toBe('rejected');
    expect(stdin.reads).toBe(0);
  });

  it('refuses a terminal stdin that cannot hide typing with the terminal refusal', async () => {
    const stdin = new UnreadInput();
    const result = await read({
      source: source({ stdin, stdinIsTTY: true }).value,
      automation: false,
    });
    expect(result).toEqual({ kind: 'rejected', message: loginPassphraseRefusals.terminalRequired });
    expect(stdin.reads).toBe(0);
  });

  it('refuses a terminal whose raw mode does not take effect with the terminal refusal, without a prompt or a read', async () => {
    const stdin = new StuckTerminal();
    const input = source({ stdin, stdinIsTTY: true });
    const result = await read({ source: input.value, automation: false });
    expect(result).toEqual({ kind: 'rejected', message: loginPassphraseRefusals.terminalRequired });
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
      message: loginPassphraseRefusals.terminalUnreadable,
    });
  });

  it('prompts with Unlock passphrase: at the terminal', async () => {
    const terminal = new TypedTerminal([unlock]);
    const input = source({ stdin: terminal, stdinIsTTY: true });
    expect(valueOf(await read({ source: input.value, automation: false }))).toBe(unlock);
    expect(input.stderr()).toBe('Unlock passphrase: \n');
    expect(terminal.rawModes).toEqual([true, false]);
  });

  it('asks for the unlock passphrase twice at the terminal when the caller confirms it', async () => {
    const terminal = new TypedTerminal([unlock, unlock]);
    const input = source({ stdin: terminal, stdinIsTTY: true });
    expect(valueOf(await read({ source: input.value, automation: false, confirm: true }))).toBe(
      unlock,
    );
    expect(input.stderr()).toBe('Unlock passphrase: \nConfirm unlock passphrase: \n');
  });

  it.each(aiClientMarkers)(
    'refuses an unlock passphrase descriptor with the automation flag when %s is set and no terminal can confirm it',
    async (marker) => {
      const input = source({ env: { [marker]: 'set' } });
      const result = await read({ source: input.value, automation: true, unlockSecretFd: 3 });
      expect(result).toEqual({
        kind: 'rejected',
        message: loginPassphraseRefusals.confirmationUnavailable,
      });
      expect(input.descriptorReads).toEqual([]);
    },
  );

  it('reads the unlock passphrase descriptor once the human types the confirmation at the controlling terminal', async () => {
    const confirming = separateTerminal([markerConfirmationPhrase]);
    const input = source({ env: marked, controllingTerminal: () => confirming.terminal });
    expect(valueOf(await read({ source: input.value, automation: true, unlockSecretFd: 3 }))).toBe(
      unlock,
    );
    expect(confirming.output.text()).toBe(
      `${markerConfirmationPrompt}${markerConfirmationPhrase}\n`,
    );
    expect(confirming.released()).toBe(1);
  });

  it('refuses a mistyped confirmation and leaves the descriptor unread', async () => {
    const confirming = separateTerminal(['confirn']);
    const input = source({ env: marked, controllingTerminal: () => confirming.terminal });
    const result = await read({ source: input.value, automation: true, unlockSecretFd: 3 });
    expect(result).toEqual({
      kind: 'rejected',
      message: loginPassphraseRefusals.confirmationMismatch,
    });
    expect(input.descriptorReads).toEqual([]);
    expect(confirming.released()).toBe(1);
  });

  it('shows the marker notice before the unlock passphrase and not again for its repeat, without asking for the typed confirmation', async () => {
    const terminal = promptedTerminal([unlock, unlock]);
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    expect(valueOf(await read({ source: input.value, automation: false, confirm: true }))).toBe(
      unlock,
    );
    expect(terminal.output.text()).toBe(
      `${markerNotice}\nUnlock passphrase: \nConfirm unlock passphrase: \n`,
    );
  });

  it('with a marker set, discards an unlock passphrase typed before its prompt appeared and takes the one typed after', async () => {
    const terminal = promptedTerminal([unlock]);
    terminal.input.push(Buffer.from('typed-before-the-notice\r'));
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    expect(valueOf(await read({ source: input.value, automation: false }))).toBe(unlock);
    expect(terminal.output.text()).toBe(`${markerNotice}\n\r\u001b[KUnlock passphrase: \n`);
  });

  it('with a marker set, discards typing from before the confirm prompt and takes the unlock passphrase typed after it', async () => {
    const terminal = promptedTerminalTypingAhead({
      answers: [unlock, unlock],
      afterTheFirstAnswer: 'typed-before-the-confirm\r',
    });
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    expect(valueOf(await read({ source: input.value, automation: false, confirm: true }))).toBe(
      unlock,
    );
    expect(terminal.output.text()).toBe(
      `${markerNotice}\nUnlock passphrase: \n\r\u001b[KConfirm unlock passphrase: \n`,
    );
  });

  it('without a marker, takes an unlock passphrase typed at the terminal before its prompt appeared', async () => {
    const terminal = promptedTerminal(['never-read']);
    terminal.input.push(Buffer.from(`${unlock}\r`));
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
    });
    expect(valueOf(await read({ source: input.value, automation: false }))).toBe(unlock);
    expect(terminal.output.text()).toBe('Unlock passphrase: \n');
  });

  it('shows the marker notice once in a command that reads the unlock and then the login passphrase at the terminal', async () => {
    const terminal = promptedTerminal([unlock, login]);
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    const gate = markerGate();
    expect(valueOf(await read({ source: input.value, automation: false, markerGate: gate }))).toBe(
      unlock,
    );
    expect(await readLogin({ source: input.value, automation: false, markerGate: gate })).toBe(
      login,
    );
    expect(terminal.output.text()).toBe(
      `${markerNotice}\nUnlock passphrase: \nLogin passphrase: \n`,
    );
  });

  it('shows the marker notice once in a command that reads the login passphrase and then a key at the terminal through the same marker gate', async () => {
    const key = 'unlock-rule-terminal-key-5521';
    const terminal = promptedTerminal([login, key]);
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    const gate = markerGate();
    expect(await readLogin({ source: input.value, automation: false, markerGate: gate })).toBe(
      login,
    );
    const secret = await Effect.runPromise(
      readRuledCommandSecret({
        ...input.value,
        markerGate: gate,
        secretFd: undefined,
        login: false,
        prompt: 'Key: ',
        readLimit: 64,
      }),
    );
    expect(secret.kind === 'secret' && secret.reveal((text) => text)).toBe(key);
    expect(terminal.output.text()).toBe(`${markerNotice}\nLogin passphrase: \nKey: \n`);
  });

  it('with a marker set, discards typing from before a login prompt that follows the notice line and takes the login passphrase typed after it', async () => {
    const terminal = promptedTerminalTypingAhead({
      answers: [unlock, login],
      afterTheFirstAnswer: 'typed-before-the-login\r',
    });
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    const gate = markerGate();
    expect(valueOf(await read({ source: input.value, automation: false, markerGate: gate }))).toBe(
      unlock,
    );
    expect(await readLogin({ source: input.value, automation: false, markerGate: gate })).toBe(
      login,
    );
    expect(terminal.output.text()).toBe(
      `${markerNotice}\nUnlock passphrase: \n\r\u001b[KLogin passphrase: \n`,
    );
  });

  it('still asks for the typed confirmation at the controlling terminal before a descriptor read that follows a terminal read in the same command', async () => {
    const terminal = promptedTerminal([unlock]);
    const confirming = separateTerminal([markerConfirmationPhrase]);
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
      controllingTerminal: () => confirming.terminal,
    });
    const gate = markerGate();
    expect(valueOf(await read({ source: input.value, automation: false, markerGate: gate }))).toBe(
      unlock,
    );
    expect(input.descriptorReads).toEqual([]);
    expect(
      await readLogin({
        source: input.value,
        secretFd: loginFd,
        automation: true,
        markerGate: gate,
      }),
    ).toBe(login);
    expect(confirming.output.text()).toBe(
      `${markerConfirmationPrompt}${markerConfirmationPhrase}\n`,
    );
    expect(input.descriptorReads).toEqual([loginFd]);
    expect(terminal.output.text()).toBe(`${markerNotice}\nUnlock passphrase: \n`);
  });

  it('shows the notice before a terminal read that follows a confirmed descriptor read in the same command', async () => {
    const terminal = promptedTerminal([login]);
    const confirming = separateTerminal([markerConfirmationPhrase]);
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
      controllingTerminal: () => confirming.terminal,
    });
    const gate = markerGate();
    expect(
      valueOf(
        await read({ source: input.value, automation: true, unlockSecretFd: 3, markerGate: gate }),
      ),
    ).toBe(unlock);
    expect(await readLogin({ source: input.value, automation: false, markerGate: gate })).toBe(
      login,
    );
    expect(confirming.output.text()).toBe(
      `${markerConfirmationPrompt}${markerConfirmationPhrase}\n`,
    );
    expect(terminal.output.text()).toBe(`${markerNotice}\nLogin passphrase: \n`);
  });

  it('refuses a descriptor read that follows a terminal read in the same command when no terminal can confirm it', async () => {
    const terminal = promptedTerminal([unlock]);
    const input = source({
      stdin: terminal.input,
      stderr: terminal.output.stream,
      stdinIsTTY: true,
      env: marked,
    });
    const gate = markerGate();
    expect(valueOf(await read({ source: input.value, automation: false, markerGate: gate }))).toBe(
      unlock,
    );
    expect(
      await readLogin({
        source: input.value,
        secretFd: loginFd,
        automation: true,
        markerGate: gate,
      }),
    ).toBe(`rejected: ${loginPassphraseRefusals.confirmationUnavailable}`);
    expect(input.descriptorReads).toEqual([]);
  });

  it('asks for the typed confirmation once in a command that reads the unlock and then the login passphrase from descriptors', async () => {
    const confirming = separateTerminal([markerConfirmationPhrase]);
    let opened = 0;
    const input = source({
      env: marked,
      controllingTerminal: () => {
        opened += 1;
        return confirming.terminal;
      },
    });
    const gate = markerGate();
    expect(
      valueOf(
        await read({ source: input.value, automation: true, unlockSecretFd: 3, markerGate: gate }),
      ),
    ).toBe(unlock);
    expect(
      await readLogin({
        source: input.value,
        secretFd: loginFd,
        automation: true,
        markerGate: gate,
      }),
    ).toBe(login);
    expect(opened).toBe(1);
    expect(input.descriptorReads).toEqual([3, loginFd]);
  });

  it('asks for the typed confirmation again in the same command after one was refused', async () => {
    const refusedAt = separateTerminal(['no']);
    const confirmedAt = separateTerminal([markerConfirmationPhrase]);
    const terminals = [refusedAt.terminal, confirmedAt.terminal];
    const input = source({ env: marked, controllingTerminal: () => terminals.shift() });
    const gate = markerGate();
    expect(
      await read({ source: input.value, automation: true, unlockSecretFd: 3, markerGate: gate }),
    ).toEqual({
      kind: 'rejected',
      message: loginPassphraseRefusals.confirmationMismatch,
    });
    expect(input.descriptorReads).toEqual([]);
    expect(
      valueOf(
        await read({ source: input.value, automation: true, unlockSecretFd: 3, markerGate: gate }),
      ),
    ).toBe(unlock);
    expect(confirmedAt.output.text()).toBe(
      `${markerConfirmationPrompt}${markerConfirmationPhrase}\n`,
    );
    expect(input.descriptorReads).toEqual([3]);
  });

  it('gives up on an unlock passphrase prompt that receives no input after the fixed wait', async () => {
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
      message: loginPassphraseRefusals.terminalTimeout,
    });
    expect(terminal.isRaw).toBe(false);
  });

  it('never names the automation flag in an unlock refusal', async () => {
    const results = [
      await read({ source: source().value, automation: false, unlockSecretFd: 3 }),
      await read({ source: source().value, automation: false }),
      await read({ source: source().value, automation: true }),
      await read({ source: source({ env: marked }).value, automation: true, unlockSecretFd: 3 }),
    ];
    for (const result of results) {
      expect(result.kind).toBe('rejected');
      if (result.kind === 'rejected') {
        expect(result.message).not.toContain(automationFlag);
        expect(result.message).not.toContain('automation');
      }
    }
  });
});

describe('the unlock passphrase terminal rule on native Windows', () => {
  it('reads --unlock-secret-fd 0 with redirected stdin only with the automation flag', async () => {
    const refused = source({ platform: 'win32' });
    expect(await read({ source: refused.value, automation: false, unlockSecretFd: 0 })).toEqual({
      kind: 'rejected',
      message: loginPassphraseRefusals.terminalRequired,
    });
    expect(refused.descriptorReads).toEqual([]);
    const accepted = source({ platform: 'win32' });
    expect(
      valueOf(await read({ source: accepted.value, automation: true, unlockSecretFd: 0 })),
    ).toBe(unlock);
    expect(accepted.descriptorReads).toEqual([0]);
  });

  it('refuses a start without a console instead of waiting on its input', async () => {
    const stdin = new UnreadInput();
    const result = await read({
      source: source({ platform: 'win32', stdin }).value,
      automation: false,
    });
    expect(result).toEqual({ kind: 'rejected', message: loginPassphraseRefusals.terminalRequired });
    expect(stdin.reads).toBe(0);
  });

  it('refuses a descriptor when a marker is set and no console can confirm it, even with the automation flag', async () => {
    const input = source({ platform: 'win32', env: marked });
    const result = await read({ source: input.value, automation: true, unlockSecretFd: 0 });
    expect(result).toEqual({
      kind: 'rejected',
      message: loginPassphraseRefusals.confirmationUnavailable,
    });
    expect(input.descriptorReads).toEqual([]);
  });
});

const answeringThenMoreArriving = (answers: readonly string[], arriving: string) => {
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

describe('the unlock passphrase prompt that refuses the entries it read', () => {
  it('takes the line arriving after two entries that do not match, so the shell is left none of it', async () => {
    fakeStreamingTimers();
    const terminal = answeringThenMoreArriving([unlock, login], 'left over\r');

    const result = await advancedPastDrainLimit(
      read({
        source: source({
          stdin: terminal.input,
          stderr: terminal.output.stream,
          stdinIsTTY: true,
        }).value,
        automation: false,
        confirm: true,
      }),
    );

    expect({
      result: valueOf(result),
      unread: await unreadAfterTheCommand(terminal.input),
    }).toEqual({
      result: 'rejected: The unlock passphrase entries did not match.',
      unread: nothingUnread,
    });
  });
});
