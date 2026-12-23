import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const { fd } = process.stderr;
const { STDERR_TAKES_LINES, STDERR_THEN_BLOCKS } = process.env;
let linesLeft = Number(STDERR_TAKES_LINES);
let triedInThisCallback = false;

const refuseLine = (): never => {
  const waitsForRoom = triedInThisCallback && !process.stdin.readableEnded;
  if (STDERR_THEN_BLOCKS === 'yes' || waitsForRoom) process.exit(1);
  triedInThisCallback = true;
  queueMicrotask(() => {
    triedInThisCallback = false;
  });
  throw Object.assign(new Error('stderr is full'), { code: 'EAGAIN' });
};

fs.writeSync = new Proxy(fs.writeSync, {
  apply: (write, target, args): unknown => {
    if (args[0] === fd) {
      if (linesLeft === 0) return refuseLine();
      linesLeft -= 1;
    }
    return Reflect.apply(write, target, args);
  },
});
syncBuiltinESMExports();
