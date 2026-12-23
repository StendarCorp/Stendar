import { spawn, spawnSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { posixCommand, posixWord } from '@stendar/control/contracts/shell-words';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  recordProcess,
  signalProcess,
  type RecordedProcess,
} from '@stendar/control/resources/process-signal';
import { widenTerminalQuietWindow } from '../src/integration/secret-input.js';
import { childNodeOptions, harnessLoadedChannel } from './child-instrumentation.ts';

const tsxDirectory = fileURLToPath(new URL('../../../apps/local-runtime/', import.meta.url));
const bundleDirectory = fileURLToPath(new URL('../node_modules/.cache/', import.meta.url));

export interface BundledHarness {
  readonly path: string;
  readonly remove: () => Promise<void>;
}

export const bundleHarness = async (source: string): Promise<BundledHarness> => {
  const esbuild = createRequire(join(tsxDirectory, 'package.json'))('esbuild') as {
    readonly build: (options: Readonly<Record<string, unknown>>) => Promise<unknown>;
  };
  await mkdir(bundleDirectory, { recursive: true });
  const root = await mkdtemp(join(bundleDirectory, 'stendar-pty-harness-'));
  const path = join(root, 'harness.mjs');
  await esbuild.build({
    entryPoints: [source],
    outfile: path,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    logLevel: 'silent',
  });
  return { path, remove: () => rm(root, { recursive: true, force: true }) };
};

export const realTerminalReason =
  'the real terminal is a Linux pseudo-terminal driven by util-linux script';

export const scriptAvailable = (): boolean => {
  const probe = spawnSync('script', ['--version'], { encoding: 'utf8' });
  return probe.status === 0 && probe.stdout.includes('util-linux');
};

export type StdinSource =
  | { readonly kind: 'dev-null' }
  | { readonly kind: 'pipe'; readonly text: string };

const leftoverWaitTenthsOfASecond = 5;

const shellCommand = (
  command: string,
  stdinFrom: StdinSource | undefined,
  stderrPath: string | undefined,
  afterExit: { readonly modePath: string | undefined; readonly leftoverPath: string | undefined },
): string => {
  const redirected = stderrPath === undefined ? command : `${command} 2> ${posixWord(stderrPath)}`;
  const fed =
    stdinFrom === undefined
      ? redirected
      : stdinFrom.kind === 'dev-null'
        ? `${redirected} < /dev/null`
        : `printf '%s' ${posixWord(stdinFrom.text)} | ${redirected}`;
  const checks = [
    ...(afterExit.modePath === undefined ? [] : [`stty -a > ${posixWord(afterExit.modePath)}`]),
    ...(afterExit.leftoverPath === undefined
      ? []
      : [
          `stty -icanon -echo min 0 time ${String(leftoverWaitTenthsOfASecond)}`,
          `dd bs=4096 count=1 of=${posixWord(afterExit.leftoverPath)} 2> /dev/null`,
        ]),
  ];
  if (checks.length > 0) return `${fed}; status=$?; ${checks.join('; ')}; exit $status`;
  return stdinFrom?.kind === 'pipe' ? fed : `exec ${fed}`;
};

export interface PtyRun {
  readonly code: number | null;
  readonly transcript: string;
  readonly report: unknown;
  readonly stderrFile?: string;
  readonly terminalModeAfterExit?: string;
  readonly leftoverAfterExit?: string;
}

export const harnessTerminalQuietMilliseconds = 500;

export const releasedByVariable = 'STENDAR_HARNESS_RELEASED_BY';

const wideQuietVariable = 'STENDAR_HARNESS_WIDE_QUIET';

export const widenQuietWindowWhenAsked = (): void => {
  if (process.env[wideQuietVariable] !== undefined) {
    widenTerminalQuietWindow(harnessTerminalQuietMilliseconds);
  }
};

const terminalInputPending = (): boolean =>
  spawnSync('bash', ['-c', 'read -t 0'], { stdio: ['inherit', 'ignore', 'ignore'] }).status === 0;

export const holdUntilReleased = (): void => {
  const releasedBy = process.env[releasedByVariable];
  if (releasedBy === undefined) return;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const runEnded = (): boolean => !existsSync(dirname(releasedBy));
  while (!existsSync(releasedBy)) {
    if (runEnded()) return;
    Atomics.wait(pause, 0, 0, 1);
  }
  while (!terminalInputPending()) {
    if (runEnded()) return;
    Atomics.wait(pause, 0, 0, 1);
  }
};

const loadedAtVariable = 'STENDAR_HARNESS_LOADED_AT';

export const harnessLoaded = (): void => {
  channel(harnessLoadedChannel).publish(undefined);
  const loadedAt = process.env[loadedAtVariable];
  if (loadedAt !== undefined) writeFileSync(loadedAt, '');
};

const harnessLoadBoundMilliseconds = 30_000;

export const harnessTestBound = (runBoundMilliseconds: number): number =>
  harnessLoadBoundMilliseconds + runBoundMilliseconds + 5_000;

export const naturalExitCode = 0;

const cookedModeFlags = ['icanon', 'echo', 'isig'];

export const inCookedMode = (sttyReport: string | undefined): boolean => {
  const flags = new Set(sttyReport?.split(/[\s;]+/u) ?? []);
  return cookedModeFlags.every((flag) => flags.has(flag) && !flags.has(`-${flag}`));
};

export interface TypedAnswer {
  readonly after: string;
  readonly type: string;
  readonly immediately?: boolean;
}

interface TypingOptions {
  readonly now?: boolean;
  readonly releasesHarness?: boolean;
  readonly written?: () => void;
}

export type TypeAtTerminal = (text: string, options?: TypingOptions) => void;

export const afterEachWrite =
  (type: TypeAtTerminal, written: () => void): TypeAtTerminal =>
  (text, options) =>
    type(text, {
      ...options,
      written: () => {
        options?.written?.();
        written();
      },
    });

export const typedInTwoBursts = (
  type: TypeAtTerminal,
  input: { readonly first: string; readonly second: string; readonly pauseMilliseconds: number },
): void => {
  type(input.first, {
    written: () => {
      setTimeout(() => type(input.second), input.pauseMilliseconds);
    },
  });
};

const goneProcessCodes: readonly unknown[] = ['ENOENT', 'ESRCH'];
const timerSleepWaitChannel = 'hrtimer_nanosleep';

const readOfLiveProcess = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && goneProcessCodes.includes(cause.code)) {
      return undefined;
    }
    throw cause;
  }
};

const childProcesses = (pid: number): readonly number[] =>
  (readOfLiveProcess(`/proc/${String(pid)}/task/${String(pid)}/children`) ?? '')
    .split(' ')
    .filter((child) => child.length > 0)
    .map(Number);

const descendantProcesses = (pid: number): readonly number[] =>
  childProcesses(pid).flatMap((child) => [child, ...descendantProcesses(child)]);

const contextSwitches = (status: string): string =>
  (status.match(/^(?:non)?voluntary_ctxt_switches:\s*\d+$/gmu) ?? []).join(' ');

export const processWaitingOrGone = (
  pid: number,
  read: (path: string) => string | undefined = readOfLiveProcess,
): boolean => {
  const statusPath = `/proc/${String(pid)}/status`;
  const statusBefore = read(statusPath);
  if (statusBefore === undefined) return true;
  const stat = read(`/proc/${String(pid)}/stat`);
  if (stat === undefined) return true;
  const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
  if (state === 'Z' || state === 'X') return true;
  if (state !== 'S') return false;
  const sleepingIn = read(`/proc/${String(pid)}/wchan`);
  if (sleepingIn === undefined) return true;
  const waitChannel = sleepingIn.trim();
  if (waitChannel === '0' || waitChannel.includes('futex') || waitChannel === timerSleepWaitChannel)
    return false;
  const statusAfter = read(statusPath);
  if (statusAfter === undefined) return true;
  const switchesBefore = contextSwitches(statusBefore);
  return switchesBefore.length > 0 && contextSwitches(statusAfter) === switchesBefore;
};

const processSnapshot = (pid: number): string => {
  const stat = readOfLiveProcess(`/proc/${String(pid)}/stat`);
  if (stat === undefined) return `${String(pid)} gone`;
  const name = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
  const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] ?? '?';
  const sleepingIn = readOfLiveProcess(`/proc/${String(pid)}/wchan`) ?? '?';
  return `${String(pid)} ${name} ${state} ${sleepingIn}`;
};

const terminalProcessSnapshot = (terminalPid: number): string =>
  [terminalPid, ...descendantProcesses(terminalPid)].map(processSnapshot).join('; ');

const terminalWaitsForInput = (terminalPid: number): boolean => {
  const descendants = descendantProcesses(terminalPid);
  return descendants.length > 0 && descendants.every((pid) => processWaitingOrGone(pid));
};

export const pythonTerminalWaitsForInput = `
def _read_of_live_process(path):
    try:
        with open(path) as live:
            return live.read()
    except (FileNotFoundError, ProcessLookupError):
        return None
def _process_tree(pid):
    children = (_read_of_live_process('/proc/%d/task/%d/children' % (pid, pid)) or '').split()
    return [pid] + [member for child in children for member in _process_tree(int(child))]
def _context_switches(status):
    return [line for line in status.splitlines() if line.startswith(('voluntary_ctxt_switches:', 'nonvoluntary_ctxt_switches:'))]
def _process_waiting_or_gone(pid):
    status_before = _read_of_live_process('/proc/%d/status' % pid)
    if status_before is None:
        return True
    stat = _read_of_live_process('/proc/%d/stat' % pid)
    if stat is None:
        return True
    state = stat[stat.rindex(')') + 2:].split(' ')[0]
    if state in ('Z', 'X'):
        return True
    if state != 'S':
        return False
    sleeping_in = _read_of_live_process('/proc/%d/wchan' % pid)
    if sleeping_in is None:
        return True
    wait_channel = sleeping_in.strip()
    if wait_channel == '0' or 'futex' in wait_channel or wait_channel == ${JSON.stringify(timerSleepWaitChannel)}:
        return False
    status_after = _read_of_live_process('/proc/%d/status' % pid)
    if status_after is None:
        return True
    switches_before = _context_switches(status_before)
    return len(switches_before) > 0 and _context_switches(status_after) == switches_before
def waits_for_input(pid):
    return all(_process_waiting_or_gone(member) for member in _process_tree(pid))
`;

export const stallsAfterItsPrompt = (prompt: string): string => `
import select, sys, termios, time
sys.stdout.write(${JSON.stringify(prompt)})
sys.stdout.flush()
stalled_until = time.monotonic() + 0.4
while time.monotonic() < stalled_until:
    pass
termios.tcflush(0, termios.TCIFLUSH)
ready, _, _ = select.select([sys.stdin], [], [], 10)
sys.stdout.write('got ' + (sys.stdin.readline().strip() if ready else 'nothing') + '\\n')
sys.exit(0 if ready else 3)
`;

export const waitingRecheckMilliseconds = 5;

export interface SignalOnceReady {
  readonly sent: () => boolean;
  readonly cancel: () => void;
}

export const signalOnceReady = (input: {
  readonly owned: RecordedProcess;
  readonly signal: NodeJS.Signals;
  readonly ready: (pid: number) => boolean;
  readonly recheckMilliseconds: number;
  readonly stillOurs?: (pid: number) => boolean;
}): SignalOnceReady => {
  let sent = false;
  let timer: NodeJS.Timeout | undefined;
  const attempt = (): void => {
    if (input.stillOurs !== undefined && !input.stillOurs(input.owned.pid)) return;
    if (!input.ready(input.owned.pid)) {
      timer = setTimeout(attempt, input.recheckMilliseconds);
      return;
    }
    sent = signalProcess(input.owned, input.signal) === 'sent';
  };
  timer = setTimeout(attempt, input.recheckMilliseconds);
  return { sent: () => sent, cancel: () => clearTimeout(timer) };
};

export const typingOnceWaiting = ({
  terminalPid,
  write,
  closed,
  afterWrite = () => undefined,
  release = () => undefined,
}: {
  readonly terminalPid: number | undefined;
  readonly write: (text: string) => void;
  readonly closed: () => boolean;
  readonly afterWrite?: () => void;
  readonly release?: () => void;
}): TypeAtTerminal => {
  const queued: {
    readonly text: string;
    readonly written: (() => void) | undefined;
    readonly now: boolean;
    readonly releases: boolean;
  }[] = [];
  let recheck: NodeJS.Timeout | undefined;
  const typed = (text: string, written: (() => void) | undefined, releases = false): void => {
    write(text);
    written?.();
    afterWrite();
    if (releases) release();
  };
  const flush = (): void => {
    recheck = undefined;
    for (let next = queued[0]; next !== undefined; next = queued[0]) {
      if (closed()) {
        queued.length = 0;
        return;
      }
      if (!next.now && terminalPid !== undefined && !terminalWaitsForInput(terminalPid)) {
        recheck = setTimeout(flush, waitingRecheckMilliseconds);
        return;
      }
      queued.shift();
      typed(next.text, next.written, next.releases);
    }
  };
  return (text, options) => {
    queued.push({
      text,
      written: options?.written,
      now: options?.now === true,
      releases: options?.now === true && options.releasesHarness === true,
    });
    if (recheck === undefined) flush();
  };
};

const hangUpSettleMilliseconds = 250;

export const stallProcessFor = (milliseconds: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

export const afterHangUpSettles = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, hangUpSettleMilliseconds);
  });

export const answerInOrder = (
  answers: readonly TypedAnswer[],
): ((transcript: string, type: TypeAtTerminal) => void) => {
  let next = 0;
  let seen = 0;
  return (transcript, type) => {
    for (let answer = answers[next]; answer !== undefined; answer = answers[next]) {
      const found = transcript.indexOf(answer.after, seen);
      if (found === -1) return;
      seen = found + answer.after.length;
      next += 1;
      type(answer.type, answer.immediately === true ? { now: true, releasesHarness: true } : {});
    }
  };
};

export const shownAgainNotice = 'The terminal window changed, so this is shown again.';

type AnswerTranscript = (transcript: string, type: TypeAtTerminal) => void;

export const againWheneverShownAgain = (answering: () => AnswerTranscript): AnswerTranscript => {
  let noticeAt = -1;
  let answer = answering();
  return (transcript, type) => {
    const latest = transcript.lastIndexOf(shownAgainNotice);
    if (latest !== noticeAt) {
      noticeAt = latest;
      answer = answering();
    }
    answer(transcript.slice(Math.max(noticeAt, 0)), type);
  };
};

const typeOnceShown =
  (input: {
    readonly waitsAt: (transcript: string) => boolean;
    readonly typed: string;
  }): (() => AnswerTranscript) =>
  () => {
    let typed = false;
    return (transcript, type) => {
      if (typed || !input.waitsAt(transcript)) return;
      typed = true;
      type(input.typed);
    };
  };

const terminalPath = /<<TTY:(\/dev\/pts\/\d+)>>/u;
const processId = /<<PID:(\d+)>>/u;

export const harnessProcessId = (transcript: string): number | undefined => {
  const pid = processId.exec(transcript)?.[1];
  return pid === undefined ? undefined : Number(pid);
};
export interface TerminalSize {
  readonly rows: number;
  readonly columns: number;
}

export const harnessTerminal = (transcript: string): string | undefined =>
  terminalPath.exec(transcript)?.[1];

export const resizeTerminal = (terminal: string, size: TerminalSize): void => {
  const stty = spawnSync('stty', [
    '-F',
    terminal,
    'rows',
    String(size.rows),
    'cols',
    String(size.columns),
  ]);
  if (stty.status !== 0) throw new Error(`stty failed: ${String(stty.stderr)}`);
};

export const typeAfterResize = (input: {
  readonly waitsAt: (transcript: string) => boolean;
  readonly size: TerminalSize;
  readonly typed: string;
}): AnswerTranscript => {
  let resized = false;
  const typeAtEachShowing = againWheneverShownAgain(typeOnceShown(input));
  return (transcript, type) => {
    const terminal = harnessTerminal(transcript);
    if (terminal === undefined) return;
    if (!resized) {
      if (!input.waitsAt(transcript)) return;
      resized = true;
      resizeTerminal(terminal, input.size);
    }
    typeAtEachShowing(transcript, type);
  };
};

export const holdSignal = 'SIGUSR2';
export const heldMarker = '<<HELD>>';
export const resumedMarker = '<<RESUMED>>';

export const typeAfterHeldResizes = (input: {
  readonly waitsAt: (transcript: string) => boolean;
  readonly sizes: readonly TerminalSize[];
  readonly typed: string;
  readonly typedWhenShownAgain: string;
}): AnswerTranscript => {
  const typeAtTheNextShowing = againWheneverShownAgain(
    typeOnceShown({
      waitsAt: (transcript) => transcript.startsWith(shownAgainNotice) && input.waitsAt(transcript),
      typed: input.typedWhenShownAgain,
    }),
  );
  let phase: 'waiting' | 'holding' | 'resized' = 'waiting';
  return (transcript, type) => {
    const terminal = harnessTerminal(transcript);
    const pid = processId.exec(transcript)?.[1];
    if (terminal === undefined || pid === undefined) return;
    if (phase === 'waiting' && input.waitsAt(transcript)) {
      phase = 'holding';
      const owned = recordProcess(Number(pid));
      if (owned === undefined || signalProcess(owned, holdSignal) !== 'sent')
        throw new Error(`process ${pid} exited before it could be held`);
    }
    if (phase === 'holding' && transcript.includes(heldMarker)) {
      phase = 'resized';
      for (const size of input.sizes) resizeTerminal(terminal, size);
      type(input.typed);
    }
    typeAtTheNextShowing(transcript, type);
  };
};

export interface StreamedInput {
  readonly text: string;
  readonly everyMilliseconds: number;
  readonly startsWhen?: () => boolean;
}

export const streamedInputArgument = 'after-streaming-starts';
export const streamingStartsMarker = '<<STREAM>>';
export const streamingStopsMarker = '<<STREAM-END>>';
export const streamCadenceEnds = '!';

const streamerPath = fileURLToPath(new URL('./pty-streamer.ts', import.meta.url));

interface Streamer {
  readonly onTranscript: (transcript: string) => void;
  readonly stop: () => void;
  readonly snapshot: () => string;
}

const startedStreamer = async (
  child: ReturnType<typeof spawn>,
  streamed: StreamedInput,
  paths: { readonly gate: string; readonly start: string },
): Promise<Streamer> => {
  const streamer = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      streamerPath,
      streamed.text,
      String(streamed.everyMilliseconds),
      paths.start,
    ],
    { cwd: tsxDirectory, stdio: ['ignore', 'pipe', 'inherit', child.stdin] },
  );
  const stop = (): void => {
    streamer.kill('SIGKILL');
  };
  child.once('exit', stop);
  const announced = streamer.stdout;
  if (announced === null) throw new Error('the streamer has no output to announce its start');
  await new Promise<void>((ready, failed) => {
    announced.once('data', () => ready());
    streamer.once('exit', (code, signal) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        ready();
        return;
      }
      failed(
        new Error(
          `the streamer exited before it started (code ${String(code)}, signal ${String(signal)})`,
        ),
      );
    });
  });
  await writeFile(paths.gate, '');
  let started = false;
  return {
    onTranscript: (transcript) => {
      if (transcript.includes(streamingStopsMarker)) {
        stop();
        return;
      }
      if (started || !(streamed.startsWhen?.() ?? transcript.includes(streamingStartsMarker))) {
        return;
      }
      started = true;
      writeFileSync(paths.start, '');
      child.stdin?.write(streamed.text);
    },
    stop,
    snapshot: () =>
      `streamer ${started ? 'started' : 'not started'}, ${streamer.pid === undefined ? 'no pid' : processSnapshot(streamer.pid)}`,
  };
};

const notStreaming: Streamer = {
  onTranscript: () => undefined,
  stop: () => undefined,
  snapshot: () => 'not streaming',
};

export const runHarnessAtTerminal = async (input: {
  readonly harness: string;
  readonly args: (reportPath: string) => readonly string[];
  readonly boundMilliseconds: number;
  readonly typedAhead?: string;
  readonly streamed?: StreamedInput;
  readonly widensQuietWindow?: boolean;
  readonly stdinFrom?: StdinSource;
  readonly env?: Readonly<Record<string, string>>;
  readonly startSize?: TerminalSize;
  readonly stderrToFile?: boolean;
  readonly terminalModeAfterExit?: boolean;
  readonly leftoverAfterExit?: boolean;
  readonly holdsUntilReleased?: boolean;
  readonly loadBoundMilliseconds?: number;
  readonly onTranscript: (transcript: string, type: TypeAtTerminal) => void;
}): Promise<PtyRun> => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-pty-'));
  let streamer = notStreaming;
  let timer: NodeJS.Timeout | undefined;
  let finished = false;
  try {
    const reportPath = join(root, 'report.json');
    const stderrPath = input.stderrToFile === true ? join(root, 'stderr.txt') : undefined;
    const modePath = input.terminalModeAfterExit === true ? join(root, 'stty.txt') : undefined;
    const leftoverPath = input.leftoverAfterExit === true ? join(root, 'leftover.txt') : undefined;
    const gatePath = join(root, 'stream-ready');
    const releasePath = join(root, 'released');
    const loadedPath = join(root, 'loaded');
    const gate =
      input.streamed === undefined
        ? ''
        : `while [ ! -e ${posixWord(gatePath)} ]; do sleep 0.01; done; `;
    const loader = input.harness.endsWith('.ts') ? ['--import', 'tsx'] : [];
    const command = posixCommand([
      process.execPath,
      ...loader,
      input.harness,
      ...input.args(reportPath),
    ]);
    const sizeFirst =
      input.startSize === undefined
        ? ''
        : `stty rows ${String(input.startSize.rows)} cols ${String(input.startSize.columns)} && `;
    const child = spawn(
      'script',
      [
        '-q',
        '-e',
        '-c',
        `${gate}${sizeFirst}${shellCommand(command, input.stdinFrom, stderrPath, { modePath, leftoverPath })}`,
        '/dev/null',
      ],
      {
        cwd: tsxDirectory,
        env: {
          ...input.env,
          [loadedAtVariable]: loadedPath,
          ...(input.holdsUntilReleased === true ? { [releasedByVariable]: releasePath } : {}),
          ...(input.streamed === undefined && input.widensQuietWindow !== true
            ? {}
            : { [wideQuietVariable]: '1' }),
          ...childNodeOptions(process.env),
          PATH: process.env.PATH,
          SHELL: '/bin/sh',
          TERM: 'dumb',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stdin.on('error', () => undefined);
    if (input.typedAhead !== undefined) child.stdin.write(input.typedAhead);
    let terminalClosed = false;
    const closed = new Promise<number | null>((resolve) => {
      child.once('close', (status) => {
        terminalClosed = true;
        resolve(status);
      });
    });
    const releaseOnceForwarded = (): void => {
      if (terminalClosed) return;
      if (child.pid === undefined || processWaitingOrGone(child.pid)) {
        writeFileSync(releasePath, '');
        return;
      }
      setTimeout(releaseOnceForwarded, 1);
    };
    let boundReached: string | undefined;
    const stopAtBound = (bound: string): void => {
      if (child.pid !== undefined) {
        boundReached = `<<${bound} REACHED: ${terminalProcessSnapshot(child.pid)}; ${streamer.snapshot()}>>`;
      }
      child.kill('SIGKILL');
    };
    const startRunBound = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => stopAtBound('BOUND'), input.boundMilliseconds);
    };
    timer = setTimeout(() => {
      if (existsSync(loadedPath)) startRunBound();
      else stopAtBound('LOAD BOUND');
    }, input.loadBoundMilliseconds ?? harnessLoadBoundMilliseconds);
    const startRunBoundOnceLoaded = (): void => {
      if (terminalClosed || finished || boundReached !== undefined) return;
      if (existsSync(loadedPath)) startRunBound();
      else setTimeout(startRunBoundOnceLoaded, 5);
    };
    startRunBoundOnceLoaded();
    if (input.streamed !== undefined) {
      streamer = await startedStreamer(child, input.streamed, {
        gate: gatePath,
        start: join(root, 'stream-start'),
      }).catch((cause: unknown) => {
        clearTimeout(timer);
        child.kill('SIGKILL');
        throw cause;
      });
    }
    const streamOnTranscript = streamer.onTranscript;
    let transcript = '';
    const type = typingOnceWaiting({
      terminalPid: child.pid,
      write: (text) => {
        child.stdin.write(text);
      },
      closed: () => terminalClosed,
      afterWrite: () => streamOnTranscript(transcript),
      release: releaseOnceForwarded,
    });
    const record = (chunk: Buffer) => {
      transcript += chunk.toString('utf8');
      input.onTranscript(transcript, type);
      streamOnTranscript(transcript);
    };
    child.stdout.on('data', record);
    child.stderr.on('data', record);
    const code = await closed;
    clearTimeout(timer);
    if (boundReached === undefined && !existsSync(loadedPath)) {
      throw new Error(
        `The harness exited before it called harnessLoaded. Call harnessLoaded right after its imports.\n${transcript}`,
      );
    }
    const report: unknown = await readFile(reportPath, 'utf8').then(
      (text): unknown => JSON.parse(text),
      () => undefined,
    );
    const stderrFile =
      stderrPath === undefined ? undefined : await readFile(stderrPath, 'utf8').catch(() => '');
    const terminalModeAfterExit =
      modePath === undefined ? undefined : await readFile(modePath, 'utf8').catch(() => '');
    const leftoverAfterExit =
      leftoverPath === undefined
        ? undefined
        : await readFile(leftoverPath, 'utf8').catch(() => undefined);
    return {
      code,
      transcript: boundReached === undefined ? transcript : `${transcript}\n${boundReached}`,
      report,
      ...(stderrFile === undefined ? {} : { stderrFile }),
      ...(terminalModeAfterExit === undefined ? {} : { terminalModeAfterExit }),
      ...(leftoverAfterExit === undefined ? {} : { leftoverAfterExit }),
    };
  } finally {
    finished = true;
    clearTimeout(timer);
    streamer.stop();
    await rm(root, { recursive: true, force: true });
  }
};
