import type { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import type { ControllingTerminal } from '../src/integration/login-passphrase.js';
import { readProtectedLine, type SecretInputStream } from '../src/integration/secret-input.js';

export class UnreadInput extends Readable implements SecretInputStream {
  reads = 0;
  override _read(): void {
    this.reads += 1;
  }
}

export class StuckTerminal extends UnreadInput {
  isRaw = false;
  setRawMode(): this {
    return this;
  }
}

export class UnreadableTerminal extends UnreadInput {
  isRaw = false;
  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    if (mode)
      setImmediate(() => {
        this.destroy(new Error('EIO'));
      });
    return this;
  }
}

export class UnrestorableTerminal extends UnreadInput {
  isRaw = false;
  constructor(typed: readonly string[]) {
    super();
    for (const line of typed) this.push(Buffer.from(`${line}\r`));
  }
  setRawMode(mode: boolean): this {
    if (!mode) throw new Error('the terminal mode could not be restored');
    this.isRaw = mode;
    return this;
  }
}

export const trackSecretAllocations = (secret: string) => {
  const needle = Buffer.from(secret, 'utf8');
  const copies: Buffer[] = [];
  const allocate = Buffer.from;
  const tracking = (...args: unknown[]): unknown => {
    const made: unknown = Reflect.apply(allocate, Buffer, args);
    if (Buffer.isBuffer(made) && made.includes(needle)) copies.push(made);
    return made;
  };
  Reflect.set(Buffer, 'from', tracking);
  return {
    stop: (): void => {
      Reflect.set(Buffer, 'from', allocate);
    },
    counts: () => ({
      tracked: copies.length,
      unwiped: copies.filter((copy) => copy.includes(needle)).length,
    }),
  };
};

export const trackSecretBuffers = (secret: string) => {
  const needle = Buffer.from(secret, 'utf8');
  const made: Buffer[] = [];
  const originals = [
    ['from', Buffer.from],
    ['alloc', Buffer.alloc],
    ['allocUnsafe', Buffer.allocUnsafe],
    ['allocUnsafeSlow', Buffer.allocUnsafeSlow],
    ['concat', Buffer.concat],
  ] as const;
  for (const [name, allocate] of originals) {
    Reflect.set(Buffer, name, (...args: unknown[]): unknown => {
      const buffer: unknown = Reflect.apply(allocate, Buffer, args);
      if (Buffer.isBuffer(buffer) && buffer.byteLength >= needle.byteLength) made.push(buffer);
      return buffer;
    });
  }
  return {
    stop: (): void => {
      for (const [name, allocate] of originals) Reflect.set(Buffer, name, allocate);
    },
    holding: (): number => made.filter((buffer) => buffer.includes(needle)).length,
  };
};

const holdsSequence = (array: readonly unknown[], needle: readonly number[]): boolean =>
  array.some((_, start) => needle.every((byte, offset) => array[start + offset] === byte));

export const trackTypedByteArrays = (secret: string) => {
  const needle = [...Buffer.from(secret, 'utf8')];
  const held = new Set<unknown[]>();
  const push = Array.prototype.push;
  const tracking = function (this: unknown[], ...items: unknown[]): number {
    const length: number = Reflect.apply(push, this, items);
    if (
      length >= needle.length &&
      needle.every((byte, offset) => this[length - needle.length + offset] === byte)
    ) {
      held.add(this);
    }
    return length;
  };
  Reflect.set(Array.prototype, 'push', tracking);
  return {
    stop: (): void => {
      Reflect.set(Array.prototype, 'push', push);
    },
    counts: () => ({
      tracked: held.size,
      unwiped: [...held].filter((array) => holdsSequence(array, needle)).length,
    }),
  };
};

export class PipedInput extends Readable implements SecretInputStream {
  private readonly pending: Buffer[];
  readonly chunks: readonly Buffer[];
  private readonly after: 'end' | 'fail' | 'wait';
  constructor(
    chunks: readonly Buffer[],
    after: 'end' | 'fail' | 'wait' = 'end',
    arrival: 'buffered' | 'paced' = 'paced',
  ) {
    super();
    this.chunks = chunks;
    this.after = after;
    this.pending = [...chunks];
    if (arrival === 'buffered') for (const chunk of this.pending.splice(0)) this.push(chunk);
  }
  override _read(): void {
    const chunk = this.pending.shift();
    if (chunk !== undefined) this.push(chunk);
    else if (this.after === 'end') this.push(null);
    else if (this.after === 'fail') this.destroy(new Error('EIO'));
  }
  zeroed(): boolean {
    return this.chunks.every((chunk) => chunk.every((byte) => byte === 0));
  }
}

export class TypedTerminal extends Readable implements SecretInputStream {
  isRaw = false;
  readonly rawModes: boolean[] = [];
  constructor(lines: readonly string[]) {
    super();
    for (const line of lines) this.push(Buffer.from(`${line}\r`));
  }
  override _read(): void {}
  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    this.rawModes.push(mode);
    return this;
  }
}

export class TypedThenCancelled extends TypedTerminal {
  readonly #lines: number;
  #opened = 0;
  constructor(lines: readonly string[]) {
    super(lines);
    this.#lines = lines.length;
  }
  override setRawMode(mode: boolean): this {
    super.setRawMode(mode);
    if (mode) this.#opened += 1;
    if (mode && this.#opened === this.#lines + 1) this.push(Buffer.from('\u0003'));
    return this;
  }
}

export const isAnswerEcho = (chunk: string): boolean =>
  chunk.length === 1 || chunk.startsWith('\r\u001b[K');

export const written = (onWrite: (chunk: string) => void = () => undefined) => {
  let text = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += String(chunk);
      onWrite(String(chunk));
      callback();
    },
  });
  return { stream, text: () => text };
};

export const nothingUnread = 'nothing unread';

const endOfUnread = Buffer.from('\r');

export const unreadAfterTheCommand = async (
  stdin: Readable & SecretInputStream,
): Promise<string> => {
  if (!stdin.readableEnded && !stdin.destroyed) stdin.push(Buffer.from(endOfUnread));
  const line = await readProtectedLine(stdin, 1024, new AbortController().signal);
  if (line.kind !== 'line') return line.kind;
  const unread = line.bytes.toString('utf8');
  line.bytes.fill(0);
  return unread === '' ? nothingUnread : unread;
};

export const onceTheCommandReads = (stream: EventEmitter, typed: () => void): void => {
  const reading = (event: string | symbol): void => {
    if (event !== 'readable' && event !== 'data') return;
    stream.off('newListener', reading);
    setImmediate(typed);
  };
  stream.on('newListener', reading);
};

export class PromptedTerminal extends TypedTerminal {
  private readonly answers: string[];
  private readonly afterLastAnswer: 'wait' | 'end';
  constructor(answers: readonly string[], afterLastAnswer: 'wait' | 'end' = 'wait') {
    super([]);
    this.afterLastAnswer = afterLastAnswer;
    this.answers = [...answers];
  }
  answerPrompt(): void {
    const answer = this.answers.shift();
    onceTheCommandReads(this, () => {
      if (answer !== undefined) this.push(Buffer.from(`${answer}\r`));
      else if (this.afterLastAnswer === 'end') this.push(null);
    });
  }
}

export const terminalWritten = (onWrite: (chunk: string) => void = () => undefined) => {
  const output = written(onWrite);
  Object.assign(output.stream, { isTTY: true });
  return output;
};

const answeringItsPrompts =
  (input: PromptedTerminal) =>
  (chunk: string): void => {
    if (!isAnswerEcho(chunk) && !chunk.endsWith('\n')) input.answerPrompt();
  };

export const promptedTerminal = (lines: readonly string[]) => {
  const input = new PromptedTerminal(lines);
  const output = terminalWritten(answeringItsPrompts(input));
  return { input, output };
};

export const promptedTerminalTypingAhead = (typing: {
  readonly answers: readonly string[];
  readonly afterTheFirstAnswer: string;
}) => {
  const input = new PromptedTerminal(typing.answers);
  const answering = answeringItsPrompts(input);
  let endedLines = 0;
  const output = terminalWritten((chunk) => {
    if (chunk !== '\n') {
      answering(chunk);
      return;
    }
    endedLines += 1;
    if (endedLines !== 1) return;
    setImmediate(() => {
      input.push(Buffer.from(typing.afterTheFirstAnswer));
    });
  });
  return { input, output };
};

export const separateTerminal = (lines: readonly string[]) => {
  const { input, output } = promptedTerminal(lines);
  let released = 0;
  const terminal: ControllingTerminal = {
    input,
    output: output.stream,
    release: () => {
      released += 1;
    },
  };
  return { terminal, input, output, released: () => released };
};

export const cancelledSecretText = 'The secret input was cancelled.';

export const cancelledAnswerText = 'The answer was cancelled, so nothing was taken.';

export const mismatchedLoginPassphraseText = 'The login passphrase entries did not match.';

export const confirmationTooSmallText =
  'The terminal is too small to show the confirmation prompt with its answer. Make the terminal larger and run the command again.';

export const inputEndedText = 'The terminal input ended before the answer was complete.';

export const unshownAnswerText =
  'Stendar did not show every character you typed, so it did not take the answer. Type only the answer shown in the prompt.';

export const noTerminalText = 'A person must answer at a terminal. Run the command at a terminal.';

export const outputNotTerminalText =
  'The terms are shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.';

export const terminalTooSmallText =
  'The terminal is too small to show the complete terms on one screen with the prompt. Make the terminal taller or wider and run the command again.';

export const stillArrivingText =
  'Typed input kept arriving at the prompt, so none of it was taken as the answer. Run the command again and type the answer after the prompt appears.';

export const forbiddenSecretText =
  'Pass the secret on stdin or with --secret-fd. Flags and environment variables are not accepted.';

export const loginRefusalTexts = {
  terminalRequired:
    'terminal-required: Run this command yourself in a terminal you opened. Never give the login passphrase, the unlock passphrase, or a key to an agent.',
  confirmationUnavailable:
    'confirmation-required: An AI agent may have started this command, and no terminal can confirm it. Run this command yourself in a terminal you opened.',
  confirmationMismatch:
    'confirmation-mismatch: The confirmation did not match. Run this command yourself in a terminal you opened.',
  terminalTimeout: 'terminal-timeout: The terminal prompt received no input within 120 seconds.',
  terminalUnreadable:
    'terminal-unreadable: The terminal could not be read. Run this command yourself in a terminal you opened.',
} as const;
