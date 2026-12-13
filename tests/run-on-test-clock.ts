import { spawnSync } from 'node:child_process';
import { constants } from 'node:os';
import { anchorTestClock } from './test-clock.ts';

const [script, ...args] = process.argv.slice(2);
if (script === undefined) {
  throw new Error('Name the Node script to run on the test clock.');
}
anchorTestClock(process.env);
const run = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit' });
if (run.error !== undefined) {
  throw run.error;
}
process.exitCode = run.status ?? 128 + (run.signal === null ? 0 : constants.signals[run.signal]);
