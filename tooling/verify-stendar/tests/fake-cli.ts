import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { waitForProcessGone } from '../dist/process-ownership.js';
import { signalProcess } from '@stendar/control/resources/process-signal';

import {
  daemonRunRecordPath,
  readDaemonRunRecord,
  readHostBootIdentity,
  readProcessStartTime,
  writeDaemonRunRecord,
} from '@stendar/client-protocol/installation';

import { isolatedChildEnvironment } from '../../../tests/isolated-home.ts';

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
  const fault = restarts ? process.env.STENDAR_VERIFY_FAKE_RESTART_FAILURE : undefined;
  if (fault === 'wrong nonce') process.env.STENDAR_VERIFY_HEALTH_NONCE = 'wrong';
  const exited = fault === 'failed and exited';
  const failed = exited || fault === 'failed but live';
  const child = spawn(script ? process.execPath : daemonEntry, script ? [daemonEntry] : [], {
    env: exited
      ? {
          ...isolatedChildEnvironment(),
          STENDAR_VERIFY_DAEMON_ENV_LOG: process.env.STENDAR_VERIFY_DAEMON_ENV_LOG,
          STENDAR_LOCAL_RUNTIME_PORT: '-1',
        }
      : process.env,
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
  if (fault === 'stale record') return 4;
  writeDaemonRunRecord(directory, {
    version: 'daemon-process.v1',
    boot: readHostBootIdentity(),
    pid: daemonPid,
    startTimeTicks,
    startedAt: new Date().toISOString(),
    end: failed ? { kind: 'failed_to_start', reason: 'untyped' } : { kind: 'started' },
  });
  if (process.env.STENDAR_VERIFY_FAKE_RECORD_FAILURE === (creates ? 'setup' : 'restart')) {
    writeFileSync(daemonRunRecordPath(directory), 'private invalid record');
    return 4;
  }
  if (exited) child.ref();
  if (failed || fault === 'error after start') return 4;
  if (fault === 'late success') {
    child.ref();
    process.once('SIGTERM', () => {
      process.stdout.write('closing successfully after SIGTERM\n');
      child.unref();
    });
  }
  if (fault === 'command overflow') {
    child.ref();
    process.once('SIGTERM', () => child.unref());
    process.stdout.write('x'.repeat(1_048_577));
  }
  process.stdout.write(`fake ${launcher.slice(0, 2).join(' ')} started ${child.pid}\n`);
  if (fault === 'startup timeout') child.ref();
  return exitStatus;
};

const creates = launcher[0] === 'setup';
const restarts = launcher[0] === 'daemon' && launcher[1] === 'start';
const nested = stateDirectory?.endsWith('/custody-installation/state');
if (nested && stateDirectory) {
  process.env.STENDAR_LOCAL_RUNTIME_PORT = '0';
  process.env.STENDAR_VERIFY_DAEMON_PID_FILE = join(stateDirectory, 'ready');
  appendFileSync(join(stateDirectory, 'caches'), (process.env.NODE_COMPILE_CACHE ?? 'none') + '\n');
}
if (nested && stateDirectory && launcher[1] === 'stop') {
  const result = readDaemonRunRecord(stateDirectory);
  if (existsSync(join(stateDirectory, 'refuse-stop'))) process.exitCode = 4;
  else if (
    result.kind === 'present' &&
    'pid' in result.record &&
    !existsSync(join(stateDirectory, 'false-success'))
  ) {
    const child = { pid: result.record.pid, startTime: result.record.startTimeTicks };
    signalProcess(child, 'SIGTERM');
    if (!(await waitForProcessGone(child, 1000))) process.exitCode = 4;
  }
} else if ((!creates && !restarts) || stateDirectory === undefined) {
  process.stderr.write(`fake cli does not handle ${launcher.join(' ')}\n`);
  process.exitCode = 2;
} else {
  process.exitCode = launch(stateDirectory);
}
