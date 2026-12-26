import { addAbortListener } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { holdsSecretFragment, redactText } from './evidence-redaction.js';
import { posixCommand } from '@stendar/control/contracts/shell-words';
import { processStat } from '@stendar/control/resources/process-signal';
import { lookUntil } from '@stendar/control/resources/wait';

import { waitsForInput, type ProcessIdentity } from './process-ownership.js';
import { terminateChild, terminateOwnedProcess, terminationGraceMs } from './product-command.js';

const maximumStreamBytes = 1_048_576;
const minimumTypedSecretLength = 16;
const defaultPromptTimeoutMs = 10_000;
const reportedTailBytes = 200;
const withheldTail = '"[tail withheld: it still held a run secret]"';

export interface TerminalStep {
  readonly prompt: string;
  readonly input: string;
  readonly secret: boolean;
  readonly timeoutMs?: number;
}

export interface TerminalResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly transcript: string;
}

export interface InputWait {
  readonly reached: (owned: ProcessIdentity) => boolean;
  readonly pauseMs: number;
}

const inputWaitOfTheProcess: InputWait = { reached: waitsForInput, pauseMs: 5 };

export const defaultScriptCommand = 'script';

export function utilLinuxScriptAvailable(scriptCommand: string): boolean {
  const probe = spawnSync(scriptCommand, ['--version'], { encoding: 'utf8' });
  return probe.status === 0 && probe.stdout.includes('util-linux');
}

const containsControlCharacter = (value: string): boolean =>
  [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });

export async function driveTerminal(options: {
  readonly scriptCommand: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly steps: readonly TerminalStep[];
  readonly secrets: () => readonly string[];
  readonly pagePrompt?: string;
  readonly signal: AbortSignal;
  readonly promptTimeoutMs?: number;
  readonly exitTimeoutMs?: number;
  readonly onOutput?: (terminal: string) => void;
  readonly inputWait?: InputWait;
}): Promise<TerminalResult> {
  if (options.steps.some((step) => step.secret && step.input.length < minimumTypedSecretLength)) {
    throw new Error(`typed secret input must be at least ${minimumTypedSecretLength} characters`);
  }
  if (options.steps.some((step) => containsControlCharacter(step.input))) {
    throw new Error('typed terminal input must not contain control characters');
  }
  const typedSecrets = options.steps.flatMap((step) => (step.secret ? [step.input] : []));
  const liveSecrets = (): readonly string[] => [...typedSecrets, ...options.secrets()];
  const promptTimeoutMs = options.promptTimeoutMs ?? defaultPromptTimeoutMs;
  const exitTimeoutMs = options.exitTimeoutMs ?? promptTimeoutMs;
  const shellCommand = `printf '%s\\n' "$$" >&4; exec ${posixCommand([options.command, ...options.args])} 1>&3 3>&- 4>&-`;
  const child = spawn(options.scriptCommand, ['-q', '-e', '-c', shellCommand, '/dev/null'], {
    cwd: options.cwd,
    env: { ...options.env, SHELL: '/bin/sh' },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
    detached: true,
  });
  let terminal = '';
  let terminalBytes = 0;
  const stdout: Buffer[] = [];
  let stdoutBytes = 0;
  let readFrom = 0;
  let next = 0;
  let failure: Error | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let stepEnd = 0;
  let answering = false;
  const ended = new AbortController();
  let ownedCommand: ProcessIdentity | undefined;
  let ownedCommandLeadsGroup = false;
  const stops: Promise<void>[] = [];
  let signalFailure: Error | undefined;
  let release: NodeJS.Timeout | undefined;
  let commandReport = '';
  const transcript = () => redactText(terminal, liveSecrets());
  const reportedTailOf = (text: string) => {
    const secrets = liveSecrets();
    const tail = redactText(text, secrets).slice(-reportedTailBytes);
    return holdsSecretFragment(tail, secrets) ? withheldTail : JSON.stringify(tail);
  };
  const reportedTail = () => reportedTailOf(terminal);
  const terminateOwnedCommand = () => {
    if (ownedCommand === undefined) return;
    stops.push(
      terminateOwnedProcess(ownedCommand, { group: ownedCommandLeadsGroup }, (error) => {
        signalFailure ??= error;
      }),
    );
  };
  const releaseStreams = () => {
    release = setTimeout(() => {
      for (const stream of child.stdio) stream?.destroy();
    }, terminationGraceMs);
  };
  const fail = (error: Error) => {
    const first = failure === undefined;
    failure ??= error;
    ended.abort();
    stops.push(
      terminateChild(child, (stopFailure) => {
        signalFailure ??= stopFailure;
      }),
    );
    terminateOwnedCommand();
    if (!first) return;
    if (child.exitCode !== null || child.signalCode !== null) releaseStreams();
    else child.once('exit', releaseStreams);
  };
  const missingPrompt = (ending: string) =>
    new Error(
      `terminal prompt "${options.steps[next]?.prompt ?? ''}" did not appear ${ending}; terminal ended with ${reportedTail()}`,
    );
  const stepLimit = () => {
    const step = options.steps[next];
    return step === undefined ? exitTimeoutMs : (step.timeoutMs ?? promptTimeoutMs);
  };
  const failStep = () =>
    fail(
      options.steps[next] === undefined
        ? new Error(
            `terminal command did not exit within ${exitTimeoutMs} ms of its last step; terminal ended with ${reportedTail()}`,
          )
        : missingPrompt(`within ${stepLimit()} ms`),
    );
  const armDeadline = () => {
    if (deadline !== undefined) clearTimeout(deadline);
    stepEnd = performance.now() + stepLimit();
    deadline = setTimeout(failStep, stepLimit());
  };
  const { pagePrompt, inputWait = inputWaitOfTheProcess } = options;
  const dueAnswer = () => {
    const step = options.steps[next];
    if (step === undefined) return undefined;
    const index = terminal.indexOf(step.prompt, readFrom);
    const page = pagePrompt === undefined ? -1 : terminal.indexOf(pagePrompt, readFrom);
    if (pagePrompt !== undefined && page >= 0 && (index < 0 || page < index))
      return { typed: '\r', readTo: page + pagePrompt.length, steps: 0 };
    return index < 0
      ? undefined
      : { typed: `${step.input}\r`, readTo: index + step.prompt.length, steps: 1 };
  };
  const answerPrompts = async () => {
    for (let due = dueAnswer(); due !== undefined; due = dueAnswer()) {
      clearTimeout(deadline);
      const waiting = await lookUntil(
        () => ownedCommand !== undefined && inputWait.reached(ownedCommand),
        (reached) => reached,
        { within: stepEnd - performance.now(), pause: inputWait.pauseMs, signal: ended.signal },
      );
      if (ended.signal.aborted) return;
      if (!waiting) {
        failStep();
        return;
      }
      child.stdin.write(due.typed);
      readFrom = due.readTo;
      next += due.steps;
      armDeadline();
    }
  };
  const advance = async () => {
    if (answering || ended.signal.aborted) return;
    answering = true;
    try {
      await answerPrompts();
    } catch (cause) {
      if (!ended.signal.aborted) fail(cause instanceof Error ? cause : new Error(String(cause)));
    } finally {
      answering = false;
    }
  };
  const recordTerminal = (decoder: StringDecoder) => (chunk: Buffer) => {
    terminalBytes += chunk.byteLength;
    if (terminalBytes > maximumStreamBytes) {
      fail(new Error('terminal output exceeded the byte limit'));
      return;
    }
    terminal += decoder.write(chunk);
    const observed = options.onOutput;
    if (observed !== undefined) {
      try {
        observed(terminal);
      } catch (cause) {
        fail(new Error('the terminal output observer failed', { cause }));
        return;
      }
    }
    void advance();
  };
  child.stdout.on('data', recordTerminal(new StringDecoder('utf8')));
  child.stderr.on('data', recordTerminal(new StringDecoder('utf8')));
  child.stdin.on('error', (error) =>
    fail(new Error('terminal input could not be written', { cause: error })),
  );
  const output = child.stdio[3];
  if (output !== null && output !== undefined && 'on' in output) {
    output.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maximumStreamBytes) {
        fail(new Error('terminal command stdout exceeded the byte limit'));
        return;
      }
      stdout.push(chunk);
    });
  }
  const report = child.stdio[4];
  if (report !== null && report !== undefined && 'on' in report) {
    report.on('data', (chunk: Buffer) => {
      if (commandReport.includes('\n')) return;
      commandReport += chunk.toString('utf8');
      const end = commandReport.indexOf('\n');
      if (end < 0) return;
      const line = commandReport.slice(0, end);
      if (!/^[1-9][0-9]*$/u.test(line)) return;
      const pid = Number(line);
      const stat = processStat(pid);
      if (stat === undefined || stat.parentPid !== child.pid) return;
      ownedCommand = { pid, startTime: stat.startTime };
      ownedCommandLeadsGroup = stat.processGroup === pid;
      if (failure !== undefined) terminateOwnedCommand();
    });
  }
  const onAbort = () => fail(new Error('terminal command was aborted'));
  let stopping: Disposable | undefined;
  if (options.signal.aborted) onAbort();
  else stopping = addAbortListener(options.signal, onAbort);
  armDeadline();
  try {
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', (error) =>
        reject(
          'code' in error && error.code === 'ENOENT'
            ? new Error('util-linux script is not available', { cause: error })
            : error,
        ),
      );
      child.once('close', (code) => {
        ended.abort();
        resolve(code);
      });
    });
    await Promise.all(stops);
    if (failure !== undefined) {
      throw signalFailure === undefined
        ? failure
        : new AggregateError(
            [failure, signalFailure],
            `${failure.message}; ${signalFailure.message}`,
          );
    }
    if (next < options.steps.length) {
      const printed = reportedTailOf(Buffer.concat(stdout).toString('utf8'));
      throw new Error(
        `${missingPrompt('before the command exited').message}; stdout ended with ${printed}`,
      );
    }
    return {
      status,
      stdout: Buffer.concat(stdout).toString('utf8'),
      transcript: transcript(),
    };
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    if (release !== undefined) clearTimeout(release);
    stopping?.[Symbol.dispose]();
  }
}
