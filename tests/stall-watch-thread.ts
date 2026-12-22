import { writeSync } from 'node:fs';
import { receiveMessageOnPort, workerData } from 'node:worker_threads';
import { recordProcess, signalProcess } from '../control/src/resources/process-signal.ts';
import type { StallWatch } from './stall-watch.ts';

const { beats, startedTests, file, limitMilliseconds } = workerData as StallWatch;

let seen = 0;
while (Atomics.wait(beats, 0, seen, limitMilliseconds) !== 'timed-out') {
  seen = Atomics.load(beats, 0);
}

let lastTest: string | undefined;
for (
  let started = receiveMessageOnPort(startedTests);
  started !== undefined;
  started = receiveMessageOnPort(startedTests)
) {
  lastTest = String(started.message);
}

const progress =
  lastTest === undefined ? 'It had not started a test.' : `The last test it started: ${lastTest}`;
writeSync(
  2,
  `${file} stopped responding for ${String(limitMilliseconds / 1_000)} seconds, so its process was ended. ${progress}\n`,
);
const self = recordProcess(process.pid);
if (self !== undefined) signalProcess(self, 'SIGKILL');
