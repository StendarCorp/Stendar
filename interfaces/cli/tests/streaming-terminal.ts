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

export class StreamingTerminal extends TypedTerminal {
  private readonly streaming: NodeJS.Timeout;
  constructor(text: string) {
    super([]);
    this.streaming = setInterval(() => {
      this.push(Buffer.from(text));
    }, streamIntervalMilliseconds);
  }
  stopStreaming(): void {
    clearInterval(this.streaming);
  }
  stopStreamingAfter(milliseconds: number): void {
    setTimeout(() => this.stopStreaming(), milliseconds);
  }
}
