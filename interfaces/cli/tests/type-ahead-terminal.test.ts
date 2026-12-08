import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import {
  loginPassphrasePrompt,
  markerConfirmationPhrase,
  markerConfirmationPrompt,
  markerNotice,
} from '../src/integration/login-passphrase.js';
import { noLimitPhrasePrompt } from '../src/integration/no-limit-confirmation.js';
import {
  loginRefusalTexts,
  stillArrivingText,
  unshownAnswerText,
} from './passphrase-terminal-harness.js';
import {
  answerInOrder,
  harnessTestBound,
  processWaitingOrGone,
  pythonTerminalWaitsForInput,
  realTerminalReason,
  harnessTerminal,
  resizeTerminal,
  runHarnessAtTerminal,
  scriptAvailable,
  streamedInputArgument,
  streamingStartsMarker,
  streamCadenceEnds,
  typedInTwoBursts,
  typingOnceWaiting,
  type PtyRun,
  type TypeAtTerminal,
} from './pty-driver.js';
import { matching } from '../../../tests/matchers.js';

const harness = fileURLToPath(new URL('./type-ahead-pty-harness.ts', import.meta.url));
const streamCadenceHarness = fileURLToPath(new URL('./stream-cadence-harness.ts', import.meta.url));
const standingPrompt = 'Accept this standing authorization? Type yes to continue: ';
const runBoundMilliseconds = 15_000;
const testBoundMilliseconds = Number(harnessTestBound(runBoundMilliseconds));

const answerAtTerminal = (input: {
  readonly prompt:
    | 'standing-authorization'
    | 'standing-authorization-no-limit'
    | 'marker'
    | 'marker-passphrase';
  readonly shownPrompt: string;
  readonly typedAhead: string;
  readonly afterPrompt: string;
  readonly env?: Readonly<Record<string, string>>;
}): Promise<PtyRun> =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => [input.prompt, reportPath],
    boundMilliseconds: runBoundMilliseconds,
    typedAhead: input.typedAhead,
    ...(input.env === undefined ? {} : { env: input.env }),
    onTranscript: answerInOrder([{ after: input.shownPrompt, type: input.afterPrompt }]),
  });

const passphraseTypedNext = 'the-passphrase-typed-after-the-confirmation';
const burstAfterEnterMilliseconds = 50;

const overlongConfirmationThenPassphrase = (): ((
  transcript: string,
  type: TypeAtTerminal,
) => void) => {
  let typed = false;
  return (transcript, type) => {
    if (typed || !transcript.includes(markerConfirmationPrompt)) return;
    typed = true;
    typedInTwoBursts(type, {
      first: `${markerConfirmationPhrase}x\r`,
      second: `${passphraseTypedNext}\r`,
      pauseMilliseconds: burstAfterEnterMilliseconds,
    });
  };
};

describe('a typed confirmation on a real terminal counts only when typed after its prompt', () => {
  it(
    'does not accept a standing authorization on a yes typed before its terms and prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        prompt: 'standing-authorization',
        shownPrompt: standingPrompt,
        typedAhead: 'yes\r',
        afterPrompt: 'no\r',
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toEqual({ exitCode: 2, decisionCalls: [] });
      expect(run.transcript).toContain('Standing authorization');
    },
    testBoundMilliseconds,
  );

  it(
    'accepts a standing authorization on a yes typed after its prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        prompt: 'standing-authorization',
        shownPrompt: standingPrompt,
        typedAhead: '',
        afterPrompt: 'yes\r',
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toEqual({
        exitCode: 0,
        decisionCalls: ['authority.decision.begin', 'authority.decision.accept'],
      });
    },
    testBoundMilliseconds,
  );

  it(
    'does not allow no per-action limit on a standing authorization on the phrase typed before its prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        prompt: 'standing-authorization-no-limit',
        shownPrompt: noLimitPhrasePrompt('perActionNotional'),
        typedAhead: 'no per-action limit\r',
        afterPrompt: 'no\r',
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toEqual({ exitCode: 2, decisionCalls: [] });
      expect(run.transcript).not.toContain(standingPrompt);
    },
    testBoundMilliseconds,
  );

  it(
    'does not pass the AI-agent marker gate on a confirm typed before its prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        prompt: 'marker',
        shownPrompt: markerConfirmationPrompt,
        typedAhead: 'confirm\r',
        afterPrompt: 'no\r',
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toEqual({
        kind: 'rejected',
        message: loginRefusalTexts.confirmationMismatch,
      });
    },
    testBoundMilliseconds,
  );

  it(
    'passes the AI-agent marker gate on a confirm typed after its prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        prompt: 'marker',
        shownPrompt: markerConfirmationPrompt,
        typedAhead: '',
        afterPrompt: 'confirm\r',
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toEqual({ kind: 'cleared' });
    },
    testBoundMilliseconds,
  );

  it(
    'does not take a passphrase typed before the AI-agent notice line and the passphrase prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        prompt: 'marker-passphrase',
        shownPrompt: loginPassphrasePrompt,
        typedAhead: 'typed-before-the-notice\r',
        afterPrompt: 'typed-after-the-prompt\r',
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report, run.transcript).toEqual({ read: 'typed-after-the-prompt' });
      expect(run.transcript).toContain(markerNotice);
    },
    testBoundMilliseconds,
  );

  it(
    'types a confirm only once the command reads again after stalling right after writing the marker prompt, so the marker gate passes',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        prompt: 'marker',
        shownPrompt: markerConfirmationPrompt,
        typedAhead: '',
        afterPrompt: 'confirm\r',
        env: { STENDAR_HARNESS_STALL_AFTER_PROMPT_MILLISECONDS: '300' },
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toEqual({ kind: 'cleared' });
    },
    testBoundMilliseconds,
  );

  it(
    'takes the passphrase typed after a marker confirmation it could not show in full, so none of that passphrase reaches the shell or the screen',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await runHarnessAtTerminal({
        harness,
        args: (reportPath) => ['marker', reportPath],
        boundMilliseconds: runBoundMilliseconds,
        leftoverAfterExit: true,
        widensQuietWindow: true,
        onTranscript: overlongConfirmationThenPassphrase(),
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toEqual({ kind: 'rejected', message: unshownAnswerText });
      expect(run.leftoverAfterExit, run.transcript).toBe('');
      expect(run.transcript).not.toContain(passphraseTypedNext);
    },
    testBoundMilliseconds,
  );
});

const typedAfterTheShrunkConfirmation = 'typed-after-the-confirmation-was-refused';

const confirmationAfterShrinking = (): ((transcript: string, type: TypeAtTerminal) => void) => {
  let typed = false;
  return (transcript, type) => {
    const terminal = harnessTerminal(transcript);
    if (typed || terminal === undefined || !transcript.includes(markerConfirmationPrompt)) return;
    typed = true;
    resizeTerminal(terminal, { rows: 1, columns: 40 });
    typedInTwoBursts(type, {
      first: `${markerConfirmationPhrase}\r`,
      second: `${typedAfterTheShrunkConfirmation}\r`,
      pauseMilliseconds: burstAfterEnterMilliseconds,
    });
  };
};

describe('the AI-agent marker confirmation on a terminal shrunk while it waits', () => {
  it(
    'refuses a confirmation typed after the terminal became too small and takes the typing that follows, so none of it reaches the shell',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await runHarnessAtTerminal({
        harness,
        args: (reportPath) => ['marker', reportPath],
        boundMilliseconds: runBoundMilliseconds,
        leftoverAfterExit: true,
        widensQuietWindow: true,
        onTranscript: confirmationAfterShrinking(),
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toEqual({
        kind: 'rejected',
        message:
          'The terminal is too small to show the confirmation prompt with its answer. Make the terminal larger and run the command again.',
      });
      expect(run.leftoverAfterExit, run.transcript).toBe('');
    },
    testBoundMilliseconds,
  );
});

const requestPrompt = 'Accept this request? Type yes to continue: ';
const ptyStreamIntervalMilliseconds = 5;
const testBlockedMilliseconds = 600;

const streamedAtTerminal = (
  prompt:
    | 'standing-authorization'
    | 'valuation'
    | 'emergency'
    | 'policy'
    | 'marker'
    | 'marker-passphrase',
  typed: string,
): Promise<PtyRun> =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => [prompt, reportPath, streamedInputArgument],
    boundMilliseconds: runBoundMilliseconds,
    streamed: { text: typed, everyMilliseconds: ptyStreamIntervalMilliseconds },
    onTranscript: () => undefined,
  });

describe('a typed confirmation on a real terminal is refused while typed-ahead input keeps arriving for over a second without a pause', () => {
  it(
    'does not accept a standing authorization or show its prompt while a yes keeps arriving',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await streamedAtTerminal('standing-authorization', 'yes\r');

      expect(run.code, run.transcript).toBe(0);
      expect(run.report, run.transcript).toEqual({ exitCode: 2, decisionCalls: [] });
      expect(run.transcript).not.toContain(standingPrompt);
    },
    testBoundMilliseconds,
  );

  it(
    'does not accept a valuation request or show its terms and prompt while a yes keeps arriving',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await streamedAtTerminal('valuation', 'yes\r');

      expect(run.code, run.transcript).toBe(0);
      expect(run.report, run.transcript).toEqual({ exitCode: 2, decisionCalls: [] });
      expect(run.transcript).not.toContain('Proposed valuation setting');
      expect(run.transcript).not.toContain(requestPrompt);
    },
    testBoundMilliseconds,
  );

  it(
    'does not accept an emergency authority grant or show its terms and prompt while a yes keeps arriving',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await streamedAtTerminal('emergency', 'yes\r');

      expect(run.code, run.transcript).toBe(0);
      expect(run.report, run.transcript).toEqual({ exitCode: 2, decisionCalls: [] });
      expect(run.transcript).not.toContain('Proposed emergency authority');
      expect(run.transcript).not.toContain(requestPrompt);
    },
    testBoundMilliseconds,
  );

  it(
    'does not accept a policy change or show its terms and prompt while a yes keeps arriving',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await streamedAtTerminal('policy', 'yes\r');

      expect(run.code, run.transcript).toBe(0);
      expect(run.report, run.transcript).toEqual({ exitCode: 2, decisionCalls: [] });
      expect(run.transcript).not.toContain('Proposed policy');
      expect(run.transcript).not.toContain(requestPrompt);
    },
    testBoundMilliseconds,
  );

  it(
    'does not pass the AI-agent marker gate or show its prompt while a confirm keeps arriving',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await streamedAtTerminal('marker', 'confirm\r');

      expect(run.code, run.transcript).toBe(0);
      expect(run.report, run.transcript).toEqual({
        kind: 'rejected',
        message: stillArrivingText,
      });
      expect(run.transcript).not.toContain(markerConfirmationPrompt);
    },
    testBoundMilliseconds,
  );

  it(
    'does not take a passphrase at a marked terminal or show its prompt while typing keeps arriving',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await streamedAtTerminal('marker-passphrase', 'typed-before-the-notice\r');

      expect(run.code, run.transcript).toBe(0);
      expect(run.report, run.transcript).toEqual({ read: `rejected: ${stillArrivingText}` });
      expect(run.transcript).not.toContain(loginPassphrasePrompt);
    },
    testBoundMilliseconds,
  );
});

const wakingProcessSource =
  'const pause = new Int32Array(new SharedArrayBuffer(4)); process.stdout.write("looping"); for (;;) { Atomics.wait(pause, 0, 0, 1); const end = Date.now() + 1; while (Date.now() < end); }';

const startedLooping = async (child: ChildProcess): Promise<void> => {
  const exited = once(child, 'exit').then(() => {
    throw new Error('the sampled process exited before it started');
  });
  await Promise.race([once(child.stdout ?? child, 'data'), exited]);
  exited.catch(() => undefined);
};

const idleProcessSource = 'setInterval(() => undefined, 1000); process.stdout.write("looping");';

const waitingSamples = 5000;

const closedRecheckWindowMilliseconds = 50;

const sampledPid = 4242;

const sleepingStat = `${String(sampledPid)} (sampled) S 1 1 0 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 777`;

interface SleepingProcessSample {
  readonly waitChannel: string;
  readonly switchAfter?: 'stat' | 'wchan';
}

const contextSwitchStatus = (voluntary: number): string =>
  `Name:\tsampled\nvoluntary_ctxt_switches:\t${String(voluntary)}\nnonvoluntary_ctxt_switches:\t3\n`;

const sleepingProcessReads = ({ waitChannel, switchAfter }: SleepingProcessSample) => {
  let voluntary = 10;
  return (path: string): string => {
    if (path.endsWith('/status')) return contextSwitchStatus(voluntary);
    const file = path.slice(path.lastIndexOf('/') + 1);
    if (file === switchAfter) voluntary += 1;
    return file === 'stat' ? sleepingStat : waitChannel;
  };
};

const pythonSleepingProcessReads = `
import json, sys
from io import StringIO
from unittest.mock import patch
def _scripted_open(sample):
    voluntary = 10
    def open_proc(path):
        nonlocal voluntary
        file = path[path.rindex('/') + 1:]
        if file == 'children':
            return StringIO('')
        if file == 'status':
            return StringIO('Name:\\tsampled\\nvoluntary_ctxt_switches:\\t%d\\nnonvoluntary_ctxt_switches:\\t3\\n' % voluntary)
        if file == sample.get('switchAfter'):
            voluntary += 1
        return StringIO(${JSON.stringify(sleepingStat)} if file == 'stat' else sample['waitChannel'])
    return open_proc
sampled = {}
for name, sample in json.loads(sys.argv[1]).items():
    with patch('builtins.open', side_effect=_scripted_open(sample)):
        sampled[name] = waits_for_input(${String(sampledPid)})
print(json.dumps(sampled))
`;

const sampleTerminalWaits = (samples: Readonly<Record<string, SleepingProcessSample>>) => {
  const run = spawnSync(
    'python3',
    [
      '-I',
      '-c',
      `${pythonTerminalWaitsForInput}${pythonSleepingProcessReads}`,
      JSON.stringify(samples),
    ],
    { encoding: 'utf8', env: isolatedChildEnvironment() },
  );
  expect(run.stderr).toBe('');
  const python: unknown = JSON.parse(run.stdout);
  return {
    typeScript: Object.fromEntries(
      Object.entries(samples).map(([name, sample]) => [
        name,
        processWaitingOrGone(sampledPid, sleepingProcessReads(sample)),
      ]),
    ),
    python,
  };
};

const recordedReading = (path: string, value: string | undefined): string => {
  if (value === undefined) return `${path} gone`;
  if (path.endsWith('/status')) return (value.match(/ctxt_switches:\s*\d+/gu) ?? []).join(' ');
  if (path.endsWith('/stat'))
    return `state ${value.slice(value.lastIndexOf(')') + 2).split(' ')[0] ?? ''}`;
  return `wchan ${value}`;
};

describe('the real-terminal driver', () => {
  it('never takes a process that keeps waking from a futex wait as waiting for input', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the driver reads process state from /proc',
    });
    const waking = spawn(process.execPath, ['-e', wakingProcessSource], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const { pid } = waking;
      if (pid === undefined) throw new Error('the waking process did not start');
      await startedLooping(waking);
      const readings: string[] = [];
      const recordingRead = (path: string): string | undefined => {
        const value = readFileSync(path, 'utf8');
        readings.push(recordedReading(path, value));
        return value;
      };
      const takenAsWaiting: (readonly string[])[] = [];
      for (let sample = 0; sample < waitingSamples; sample += 1) {
        readings.length = 0;
        if (processWaitingOrGone(pid, recordingRead)) takenAsWaiting.push([...readings]);
      }

      expect(takenAsWaiting).toEqual([]);
    } finally {
      waking.kill('SIGKILL');
    }
  });
  it('takes a select wait as input-ready only while the context-switch counts stay stable in both drivers', () => {
    const waitChannel = 'do_select';
    const expected = {
      switchedAfterState: false,
      switchedAfterWaitChannel: false,
      stayedInSelect: true,
    };
    expect(
      sampleTerminalWaits({
        switchedAfterState: { waitChannel, switchAfter: 'stat' },
        switchedAfterWaitChannel: { waitChannel, switchAfter: 'wchan' },
        stayedInSelect: { waitChannel },
      }),
    ).toEqual({ typeScript: expected, python: expected });
  });
  it('rejects timer sleep as an input wait in both drivers', () => {
    const expected = { timerSleep: false };
    expect(sampleTerminalWaits({ timerSleep: { waitChannel: 'hrtimer_nanosleep\n' } })).toEqual({
      typeScript: expected,
      python: expected,
    });
  });
  it('stops rechecking and drops a queued write once the terminal has closed', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the driver reads process state from /proc',
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const terminal = spawn(process.execPath, ['-e', wakingProcessSource], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let terminalClosed = false;
      const closing = once(terminal, 'close').then(() => {
        terminalClosed = true;
      });
      const written: string[] = [];
      const type = typingOnceWaiting({
        terminalPid: terminal.pid,
        write: (text) => {
          written.push(text);
        },
        closed: () => terminalClosed,
      });
      await startedLooping(terminal);
      type('never typed');
      const rechecksWhileRunning = vi.getTimerCount();
      terminal.kill('SIGKILL');
      await closing;
      vi.advanceTimersByTime(closedRecheckWindowMilliseconds);

      expect({ rechecksWhileRunning, written, rechecksOnceClosed: vi.getTimerCount() }).toEqual({
        rechecksWhileRunning: 1,
        written: [],
        rechecksOnceClosed: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it('takes an idle process that waits in its event loop as waiting for input', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the driver reads process state from /proc',
    });
    const idle = spawn(process.execPath, ['-e', idleProcessSource], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const { pid } = idle;
      if (pid === undefined) throw new Error('the idle process did not start');
      await startedLooping(idle);

      await expect.poll(() => processWaitingOrGone(pid), { interval: 5 }).toBe(true);
    } finally {
      idle.kill('SIGKILL');
    }
  });

  it(
    'keeps streamed input arriving without a pause as long as the widened quiet window while the test process is blocked for longer',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });
      let blocked = false;

      const run = await runHarnessAtTerminal({
        harness: streamCadenceHarness,
        args: (reportPath) => [reportPath],
        boundMilliseconds: runBoundMilliseconds,
        streamed: { text: 'yes\r', everyMilliseconds: ptyStreamIntervalMilliseconds },
        onTranscript: (transcript, type) => {
          if (blocked || !transcript.includes(streamingStartsMarker)) return;
          blocked = true;
          setTimeout(() => {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, testBlockedMilliseconds);
            type(streamCadenceEnds);
          }, ptyStreamIntervalMilliseconds * 10);
        },
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report, run.transcript).toEqual({
        arrivals: matching.any(Number),
        quietPeriods: 0,
        endSeen: true,
      });
      expect((run.report as { arrivals: number }).arrivals).toBeGreaterThan(0);
    },
    testBoundMilliseconds,
  );
});
