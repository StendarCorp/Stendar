import { once } from 'node:events';
import { acquireProcessLock, ProcessLockUnreadable } from '../src/integration/process-lock.js';

class ContenderHeld extends Error {}

const lockPath = process.env.STENDAR_CONTENDER_LOCK;
const attempts = Number(process.env.STENDAR_CONTENDER_ATTEMPTS);
if (lockPath === undefined || lockPath === '' || !Number.isSafeInteger(attempts) || attempts < 1) {
  process.stderr.write('STENDAR_CONTENDER_LOCK and STENDAR_CONTENDER_ATTEMPTS are required\n');
  process.exit(2);
}

const tally = { held: 0, busy: 0, unreadable: 0, other: 0 };
const failures: string[] = [];

process.stdout.write('ready\n');
await once(process.stdin, 'data');
process.stdin.destroy();

for (let attempt = 0; attempt < attempts; attempt += 1) {
  try {
    const release = await acquireProcessLock(lockPath, {
      label: 'contender lock',
      holder: 'contender',
      held: () => new ContenderHeld(),
    });
    tally.held += 1;
    await release();
  } catch (cause) {
    if (cause instanceof ContenderHeld) tally.busy += 1;
    else {
      if (cause instanceof ProcessLockUnreadable) tally.unreadable += 1;
      else tally.other += 1;
      failures.push(cause instanceof Error ? cause.message : String(cause));
    }
  }
}

process.stdout.write(`${JSON.stringify({ tally, failures: failures.slice(0, 3) })}\n`);
