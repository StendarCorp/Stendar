import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireLane } from '../../tests/applicability.js';
import { matching } from '../../tests/matchers.js';
import {
  childExit,
  childGroup,
  processMayRun,
  processRunning,
  processStat,
  readProcessEntry,
  recordProcess,
  signalProcess,
  signalProcessGroup,
  stopChild,
  stopChildGroup,
  stopProcess,
  type ChildGroup,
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

const scratch = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'process-signal-'));
  directories.push(directory);
  return directory;
};

const pidWrittenTo = async (file: string): Promise<number> => {
  await vi.waitFor(() => {
    expect(existsSync(file) && readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
  });
  return Number(readFileSync(file, 'utf8'));
};

const remembered = (pid: number | undefined): RecordedProcess => {
  const owned = pid === undefined ? undefined : recordProcess(pid);
  if (owned === undefined) throw new Error(`process ${String(pid)} is not running`);
  leftover.push(owned);
  return owned;
};

const groupThatStartsLate = (
  afterwards: string,
): {
  readonly child: ChildProcess;
  readonly group: ChildGroup;
  readonly startLate: () => Promise<number>;
} => {
  const directory = scratch();
  const release = path.join(directory, 'release');
  const pidFile = path.join(directory, 'late.pid');
  const left = `echo $$; while [ ! -e "$1" ]; do sleep 0.01; done; sleep 30 & echo $! > "$2"; ${afterwards}`;
  const child = start(`sh -c '${left}' sh '${release}' '${pidFile}' & exit 0`, true);
  return {
    child,
    group: childGroup(child),
    startLate: () => {
      writeFileSync(release, '');
      return pidWrittenTo(pidFile);
    },
  };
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
    const command = path.join(scratch(), 'a) (b c');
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

  it('leaves alone a live group once its leader is gone and nothing shows whose group it is', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start(`${ignoringTerm} & exit 0`, true);
    const pid = child.pid ?? 0;
    const leader = { pid, startTime: processStat(pid)?.startTime ?? '' };
    const survivor = remembered(await printedPid(child));
    await childExit(child);

    expect(() => signalProcessGroup(leader, 'SIGKILL')).toThrow(/left them running/u);
    await expect(
      stopProcess(leader, { group: true, signal: 'SIGKILL', graceMilliseconds: 50 }),
    ).rejects.toThrow(/left them running/u);
    expect(processRunning(survivor)).toBe(true);
  });

  it('refuses a recorded process that leads no process group', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const owned = remembered(await printedPid(start('echo $$; exec sleep 30')));

    expect(() => signalProcessGroup(owned, 'SIGTERM')).toThrow(/leads no process group/u);
    await expect(stopProcess(owned, { group: true })).rejects.toThrow(/leads no process group/u);
    expect(processRunning(owned)).toBe(true);
  });
});

describe('stopChildGroup', () => {
  it('stops an orphaned grandchild that ignores SIGTERM when it stops the group', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start(`${ignoringTerm} & wait`, true);
    const group = childGroup(child);
    const grandchild = remembered(await printedPid(child));

    await expect(stopChildGroup(group, { graceMilliseconds: 100 })).resolves.toEqual({
      code: null,
      signal: 'SIGTERM',
    });
    expect(processRunning(grandchild)).toBe(false);
  });

  it('stops the group an exited child left behind', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start(`${ignoringTerm} & exit 0`, true);
    const group = childGroup(child);
    const grandchild = remembered(await printedPid(child));
    await childExit(child);
    const childKill = vi.spyOn(child, 'kill');

    await expect(stopChildGroup(group, { graceMilliseconds: 100 })).resolves.toEqual({
      code: 0,
      signal: null,
    });
    expect(childKill).not.toHaveBeenCalled();
    expect(processRunning(grandchild)).toBe(false);
  });

  it('stops a process started after the child exited while one the child left behind still runs', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const { child, group, startLate } = groupThatStartsLate('exec sleep 30');
    const left = remembered(await printedPid(child));
    await childExit(child);
    const late = remembered(await startLate());

    await expect(stopChildGroup(group)).resolves.toEqual({ code: 0, signal: null });
    expect([processRunning(left), processRunning(late)]).toEqual([false, false]);
  });

  it('leaves a process running and says so once every process the child left behind is gone', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const { child, group, startLate } = groupThatStartsLate('exit 0');
    const left = remembered(await printedPid(child));
    await childExit(child);
    const late = remembered(await startLate());
    await vi.waitFor(() => {
      expect(processRunning(left)).toBe(false);
    });

    await expect(stopChildGroup(group, { signal: 'SIGKILL' })).rejects.toThrow(
      /left them running/u,
    );
    expect(processRunning(late)).toBe(true);
  });

  it('sends no signal once the child exited and left nothing behind', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start('exit 3', true);
    const group = childGroup(child);
    await childExit(child);
    const childKill = vi.spyOn(child, 'kill');

    await expect(stopChildGroup(group)).resolves.toEqual({ code: 3, signal: null });
    expect(childKill).not.toHaveBeenCalled();
  });

  it('refuses a child that leads no process group and one that already exited', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start('exit 0');

    expect(() => childGroup(child)).toThrow(/detached: true/u);
    await childExit(child);
    expect(() => childGroup(child)).toThrow(/already exited/u);
  });
});

describe('stopChild', () => {
  it('escalates to SIGKILL after the grace period', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start('trap "" TERM; echo $$; while :; do sleep 1; done');
    await printedPid(child);

    await expect(stopChild(child, { graceMilliseconds: 100 })).resolves.toEqual({
      code: null,
      signal: 'SIGKILL',
    });
  });

  it('sends no signal to a child whose exit was already seen', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const child = start('exit 3');
    await childExit(child);
    const childKill = vi.spyOn(child, 'kill');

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
