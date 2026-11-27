import { existsSync, writeSync } from 'node:fs';

const [text, every, startPath] = process.argv.slice(2);
if (text === undefined || every === undefined || startPath === undefined) {
  throw new Error('the streamer needs its text, its interval and its start path');
}
const pause = new Int32Array(new SharedArrayBuffer(4));
const waitFor = (milliseconds: number): void => {
  Atomics.wait(pause, 0, 0, milliseconds);
};

const hasCode = (cause: unknown, code: string): boolean =>
  typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === code;

const writeToTerminal = (): void => {
  for (;;) {
    try {
      writeSync(3, text);
      return;
    } catch (cause) {
      if (hasCode(cause, 'EPIPE')) process.exit(0);
      if (!hasCode(cause, 'EAGAIN')) throw cause;
      waitFor(1);
    }
  }
};

writeSync(1, 'ready');
while (!existsSync(startPath)) waitFor(1);
for (;;) {
  writeToTerminal();
  waitFor(Number(every));
}
