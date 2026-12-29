import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener, once } from 'node:events';
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

import { stopChild, stopProcess } from '@stendar/control/resources/process-signal';

import { reportedFailure } from './failure-detail.js';
import type { ProcessIdentity } from './process-ownership.js';

export interface PhaseChild {
  readonly close: () => Promise<void | { readonly evidenceError: Error }>;
  readonly pids: () => readonly (number | undefined)[];
}

export const phaseChildren = new AsyncLocalStorage<{
  readonly signal: AbortSignal;
  readonly children: Set<PhaseChild>;
  readonly unconfirmedCleanup: (failure: Error) => void;
}>();

export const terminationGraceMs = 2_000;

export function manageMcpChild(child: ChildProcessWithoutNullStreams, transport: 'stdio' | 'http') {
  const phase = phaseChildren.getStore();
  const closed = Promise.withResolvers<Error | undefined>();
  let timeout: NodeJS.Timeout | undefined;
  const running = () =>
    child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  const boundClosure = () => {
    timeout ??= setTimeout(() => {
      const status =
        child.exitCode === null ? 'ended without an exit code' : 'exited ' + String(child.exitCode);
      const reason = running() ? 'could not confirm process exit' : status;
      const failure = reportedFailure(
        `stendar-mcp-${transport} ${reason}. The verifier could not confirm MCP stream closure`,
      );
      phase?.unconfirmedCleanup(failure);
      child.unref();
      for (const stream of child.stdio) stream?.destroy();
      closed.resolve(failure);
    }, terminationGraceMs);
  };
  child.once('exit', boundClosure);
  child.once('close', () => {
    clearTimeout(timeout);
    closed.resolve(undefined);
  });
  const waitForClose = () =>
    Promise.race([
      closed.promise,
      new Promise<void>((resolve) => {
        setTimeout(resolve, terminationGraceMs).unref();
      }),
    ]);
  const shutdown = async () => {
    if (running() && transport === 'stdio') {
      child.stdin.end();
      await waitForClose();
    }
    if (running()) {
      child.kill('SIGTERM');
      await waitForClose();
    }
    if (running()) {
      child.kill('SIGKILL');
      boundClosure();
    }
    const failure = await closed.promise;
    if (failure && !phase) throw failure;
  };
  let stopping: Promise<void> | undefined;
  return { closed: closed.promise, stop: () => (stopping ??= shutdown()) };
}

const stoppingChildren = new WeakSet<ChildProcess>();

export function terminateChild(
  child: ChildProcess,
  onFailure: (error: Error) => void,
): Promise<void> {
  if (stoppingChildren.has(child)) return Promise.resolve();
  stoppingChildren.add(child);
  return stopChild(child, { group: true, graceMilliseconds: terminationGraceMs }).then(
    () => undefined,
    (error: unknown) => {
      onFailure(new Error(`child ${String(child.pid)} could not be stopped`, { cause: error }));
    },
  );
}

const stoppingOwned = new WeakSet<ProcessIdentity>();

export function terminateOwnedProcess(
  owned: ProcessIdentity,
  options: { readonly group: boolean },
  onSignalFailure: (error: Error) => void,
): Promise<void> {
  if (stoppingOwned.has(owned)) return Promise.resolve();
  stoppingOwned.add(owned);
  return stopProcess(owned, { group: options.group, graceMilliseconds: terminationGraceMs }).then(
    (stopped) => {
      if (!stopped)
        onSignalFailure(new Error(`owned process ${owned.pid} still runs after SIGKILL`));
    },
    (error: unknown) => {
      onSignalFailure(
        new Error(`owned process ${owned.pid} could not be stopped`, { cause: error }),
      );
    },
  );
}

const maximumStdoutBytes = 1_048_576;
export const commandOutputLimitDetail = 'product command output exceeded the byte limit';
const unreadInputClosureCodes: ReadonlySet<string> = new Set(['EPIPE', 'ECONNRESET']);

type InputChannel = 'stdin' | 'descriptor 3';

function commandClosedInputUnread(error: NodeJS.ErrnoException): boolean {
  return error.code !== undefined && unreadInputClosureCodes.has(error.code);
}

export interface ProductCommandResult {
  readonly timedOut?: true;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly descriptor: string;
}

export type CommandOutput = Pick<ProductCommandResult, 'status' | 'stdout' | 'stderr'>;

export type ProductCommandDescriptor =
  | { readonly kind: 'output' }
  | { readonly kind: 'input'; readonly content: string };

export async function runProductCommand(options: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly input?: string | undefined;
  readonly descriptor?: ProductCommandDescriptor;
  readonly onStdout?: (text: string) => void;
  readonly onClose?: (status: number | null, stdout: string | undefined) => void;
  readonly signal: AbortSignal;
  readonly cleanupSignal?: AbortSignal;
  readonly onUnfinished?: (pid: number | undefined, overflow: boolean) => void;
  readonly timeoutMs?: number | undefined;
}): Promise<ProductCommandResult> {
  options.cleanupSignal?.throwIfAborted();
  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe', options.descriptor === undefined ? 'ignore' : 'pipe'],
    detached: true,
  });
  await once(child, 'spawn');
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const descriptor: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let descriptorBytes = 0;
  let overflow = false;
  const closed = Promise.withResolvers<number | null>();
  child.once('error', closed.reject);
  child.once('close', closed.resolve);
  const failed = Promise.withResolvers<never>();
  let stop: Promise<void> | undefined;
  const terminate = () => {
    stop ??= terminateChild(child, failed.reject);
  };
  const expired = () => failed.reject(new Error('command cleanup deadline expired'));
  let streamDeadline: NodeJS.Timeout | undefined;
  const boundStreams = () => {
    streamDeadline = setTimeout(() => {
      terminate();
      void stop?.then(expired);
    }, terminationGraceMs);
  };
  child.once('exit', boundStreams);
  using _deadline =
    options.cleanupSignal === undefined
      ? undefined
      : addAbortListener(options.cleanupSignal, expired);
  if (options.cleanupSignal?.aborted === true) expired();
  let inputFailure:
    | { readonly channel: InputChannel; readonly error: NodeJS.ErrnoException }
    | undefined;
  const watchInput = (channel: InputChannel, stream: Readable | Writable | null | undefined) => {
    stream?.on('error', (error: NodeJS.ErrnoException) => {
      if (commandClosedInputUnread(error)) return;
      inputFailure ??= { channel, error };
      terminate();
    });
  };
  watchInput('stdin', child.stdin);
  if (options.descriptor?.kind === 'input') watchInput('descriptor 3', child.stdio[3]);
  child.stdout!.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.byteLength;
    if (stdoutBytes > maximumStdoutBytes) {
      overflow = true;
      terminate();
      return;
    }
    stdout.push(chunk);
    options.onStdout?.(chunk.toString('utf8'));
  });
  child.stderr!.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.byteLength;
    if (stderrBytes > maximumStdoutBytes) {
      overflow = true;
      terminate();
      return;
    }
    stderr.push(chunk);
  });
  const descriptorStream = child.stdio[3];
  if (
    options.descriptor?.kind === 'output' &&
    descriptorStream !== undefined &&
    descriptorStream !== null &&
    'on' in descriptorStream
  ) {
    descriptorStream.on('data', (chunk: Buffer) => {
      descriptorBytes += chunk.byteLength;
      if (descriptorBytes > maximumStdoutBytes) {
        overflow = true;
        terminate();
        return;
      }
      descriptor.push(chunk);
    });
  }
  if (
    options.descriptor?.kind === 'input' &&
    descriptorStream !== undefined &&
    descriptorStream !== null &&
    'end' in descriptorStream
  ) {
    descriptorStream.end(options.descriptor.content);
  }
  const onAbort = () => terminate();
  let timedOut = false;
  const timeout =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          terminate();
        }, options.timeoutMs);
  let stopping: Disposable | undefined;
  if (options.signal.aborted) onAbort();
  else stopping = addAbortListener(options.signal, onAbort);
  if (options.input !== undefined) child.stdin!.end(options.input);
  else child.stdin!.end();
  let status: number | null | undefined;
  let output: string;
  const completeStdout = () =>
    child.stdout?.readableEnded === true &&
    !child.stdout.errored &&
    stdoutBytes <= maximumStdoutBytes;
  try {
    status = await Promise.race([closed.promise, failed.promise]);
    output = Buffer.concat(stdout).toString('utf8');
    options.onClose?.(status, completeStdout() ? output : undefined);
    if (stop) await Promise.race([failed.promise, stop]);
  } catch (cause) {
    const exited = status !== undefined || child.exitCode !== null || child.signalCode !== null;
    if (status === undefined && exited) {
      options.onClose?.(
        child.exitCode,
        completeStdout() ? Buffer.concat(stdout).toString('utf8') : undefined,
      );
    }
    child.unref();
    for (const stream of child.stdio) stream?.destroy();
    options.onUnfinished?.(exited ? undefined : child.pid, overflow);
    throw new Error('The command cleanup could not be confirmed', { cause });
  } finally {
    stopping?.[Symbol.dispose]();
    if (timeout !== undefined) clearTimeout(timeout);
    child.off('exit', boundStreams);
    clearTimeout(streamDeadline);
  }
  if (overflow) {
    throw new Error(commandOutputLimitDetail);
  }
  if (inputFailure !== undefined) {
    throw new Error(
      `product command ${inputFailure.channel} input failed: ${inputFailure.error.message}`,
      { cause: inputFailure.error },
    );
  }
  return {
    ...(timedOut ? { timedOut: true as const } : {}),
    status,
    stdout: output,
    stderr: Buffer.concat(stderr).toString('utf8'),
    descriptor: Buffer.concat(descriptor).toString('utf8'),
  };
}
