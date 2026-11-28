import { writeFileSync } from 'node:fs';
import {
  harnessLoaded,
  harnessTerminalQuietMilliseconds,
  streamCadenceEnds,
  streamingStartsMarker,
  streamingStopsMarker,
  widenQuietWindowWhenStreamed,
} from './pty-driver.ts';

harnessLoaded();

const [reportPath] = process.argv.slice(2);
if (reportPath === undefined) throw new Error('usage: stream-cadence-harness.ts <report path>');
widenQuietWindowWhenStreamed();

const streamCadenceBoundMilliseconds = 3000;

process.stdin.setRawMode(true);
let arrivals = 0;
let quietPeriods = 0;
let quiet: NodeJS.Timeout | undefined;
let endSeen = false;
const ended = new Promise<void>((resolve) => {
  const bound = setTimeout(resolve, streamCadenceBoundMilliseconds);
  process.stdin.on('data', (chunk: Buffer) => {
    if (!chunk.toString('utf8').includes(streamCadenceEnds)) return;
    endSeen = true;
    clearTimeout(bound);
    resolve();
  });
});
process.stdin.on('data', () => {
  arrivals += 1;
  clearTimeout(quiet);
  quiet = setTimeout(() => {
    quiet = setTimeout(() => {
      quietPeriods += 1;
    }, 0);
  }, harnessTerminalQuietMilliseconds);
});
process.stdout.write(`${streamingStartsMarker}\n`);
await ended;
clearTimeout(quiet);
process.stdin.setRawMode(false);
process.stdin.destroy();
process.stdout.write(`${streamingStopsMarker}\n`);
writeFileSync(reportPath, `${JSON.stringify({ arrivals, quietPeriods, endSeen })}\n`);
