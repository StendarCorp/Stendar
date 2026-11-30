import type { Readable } from 'node:stream';
import { vi } from 'vitest';
import { TypedTerminal } from './passphrase-terminal-harness.js';

export const streamIntervalMilliseconds = 20;
export const drainLimitMilliseconds = 1000;
const pastDrainLimitMilliseconds = drainLimitMilliseconds * 2;

export const fakeStreamingTimers = (): void => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
};

export const advancedPastDrainLimit = async <A>(pending: Promise<A>): Promise<A> => {
  for (
    let advanced = 0;
    advanced < pastDrainLimitMilliseconds;
    advanced += streamIntervalMilliseconds
  ) {
    await vi.advanceTimersByTimeAsync(streamIntervalMilliseconds);
  }
  return pending;
};

export interface TypingStream {
  readonly start: () => void;
  readonly stopAfter: (milliseconds: number) => void;
  readonly stop: () => void;
}

export const typedAfter = (
  stream: Pick<Readable, 'push'>,
  text: string,
  milliseconds: number,
): void => {
  setTimeout(() => {
    stream.push(Buffer.from(text));
  }, milliseconds);
};

export const streamedInto = (stream: Pick<Readable, 'push'>, text: string): TypingStream => {
  let streaming: NodeJS.Timeout | undefined;
  const stop = (): void => clearInterval(streaming);
  return {
    start: () => {
      streaming = setInterval(() => {
        stream.push(Buffer.from(text));
      }, streamIntervalMilliseconds);
    },
    stopAfter: (milliseconds) => {
      setTimeout(stop, milliseconds);
    },
    stop,
  };
};

export class StreamingTerminal extends TypedTerminal {
  private readonly streaming: TypingStream;
  constructor(text: string) {
    super([]);
    this.streaming = streamedInto(this, text);
    this.streaming.start();
  }
  stopStreaming(): void {
    this.streaming.stop();
  }
  stopStreamingAfter(milliseconds: number): void {
    this.streaming.stopAfter(milliseconds);
  }
}
