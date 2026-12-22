import { writeFileSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { Effect } from 'effect';
import {
  discardUnreadTerminalBytes,
  echoedAnswerAfterPrompt,
  echoedRefusalWithNothingUnread,
  inRawTerminalMode,
  nothingReadBeforeThePrompt,
  openControllingTerminal,
  processSecretInput,
  rawTerminalAvailable,
  readCommandSecret,
  readOpenedFile,
  readOwnedChunk,
  readOwnedProtectedLine,
  readProtectedLine,
  readRawTerminalLine,
  earlierTerminalReads,
  refusalAfterAnyProtectedRead,
  refusalAfterProtectedRead,
  withProtectedTerminalPrompt,
  type SecretInputStream,
  type TerminalWait,
  refusedWithNothingUnread,
  typedAheadRuling,
} from '../src/integration/secret-input.ts';
import { defectOnRejection } from '@stendar/control/resources';
import { harnessLoaded, holdUntilReleased, widenQuietWindowWhenAsked } from './pty-driver.ts';
import {
  drainedMarker,
  isTerminalReader,
  readEndedMarker,
  terminalReadPrompt,
  type TerminalReader,
} from './terminal-reads.ts';

harnessLoaded();
widenQuietWindowWhenAsked();

const [reader, reportPath] = process.argv.slice(2);
if (reader === undefined || !isTerminalReader(reader) || reportPath === undefined) {
  throw new Error('usage: terminal-reads-harness.ts <reader> <report path>');
}

const stream = processSecretInput();
const abandonAfterMilliseconds = 100;
const lineLimit = 64;

const abandonedSoon = (): AbortSignal => AbortSignal.timeout(abandonAfterMilliseconds);

const kindOf = (read: unknown): string =>
  typeof read === 'object' && read !== null && 'kind' in read ? String(read.kind) : String(read);

const rawLine = (
  wait: Pick<TerminalWait, 'milliseconds'> | undefined,
  terminal: { readonly stream: SecretInputStream; readonly output: Writable } = {
    stream,
    output: process.stderr,
  },
) =>
  readRawTerminalLine({
    stream: terminal.stream,
    output: terminal.output,
    prompt: terminalReadPrompt,
    shownAs: { kind: 'hidden' },
    limit: lineLimit,
    wait: wait === undefined ? undefined : { ...wait, message: 'timed out' },
    refusals: { unavailable: 'unavailable', unreadable: 'unreadable' },
  });

const echoedAnswer = echoedAnswerAfterPrompt({
  stream,
  output: process.stderr,
  prompt: terminalReadPrompt,
  typedAheadShown: false,
  echo: {
    limit: lineLimit,
    laidOutWidth: process.stderr.columns,
    currentWidth: () => process.stderr.columns,
  },
  byteLimit: lineLimit,
});

const readThenDiscard = async (): Promise<unknown> => {
  process.stderr.write(terminalReadPrompt);
  const line = await readProtectedLine(stream, lineLimit, new AbortController().signal);
  if (line.kind === 'line') line.bytes.fill(0);
  discardUnreadTerminalBytes(stream);
  return readOwnedProtectedLine({ stream, limit: lineLimit, signal: abandonedSoon() });
};

const refusedAfterRead = async (): Promise<unknown> => {
  process.stderr.write(terminalReadPrompt);
  const line = await readProtectedLine(stream, lineLimit, new AbortController().signal);
  if (line.kind === 'line') line.bytes.fill(0);
  process.stderr.write(readEndedMarker);
  const refusal = await Effect.runPromise(
    refusalAfterProtectedRead({ stream, text: { refused: 'refused', cancelled: 'cancelled' } }),
  );
  return refusal.message;
};

const refusedAfterAnyRead = async (): Promise<unknown> => {
  const since = earlierTerminalReads(stream);
  const answered = await Effect.runPromise(protectedPromptAnswer);
  if (answered.kind === 'line') answered.bytes.fill(0);
  process.stderr.write(readEndedMarker);
  const refusal = await Effect.runPromise(
    refusalAfterAnyProtectedRead({ since, text: { refused: 'refused', cancelled: 'cancelled' } }),
  );
  return refusal.message;
};

const controllingTerminalLine = async (): Promise<unknown> => {
  const terminal = openControllingTerminal();
  if (terminal === undefined) return 'unopened';
  try {
    return await Effect.runPromise(
      rawLine(undefined, { stream: terminal.input, output: terminal.output }),
    );
  } finally {
    terminal.release();
  }
};

const protectedPromptAnswer = withProtectedTerminalPrompt({
  stream,
  output: process.stderr,
  prompt: terminalReadPrompt,
  refusal: refusedWithNothingUnread({
    nothingUnread: nothingReadBeforeThePrompt(),
    message: 'refused',
  }),
  typedAhead: typedAheadRuling('keep'),
  read: () =>
    defectOnRejection(() =>
      readOwnedProtectedLine({ stream, limit: lineLimit, signal: new AbortController().signal }),
    ),
  discard: (read) => {
    if (read.kind === 'line') read.bytes.fill(0);
  },
});

const commandSecret = readCommandSecret({
  stdin: stream,
  stderr: process.stderr,
  stdinIsTTY: true,
  secretFd: undefined,
  login: false,
  prompt: terminalReadPrompt,
  readFileDescriptor: readOpenedFile,
  readLimit: lineLimit,
  typedAhead: typedAheadRuling('keep'),
});

const unreadableEchoedAnswer = echoedRefusalWithNothingUnread({
  kind: 'unreadable',
  nothingUnread: nothingReadBeforeThePrompt(),
});

const reads: Record<TerminalReader, () => Promise<unknown>> = {
  'raw-terminal-available': () =>
    Promise.resolve(rawTerminalAvailable(stream) ? 'available' : 'unavailable'),
  'unread-bytes-discarded': () =>
    Effect.runPromise(
      inRawTerminalMode<unknown>(
        stream,
        () => Effect.succeed('unavailable'),
        () => defectOnRejection(readThenDiscard),
      ),
    ),
  'refusal-after-read': refusedAfterRead,
  'refusal-cancelled-while-draining': refusedAfterRead,
  'refusal-after-any-protected-read': refusedAfterAnyRead,
  'controlling-terminal-line-answered': controllingTerminalLine,
  'protected-prompt-answered': () => Effect.runPromise(protectedPromptAnswer),
  'command-secret-answered': () => Effect.runPromise(commandSecret),
  'typed-ahead-drain': () =>
    Effect.runPromise(
      inRawTerminalMode<unknown>(
        stream,
        () => Effect.succeed('unavailable'),
        (held) => held.drained(),
      ),
    ),
  'owned-chunk-abandoned': () => readOwnedChunk({ stream, signal: abandonedSoon() }),
  'owned-line-abandoned': () =>
    readOwnedProtectedLine({ stream, limit: lineLimit, signal: abandonedSoon() }),
  'line-abandoned': () => readProtectedLine(stream, lineLimit, abandonedSoon()),
  'waited-line-timed-out': () =>
    Effect.runPromise(rawLine({ milliseconds: abandonAfterMilliseconds })),
  'line-answered': () => Effect.runPromise(rawLine(undefined)),
  'echoed-answer': () =>
    Effect.runPromise(
      inRawTerminalMode(
        stream,
        () => Effect.succeed(unreadableEchoedAnswer),
        () => echoedAnswer,
      ),
    ),
  'typed-between-drain-and-prompt': () =>
    Effect.runPromise(
      inRawTerminalMode(
        stream,
        () => Effect.succeed(unreadableEchoedAnswer),
        (held) =>
          Effect.andThen(
            Effect.andThen(
              held.drained(),
              Effect.sync(() => {
                process.stderr.write(drainedMarker);
                holdUntilReleased();
              }),
            ),
            echoedAnswer,
          ),
      ),
    ),
};

const read = await reads[reader]();
writeFileSync(reportPath, `${JSON.stringify({ reader, read: kindOf(read) })}\n`);
if (typeof read === 'object' && read !== null && 'bytes' in read && Buffer.isBuffer(read.bytes)) {
  read.bytes.fill(0);
}
