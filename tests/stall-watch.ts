import { setInterval } from 'node:timers';
import { MessageChannel, Worker } from 'node:worker_threads';
import { beforeAll, beforeEach, expect, inject } from 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    readonly stallLimitMilliseconds: number;
  }
}

export interface StallWatch {
  readonly beats: Int32Array<SharedArrayBuffer>;
  readonly startedTests: MessageChannel['port1'];
  readonly file: string;
  readonly limitMilliseconds: number;
}

const beats = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
const { port1: startedTests, port2: startedTestsReader } = new MessageChannel();
const watch: StallWatch = {
  beats,
  startedTests: startedTestsReader,
  file: expect.getState().testPath ?? 'A test file',
  limitMilliseconds: inject('stallLimitMilliseconds'),
};
new Worker(new URL('stall-watch-thread.ts', import.meta.url), {
  workerData: watch,
  transferList: [startedTestsReader],
}).unref();

const respond = () => {
  Atomics.add(beats, 0, 1);
  Atomics.notify(beats, 0);
};

let loaded = false;
setInterval(() => {
  if (loaded) respond();
}, 1_000).unref();

beforeAll(() => {
  loaded = true;
});

beforeEach(({ task }) => {
  startedTests.postMessage(task.fullTestName, []);
  respond();
});
