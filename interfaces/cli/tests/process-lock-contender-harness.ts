import { once } from 'node:events';
import { HeldProcessLock } from '../src/integration/process-lock.js';

const lockPath = process.env.STENDAR_CONTENDER_LOCK;
const attempts = Number(process.env.STENDAR_CONTENDER_ATTEMPTS);
if (lockPath === undefined || lockPath === '' || !Number.isSafeInteger(attempts) || attempts < 1) {
  throw new Error('STENDAR_CONTENDER_LOCK and STENDAR_CONTENDER_ATTEMPTS are required');
}

const tally = { held: 0, busy: 0, unreadable: 0, other: 0 };
const failures: string[] = [];

process.stdout.write('ready\n');
await once(process.stdin, 'data');
process.stdin.destroy();

for (let attempt = 0; attempt < attempts; attempt += 1) {
  const taken = await HeldProcessLock.attempt({
    path: lockPath,
    label: 'contender lock',
    holder: 'contender',
  });
  switch (taken.kind) {
    case 'held':
      tally.held += 1;
      await taken.lock.release();
      break;
    case 'busy':
      tally.busy += 1;
      break;
    case 'unreadable':
      tally.unreadable += 1;
      failures.push(taken.detail);
      break;
    case 'unavailable':
      tally.other += 1;
      failures.push(taken.detail);
      break;
  }
}

process.stdout.write(`${JSON.stringify({ tally, failures: failures.slice(0, 3) })}\n`);
