import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  readHostBootIdentity,
  readProcessStartTime,
  writeDaemonRunRecord,
} from '@stendar/client-protocol/installation';

const launcher = process.argv.slice(2);
const launchLog = process.env.STENDAR_VERIFY_FAKE_CLI_LOG;
const exitStatus = Number(process.env.STENDAR_VERIFY_FAKE_CLI_EXIT ?? '0');
const daemonEntry =
  process.env.STENDAR_VERIFY_FAKE_DAEMON_ENTRY ?? join(import.meta.dirname, 'fake-daemon.ts');
const stateDirectory = process.env.STENDAR_LOCAL_RUNTIME_STATE_DIR;

const launch = (directory: string): number => {
  const unlock = readFileSync(3, 'utf8');
  const enrollment = creates ? readFileSync(0, 'utf8') : '';
  if (launchLog) {
    appendFileSync(
      launchLog,
      `${JSON.stringify({ launcher, unlock: unlock.length > 1, enrollment: enrollment.length > 1 })}\n`,
    );
  }

  const script = ['.js', '.mjs', '.cjs', '.ts'].some((extension) =>
    daemonEntry.endsWith(extension),
  );
  const child = spawn(script ? process.execPath : daemonEntry, script ? [daemonEntry] : [], {
    env: process.env,
    stdio: 'ignore',
    detached: true,
  });
  child.unref();

  const daemonPid = child.pid;
  const startTimeTicks = daemonPid === undefined ? undefined : readProcessStartTime(daemonPid);
  if (daemonPid === undefined || startTimeTicks === undefined) {
    process.stderr.write('fake cli could not read the daemon start time\n');
    return 1;
  }
  const fault = restarts ? process.env.STENDAR_VERIFY_FAKE_RESTART_FAILURE : undefined;
  if (fault === 'stale record') return 4;
  writeDaemonRunRecord(directory, {
    version: 'daemon-process.v1',
    boot: readHostBootIdentity(),
    pid: daemonPid,
    startTimeTicks,
    startedAt: new Date().toISOString(),
    end: { kind: 'started' },
  });
  if (fault === 'command overflow') process.stdout.write('x'.repeat(1_048_577));
  process.stdout.write(`fake ${launcher.slice(0, 2).join(' ')} started ${child.pid}\n`);
  if (fault === 'startup timeout') child.ref();
  return exitStatus;
};

const creates = launcher[0] === 'setup';
const restarts = launcher[0] === 'daemon' && launcher[1] === 'start';
if ((!creates && !restarts) || stateDirectory === undefined) {
  process.stderr.write(`fake cli does not handle ${launcher.join(' ')}\n`);
  process.exitCode = 2;
} else {
  process.exitCode = launch(stateDirectory);
}
