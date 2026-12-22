import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireLane } from '../../tests/applicability.js';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { matching } from '../../tests/matchers.js';
import {
  childExit,
  processMayRun,
  processRunning,
  processStat,
  readProcessEntry,
  recordProcess,
  signalProcess,
  signalProcessGroup,
  startChildGroup,
  stopChild,
  stopChildGroup,
  stopProcess,
  type ChildGroup,
  type GroupMark,
  type RecordedProcess,
} from '../src/resources/process-signal.js';

const unusedMark: GroupMark = { STENDAR_PROCESS_GROUP: 'carried by no process' };
const started: ChildProcess[] = [];
const leftover: RecordedProcess[] = [];
const directories: string[] = [];
const procfs = processStat(process.pid) !== undefined;
const procfsReason = 'process state is read from /proc';
const ignoringTerm = `sh -c 'trap "" TERM; echo $$; exec sleep 30'`;
const whileParentIsShell =
  'while [ "$(cat /proc/$PPID/comm 2>/dev/null)" = sh ]; do sleep 0.01; done';

const start = (
  script: string,
  detached = false,
  command = 'sh',
  mark?: GroupMark,
): ChildProcess => {
  const child = spawn(command, ['-c', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
    detached,
    env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, ...mark },
  });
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

const startGroup = (script: string): ChildGroup =>
  startChildGroup((mark) => start(script, true, 'sh', mark));

const unmarkedRecorder = (received: string): string =>
  `env -u STENDAR_PROCESS_GROUP sh -c 'trap ": > ${received}" TERM; echo $$; while :; do sleep 0.05; done'`;

const relay = (): { readonly script: string; readonly passes: () => number } => {
  const directory = scratch();
  const passed = path.join(directory, 'passed');
  const script = path.join(directory, 'relay.sh');
  writeFileSync(passed, '');
  writeFileSync(script, `[ -e '${passed}' ] || exit 0\nprintf . >> '${passed}'\nsh "$0" &\n`);
  return { script, passes: () => statSync(passed).size };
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
    await expect(stopProcess(reused, { group: unusedMark, graceMilliseconds: 50 })).resolves.toBe(
      true,
    );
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
      stopProcess(leader, { group: unusedMark, signal: 'SIGKILL', graceMilliseconds: 50 }),
    ).rejects.toThrow(/left them running/u);
    expect(processRunning(survivor)).toBe(true);
  });

  it('refuses a recorded process that leads no process group', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const owned = remembered(await printedPid(start('echo $$; exec sleep 30')));

    expect(() => signalProcessGroup(owned, 'SIGTERM')).toThrow(/leads no process group/u);
    await expect(stopProcess(owned, { group: unusedMark })).rejects.toThrow(
      /leads no process group/u,
    );
    expect(processRunning(owned)).toBe(true);
  });
});

describe('stopChildGroup', () => {
  it('stops an orphaned grandchild that ignores SIGTERM when it stops the group', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const group = startGroup(`${ignoringTerm} & wait`);
    const grandchild = remembered(await printedPid(group.child));

    await expect(stopChildGroup(group, { graceMilliseconds: 100 })).resolves.toEqual({
      code: null,
      signal: 'SIGTERM',
    });
    expect(processRunning(grandchild)).toBe(false);
  });

  it('stops the group an exited child left behind', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const group = startGroup(`${ignoringTerm} & exit 0`);
    const grandchild = remembered(await printedPid(group.child));
    await childExit(group.child);
    const childKill = vi.spyOn(group.child, 'kill');

    await expect(stopChildGroup(group, { graceMilliseconds: 100 })).resolves.toEqual({
      code: 0,
      signal: null,
    });
    expect(childKill).not.toHaveBeenCalled();
    expect(processRunning(grandchild)).toBe(false);
  });

  it('stops a process started after the child and everything else it left behind exited', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const directory = scratch();
    const release = path.join(directory, 'release');
    const pidFile = path.join(directory, 'late.pid');
    const group = startGroup(
      `sh -c 'echo $$; while [ ! -e "$1" ]; do sleep 0.01; done; sleep 30 & echo $! > "$2"' sh '${release}' '${pidFile}' & exit 0`,
    );
    const left = remembered(await printedPid(group.child));
    await childExit(group.child);
    writeFileSync(release, '');
    const late = remembered(await pidWrittenTo(pidFile));
    await vi.waitFor(() => {
      expect(processRunning(left)).toBe(false);
    });

    await expect(stopChildGroup(group)).resolves.toEqual({ code: 0, signal: null });
    expect(processRunning(late)).toBe(false);
  });

  it('sends nothing to a group whose leader is gone when no process in it carries the mark, and names the processes left', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const received = path.join(scratch(), 'received');
    const group = startGroup(`${unmarkedRecorder(received)} & exit 0`);
    const unmarked = remembered(await printedPid(group.child));
    await childExit(group.child);

    await expect(stopChildGroup(group, { graceMilliseconds: 100 })).rejects.toThrow(
      new RegExp(`left them running.*\\b${String(unmarked.pid)}\\b`, 'u'),
    );
    expect(existsSync(received)).toBe(false);
    expect(processRunning(unmarked)).toBe(true);
  });

  it('asks for fresh proof before every signal: once SIGTERM ended the last marked process, SIGKILL is not sent', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const group = startGroup(
      `sleep 30 >/dev/null & env -u STENDAR_PROCESS_GROUP ${ignoringTerm} & exit 0`,
    );
    const unmarked = remembered(await printedPid(group.child));
    await childExit(group.child);

    await expect(stopChildGroup(group, { graceMilliseconds: 100 })).rejects.toThrow(
      new RegExp(`left them running.*\\b${String(unmarked.pid)}\\b`, 'u'),
    );
    expect(processRunning(unmarked)).toBe(true);
  });

  it('never reports a group stopped while a process it cannot recognize keeps handing over to a new one', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const { script, passes } = relay();
    const group = startGroup(`env -u STENDAR_PROCESS_GROUP sh '${script}' >/dev/null & exit 0`);
    await childExit(group.child);
    await vi.waitFor(() => {
      expect(passes()).toBeGreaterThan(0);
    });

    await expect(stopChildGroup(group, { graceMilliseconds: 300 })).rejects.toThrow(
      /left them running/u,
    );
    const before = passes();
    await vi.waitFor(() => {
      expect(passes()).toBeGreaterThan(before);
    });
  });

  it('sends nothing to a running child whose start it could not record, and says so instead of waiting for its exit', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const received = path.join(scratch(), 'received');
    const { child, mark } = startGroup(
      `trap ': > ${received}' TERM; echo $$; while :; do sleep 0.05; done`,
    );
    const owned = remembered(await printedPid(child));
    let ending = 'still waiting';
    void stopChildGroup({ child, mark, startTime: undefined }, { graceMilliseconds: 100 }).then(
      () => {
        ending = 'reported as stopped';
      },
      (error: unknown) => {
        ending = String(error);
      },
    );

    await vi.waitFor(() => {
      expect(ending).toMatch(/left them running/u);
    });
    expect(existsSync(received)).toBe(false);
    expect(processRunning(owned)).toBe(true);
  });

  it('stops an unmarked process together with a marked one in the same group', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const directory = scratch();
    const received = path.join(directory, 'received');
    const ignoring = path.join(directory, 'ignoring.pid');
    const group = startGroup(
      `${ignoringTerm} >'${ignoring}' & ${unmarkedRecorder(received)} & exit 0`,
    );
    const unmarked = remembered(await printedPid(group.child));
    remembered(await pidWrittenTo(ignoring));
    await childExit(group.child);

    await expect(stopChildGroup(group, { graceMilliseconds: 500 })).resolves.toEqual({
      code: 0,
      signal: null,
    });
    expect(existsSync(received)).toBe(true);
    expect(processRunning(unmarked)).toBe(false);
  });

  it('sends no signal once the child exited and left nothing behind', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });
    const group = startGroup('exit 3');
    await childExit(group.child);
    const childKill = vi.spyOn(group.child, 'kill');

    await expect(stopChildGroup(group)).resolves.toEqual({ code: 3, signal: null });
    expect(childKill).not.toHaveBeenCalled();
  });

  it('refuses a child that leads no process group', async (context) => {
    requireLane(context, { lane: 'ubuntu-latest', condition: procfs, reason: procfsReason });

    expect(() => startChildGroup(() => start('exit 0'))).toThrow(/detached: true/u);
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
    const { child, mark } = startGroup(`${ignoringTerm} & wait`);
    const grandchild = remembered(await printedPid(child));
    const leader = remembered(child.pid);

    await expect(stopProcess(leader, { group: mark, graceMilliseconds: 100 })).resolves.toBe(true);
    expect(processRunning(grandchild)).toBe(false);
    expect(signalProcessGroup(leader, 'SIGKILL')).toBe('gone');
  });
});
