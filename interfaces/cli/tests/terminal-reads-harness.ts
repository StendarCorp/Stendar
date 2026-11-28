import { writeFileSync } from 'node:fs';
import { Effect } from 'effect';
import {
  drainTypedAhead,
  echoedAnswerAfterPrompt,
  inRawTerminalMode,
  processSecretInput,
  readOwnedChunk,
  readOwnedProtectedLine,
  readProtectedLine,
  readRawTerminalLine,
  type TerminalWait,
} from '../src/integration/secret-input.ts';
import { harnessLoaded, holdUntilReleased } from './pty-driver.ts';
import {
  drainedMarker,
  isTerminalReader,
  terminalReadPrompt,
  type TerminalReader,
} from './terminal-reads.ts';

harnessLoaded();

const [reader, reportPath] = process.argv.slice(2);
if (reader === undefined || !isTerminalReader(reader) || reportPath === undefined) {
  throw new Error('usage: terminal-reads-harness.ts <reader> <report path>');
}

const stream = processSecretInput();
const abandonAfterMilliseconds = 100;
const lineLimit = 64;

const abandonedSoon = (): AbortSignal => AbortSignal.timeout(abandonAfterMilliseconds);

const kindOf = (read: unknown): string =>
  Buffer.isBuffer(read)
    ? 'bytes'
    : typeof read === 'object' && read !== null && 'kind' in read
      ? String(read.kind)
      : String(read);

const rawLine = (wait: Pick<TerminalWait, 'milliseconds'> | undefined) =>
  readRawTerminalLine({
    stream,
    output: process.stderr,
    prompt: terminalReadPrompt,
    shownAs: { kind: 'hidden' },
    limit: lineLimit,
    wait: wait === undefined ? undefined : { ...wait, message: 'timed out' },
    refusals: { unavailable: 'unavailable', unreadable: 'unreadable' },
    typedAhead: 'keep',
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

const reads: Record<TerminalReader, () => Promise<unknown>> = {
  'typed-ahead-drain': () =>
    Effect.runPromise(inRawTerminalMode<unknown>(stream, 'unavailable', drainTypedAhead(stream))),
  'owned-chunk-abandoned': () => readOwnedChunk({ stream, signal: abandonedSoon() }),
  'owned-line-abandoned': () =>
    readOwnedProtectedLine({ stream, limit: lineLimit, signal: abandonedSoon() }),
  'line-abandoned': () => readProtectedLine(stream, lineLimit, abandonedSoon()),
  'waited-line-timed-out': () =>
    Effect.runPromise(rawLine({ milliseconds: abandonAfterMilliseconds })),
  'line-answered': () => Effect.runPromise(rawLine(undefined)),
  'unsignalled-line-answered': () => {
    process.stderr.write(terminalReadPrompt);
    return readProtectedLine(stream, lineLimit);
  },
  'echoed-answer': () =>
    Effect.runPromise(inRawTerminalMode(stream, { kind: 'unreadable' }, echoedAnswer)),
  'typed-between-drain-and-prompt': () =>
    Effect.runPromise(
      inRawTerminalMode(
        stream,
        { kind: 'unreadable' },
        Effect.andThen(
          Effect.andThen(
            drainTypedAhead(stream),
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
if (Buffer.isBuffer(read)) read.fill(0);
