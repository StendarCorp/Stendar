import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireLane } from '../../tests/applicability.js';
import { matching } from '../../tests/matchers.js';
import {
  childExit,
  groupLeader,
  processMayRun,
  processRunning,
  processStat,
  readProcessEntry,
  recordProcess,
  signalProcess,
  signalProcessGroup,
  stopChild,
  stopProcess,
  type RecordedProcess,
} from '../src/resources/process-signal.js';

const started: ChildProcess[] = [];
const leftover: RecordedProcess[] = [];
const directories: string[] = [];
const procfs = processStat(process.pid) !== undefined;
const procfsReason = 'process state is read from /proc';
const ignoringTerm = `sh -c 'trap "" TERM; echo $$; exec sleep 30'`;
const whileParentIsShell =
  'while [ "$(cat /proc/$PPID/comm 2>/dev/null)" = sh ]; do sleep 0.01; done';

const start = (script: string, detached = false, command = 'sh'): ChildProcess => {
  const child = spawn(command, ['-c', script], { stdio: ['ignore', 'pipe', 'ignore'], detached });
  started.push(child);
  return child;
};

const printedPid = (child: ChildProcess): Promise<number> =>
  new Promise((resolve, reject) => {
    let text = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      text += chunk;
      const line = text.split('\n')[0];
      if (text.includes('\n') && line !== undefined) resolve(Number(line));
    });
    child.once('close', () => reject(new Error(`closed before printing a pid: ${text}`)));
  });

const remembered = (pid: number | undefined): RecordedProcess => {
  const owned = pid === undefined ? undefined : recordProcess(pid);
  if (owned === undefined) throw new Error(`process ${String(pid)} is not running`);
  leftover.push(owned);
  return owned;
};

afterEach(async () => {
  vi.restoreAllMocks();
  for (const owned of leftover.splice(0)) signalProcess(owned, 'SIGKILL');
  await Promise.all(started.splice(0).map((child) => stopChild(child, { signal: 'SIGKILL' })));
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('processRunning', () => {
  it('reports a zombie as not running and sends it no signal', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const zombie = await printedPid(
      start(`sh -c '${whileParentIsShell}' & echo $!; exec sleep 30`),
    );
    const startTime = processStat(zombie)?.startTime ?? '';
    await vi.waitFor(() => {
      expect(processStat(zombie)?.state).toBe('Z');
    });

    expect(processRunning(zombie)).toBe(false);
    expect(recordProcess(zombie)).toBeUndefined();
    expect(signalProcess({ pid: zombie, startTime }, 'SIGTERM')).toBe('gone');
  });

  it('refuses a process whose start time differs from the recorded one', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start('echo $$; exec sleep 30');
    const owned = remembered(await printedPid(child));
    const reused = { pid: owned.pid, startTime: `${owned.startTime}1` };

    expect(processRunning(owned)).toBe(true);
    expect(processRunning(reused)).toBe(false);
    expect(signalProcess(reused, 'SIGKILL')).toBe('gone');
    await expect(stopChild(child)).resolves.toEqual({ code: null, signal: 'SIGTERM' });
  });

  it('reads the state of a process whose name holds spaces and parentheses', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const directory = mkdtempSync(path.join(tmpdir(), 'process-signal-'));
    directories.push(directory);
    const command = path.join(directory, 'a) (b c');
    symlinkSync('/bin/sh', command);
    const pid = await printedPid(start('echo $$; while :; do sleep 1; done', false, command));

    expect(processStat(pid)).toMatchObject({
      pid,
      state: matching.any(String),
      parentPid: process.pid,
    });
    expect(processRunning(pid)).toBe(true);
  });
});

describe('processMayRun', () => {
  it('sees a running process and no longer sees it once it exited and was reaped', async () => {
    const child = start('echo $$; exec sleep 30');
    const pid = await printedPid(child);

    expect(processMayRun(pid)).toBe(true);
    await stopChild(child, { signal: 'SIGKILL' });
    expect(processMayRun(pid)).toBe(false);
  });

  it('counts a zombie as gone although it still answers signal 0', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const zombie = await printedPid(
      start(`sh -c '${whileParentIsShell}' & echo $!; exec sleep 30`),
    );
    await vi.waitFor(() => {
      expect(processStat(zombie)?.state).toBe('Z');
    });

    expect(processMayRun(zombie)).toBe(false);
  });

  it('never names a process ID that cannot belong to a process', () => {
    expect(processMayRun(0)).toBe(false);
    expect(processMayRun(-1)).toBe(false);
  });
});

describe('readProcessEntry', () => {
  it('reads a gone process as absent and throws any other read failure', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start('echo $$; exec sleep 30');
    const pid = await printedPid(child);
    await stopChild(child);

    expect(readProcessEntry(pid, 'cmdline')).toBeUndefined();
    expect(() => readProcessEntry(process.pid, 'task')).toThrow(
      matching.objectContaining({ code: 'EISDIR' }),
    );
  });
});

describe('signalProcessGroup', () => {
  it('reaches a live member while the group leader is an unreaped zombie', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const holder = start(
      `setsid sh -c 'sleep 30 & echo $$; ${whileParentIsShell}' & exec sleep 30`,
    );
    const leaderPid = await printedPid(holder);
    const leader = { pid: leaderPid, startTime: processStat(leaderPid)?.startTime ?? '' };
    await vi.waitFor(() => {
      expect(processStat(leaderPid)?.state).toBe('Z');
    });

    expect(signalProcessGroup(leader, 'SIGKILL')).toBe('sent');
    await vi.waitFor(() => {
      expect(signalProcessGroup(leader, 'SIGKILL')).toBe('gone');
    });
  });

  it('sends nothing to a live group whose leader started after the recorded one', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start('echo $$; exec sleep 30', true);
    const owned = remembered(await printedPid(child));
    const reused = { pid: owned.pid, startTime: `${owned.startTime}1` };

    expect(signalProcessGroup(reused, 'SIGKILL')).toBe('gone');
    await expect(stopProcess(reused, { group: true, graceMilliseconds: 50 })).resolves.toBe(true);
    expect(processRunning(owned)).toBe(true);
  });

  it('refuses a recorded process that leads no process group', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const owned = remembered(await printedPid(start('echo $$; exec sleep 30')));

    expect(() => signalProcessGroup(owned, 'SIGTERM')).toThrow(/leads no process group/u);
    await expect(stopProcess(owned, { group: true })).rejects.toThrow(/leads no process group/u);
    expect(processRunning(owned)).toBe(true);
  });
});

describe('stopChild', () => {
  it('stops an orphaned grandchild that ignores SIGTERM when it stops the group', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start(`${ignoringTerm} & wait`, true);
    const grandchild = remembered(await printedPid(child));

    await expect(stopChild(child, { group: true, graceMilliseconds: 100 })).resolves.toEqual({
      code: null,
      signal: 'SIGTERM',
    });
    expect(processRunning(grandchild)).toBe(false);
  });

  it('stops the group an exited child left behind', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = groupLeader(start(`${ignoringTerm} & exit 0`, true));
    const grandchild = remembered(await printedPid(child));
    await childExit(child);
    const childKill = vi.spyOn(child, 'kill');

    await expect(stopChild(child, { group: true, graceMilliseconds: 100 })).resolves.toEqual({
      code: 0,
      signal: null,
    });
    expect(childKill).not.toHaveBeenCalled();
    expect(processRunning(grandchild)).toBe(false);
  });

  it('leaves alone a group once its leader exited and nothing recorded what was left in it', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start(`${ignoringTerm} & exit 0`, true);
    const survivor = remembered(await printedPid(child));
    await childExit(child);

    await expect(
      stopChild(child, { group: true, signal: 'SIGKILL', graceMilliseconds: 100 }),
    ).resolves.toEqual({ code: 0, signal: null });
    expect(processRunning(survivor)).toBe(true);
  });

  it('leaves alone a group that holds only processes started after what was left at the exit had ended', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const directory = mkdtempSync(path.join(tmpdir(), 'process-signal-'));
    directories.push(directory);
    const release = path.join(directory, 'release');
    const pidFile = path.join(directory, 'later.pid');
    const child = groupLeader(
      start(
        `sh -c 'echo $$; while sleep 0.05; do [ ! -e "$1" ] || break; done; sleep 30 & echo $! > "$2"' sh '${release}' '${pidFile}' & exit 0`,
        true,
      ),
    );
    const left = remembered(await printedPid(child));
    await childExit(child);
    writeFileSync(release, '');
    await vi.waitFor(() => {
      expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n')).toBe(true);
    });
    const later = remembered(Number(readFileSync(pidFile, 'utf8')));
    await vi.waitFor(() => {
      expect(processRunning(left)).toBe(false);
    });

    await expect(
      stopChild(child, { group: true, signal: 'SIGKILL', graceMilliseconds: 100 }),
    ).resolves.toEqual({ code: 0, signal: null });
    expect(processRunning(later)).toBe(true);
  });

  it('escalates to SIGKILL after the grace period', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start('trap "" TERM; echo $$; while :; do sleep 1; done');
    await printedPid(child);

    await expect(stopChild(child, { graceMilliseconds: 100 })).resolves.toEqual({
      code: null,
      signal: 'SIGKILL',
    });
  });

  it('refuses group mode for a child that leads no process group', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start('echo $$; exec sleep 30');
    await printedPid(child);

    await expect(stopChild(child, { group: true })).rejects.toThrow(/detached: true/u);
  });

  it('sends no signal to a child whose exit was already seen', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start('exit 3', true);
    await childExit(child);
    const childKill = vi.spyOn(child, 'kill');

    await expect(stopChild(child, { group: true })).resolves.toEqual({ code: 3, signal: null });
    await expect(stopChild(child)).resolves.toEqual({ code: 3, signal: null });
    expect(childKill).not.toHaveBeenCalled();
  });
});

describe('stopProcess', () => {
  it('stops a recorded process that ignores SIGTERM and leaves another start time alone', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const owned = remembered(
      await printedPid(start('trap "" TERM; echo $$; while :; do sleep 1; done')),
    );

    await expect(
      stopProcess({ pid: owned.pid, startTime: `${owned.startTime}1` }, { graceMilliseconds: 100 }),
    ).resolves.toBe(true);
    expect(processRunning(owned)).toBe(true);
    await expect(stopProcess(owned, { graceMilliseconds: 100 })).resolves.toBe(true);
    expect(processRunning(owned)).toBe(false);
  });

  it('stops a recorded group, escalating past a member that ignores SIGTERM', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start(`${ignoringTerm} & wait`, true);
    const grandchild = remembered(await printedPid(child));
    const leader = remembered(child.pid);

    await expect(stopProcess(leader, { group: true, graceMilliseconds: 100 })).resolves.toBe(true);
    expect(processRunning(grandchild)).toBe(false);
    expect(signalProcessGroup(leader, 'SIGKILL')).toBe('gone');
  });
});
