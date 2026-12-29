import { addAbortListener } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

import { reportCause } from './failure-detail.js';
import { holdsSecretFragment, redactText } from './evidence-redaction.js';
import { posixCommand } from '@stendar/control/contracts/shell-words';
import { processStat } from '@stendar/control/resources/process-signal';

import { waitingOrGone, type ProcessIdentity } from './process-ownership.js';
import {
  phaseChildren,
  terminateChild,
  terminateOwnedProcess,
  terminationGraceMs,
} from './product-command.js';

const maximumStreamBytes = 1_048_576;
const minimumTypedSecretLength = 16;
const defaultPromptTimeoutMs = 10_000;
const waitingRecheckMs = 5;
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

const earlyExits = new WeakMap<Error, TerminalResult>();

export function terminalExitBeforePrompt(error: unknown) {
  return error instanceof Error && error.cause instanceof Error
    ? earlyExits.get(error.cause)
    : undefined;
}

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
  const phase = phaseChildren.getStore();
  const signal = phase ? AbortSignal.any([options.signal, phase.signal]) : options.signal;
  signal.throwIfAborted();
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
  let ownedCommand: ProcessIdentity | undefined;
  let ownedCommandLeadsGroup = false;
  const stops: Promise<void>[] = [];
  let signalFailure: Error | undefined;
  let release: NodeJS.Timeout | undefined;
  let recheck: NodeJS.Timeout | undefined;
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
  const armDeadline = () => {
    if (deadline !== undefined) clearTimeout(deadline);
    const step = options.steps[next];
    const waiting = step === undefined ? exitTimeoutMs : (step.timeoutMs ?? promptTimeoutMs);
    deadline = setTimeout(
      () =>
        fail(
          step === undefined
            ? new Error(
                `terminal command did not exit within ${exitTimeoutMs} ms of its last step; terminal ended with ${reportedTail()}`,
              )
            : missingPrompt(`within ${waiting} ms`),
        ),
      waiting,
    );
  };
  const { pagePrompt } = options;
  const advance = () => {
    if (failure !== undefined) return;
    for (let step = options.steps[next]; step !== undefined; step = options.steps[next]) {
      const index = terminal.indexOf(step.prompt, readFrom);
      const page = pagePrompt === undefined ? -1 : terminal.indexOf(pagePrompt, readFrom);
      const paging = pagePrompt !== undefined && page >= 0 && (index < 0 || page < index);
      if (!paging && index < 0) return;
      if (ownedCommand === undefined || !waitingOrGone(ownedCommand)) {
        recheck ??= setTimeout(() => {
          recheck = undefined;
          advance();
        }, waitingRecheckMs);
        return;
      }
      if (paging) {
        readFrom = page + pagePrompt.length;
        child.stdin.write('\r');
        armDeadline();
        continue;
      }
      readFrom = index + step.prompt.length;
      child.stdin.write(`${step.input}\r`);
      next += 1;
      armDeadline();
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
    advance();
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
  const finished = Promise.withResolvers<void>();
  phase?.children.add({
    close: async () => {
      await finished.promise;
      await Promise.all(stops);
      if (signalFailure)
        throw new Error('Terminal group cleanup was not confirmed', { cause: signalFailure });
    },
    pids: () => [child.pid, ownedCommand?.pid],
  });
  if (signal.aborted) onAbort();
  else stopping = addAbortListener(signal, onAbort);
  armDeadline();
  let status: number | null | undefined;
  try {
    status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', (error) =>
        reject(
          'code' in error && error.code === 'ENOENT'
            ? new Error('util-linux script is not available', { cause: error })
            : error,
        ),
      );
      child.once('close', (code) => resolve(code));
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
    const result = {
      status,
      stdout: Buffer.concat(stdout).toString('utf8'),
      transcript: transcript(),
    };
    if (next < options.steps.length) {
      const printed = reportedTailOf(result.stdout);
      const error = new Error(
        `${missingPrompt('before the command exited').message}; stdout ended with ${printed}`,
      );
      if (next === 0 && status !== null && status !== 0) earlyExits.set(error, result);
      throw error;
    }
    return result;
  } catch (cause) {
    if (status === undefined || !(cause instanceof Error)) throw cause;
    const outcome = status === null ? 'ended without an exit code' : 'exited ' + String(status);
    throw reportCause(
      cause,
      'Terminal command ' + outcome + '. The terminal interaction failed',
      status,
    );
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    if (release !== undefined) clearTimeout(release);
    if (recheck !== undefined) clearTimeout(recheck);
    stopping?.[Symbol.dispose]();
    finished.resolve();
  }
}
