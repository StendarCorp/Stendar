const moveClock = `
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
let now = 0;
const move = (pause) => {
  now += pause;
  writeFileSync(process.env.MOVED_CLOCK, String(Math.round(now)));
};
const { setImmediate } = globalThis;
performance.now = () => now;
globalThis.setTimeout = (run, pause) => {
  move(pause);
  return setImmediate(run);
};
timers.setTimeout = async (pause) => move(pause);
syncBuiltinESMExports();
move(0);
`;

export const movedClock = (file: string) => ({
  MOVED_CLOCK: file,
  NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(moveClock)}`,
});
