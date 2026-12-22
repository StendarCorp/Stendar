import { addAbortListener } from 'node:events';
import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

import {
  startChildGroup,
  stopChildGroup,
  stopProcess,
  type ChildGroup,
  type GroupMark,
} from '@stendar/control/resources/process-signal';

import type { ProcessIdentity } from './process-ownership.js';

export const terminationGraceMs = 2_000;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const notStopped = (group: ChildGroup, error: unknown): Error =>
  new Error(`child ${String(group.child.pid)} could not be stopped: ${messageOf(error)}`, {
    cause: error,
  });

const stoppingGroups = new WeakSet<ChildGroup>();

export function terminateGroup(
  group: ChildGroup,
  onFailure: (error: Error) => void,
): Promise<void> {
  if (stoppingGroups.has(group)) return Promise.resolve();
  stoppingGroups.add(group);
  return stopChildGroup(group, { graceMilliseconds: terminationGraceMs }).then(
    () => undefined,
    (error: unknown) => {
      onFailure(notStopped(group, error));
    },
  );
}

const stoppingOwned = new WeakSet<ProcessIdentity>();

export function terminateOwnedProcess(
  owned: ProcessIdentity,
  group: GroupMark | undefined,
  onSignalFailure: (error: Error) => void,
): Promise<void> {
  if (stoppingOwned.has(owned)) return Promise.resolve();
  stoppingOwned.add(owned);
  return stopProcess(owned, {
    ...(group === undefined ? {} : { group }),
    graceMilliseconds: terminationGraceMs,
  }).then(
    (stopped) => {
      if (!stopped)
        onSignalFailure(new Error(`owned process ${owned.pid} still runs after SIGKILL`));
    },
    (error: unknown) => {
      onSignalFailure(
        new Error(`owned process ${owned.pid} could not be stopped: ${messageOf(error)}`, {
          cause: error,
        }),
      );
    },
  );
}

const maximumStdoutBytes = 1_048_576;
const unreadInputClosureCodes: ReadonlySet<string> = new Set(['EPIPE', 'ECONNRESET']);

type InputChannel = 'stdin' | 'descriptor 3';

function commandClosedInputUnread(error: NodeJS.ErrnoException): boolean {
  return error.code !== undefined && unreadInputClosureCodes.has(error.code);
}

export interface ProductCommandResult {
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
  readonly signal: AbortSignal;
  readonly timeoutMs?: number | undefined;
}): Promise<ProductCommandResult> {
  const group = startChildGroup((mark) =>
    spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: { ...options.env, ...mark },
      stdio: ['pipe', 'pipe', 'pipe', options.descriptor === undefined ? 'ignore' : 'pipe'],
      detached: true,
    }),
  );
  const { child } = group;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const descriptor: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let descriptorBytes = 0;
  const failures: Error[] = [];
  const abandoned = Promise.withResolvers<never>();
  const abandon = (error: Error) => {
    for (const stream of child.stdio) stream?.destroy();
    abandoned.reject(error);
  };
  let stop: Promise<void> | undefined;
  let drain: NodeJS.Timeout | undefined;
  const terminate = (reason: Error) => {
    stop ??= stopChildGroup(group, { graceMilliseconds: terminationGraceMs }).then(
      () => {
        drain = setTimeout(() => {
          abandon(
            new Error(
              `${reason.message}; the command stopped, but a process outside its group kept its output open for another ${terminationGraceMs} ms and was left running`,
              { cause: reason },
            ),
          );
        }, terminationGraceMs);
      },
      (error: unknown) => {
        const refusal = notStopped(group, error);
        abandon(new AggregateError([reason, refusal], `${reason.message}; ${refusal.message}`));
      },
    );
  };
  const fail = (error: Error) => {
    failures.push(error);
    terminate(error);
  };
  const exceeded = () => fail(new Error('product command output exceeded the byte limit'));
  const watchInput = (channel: InputChannel, stream: Readable | Writable | null | undefined) => {
    stream?.on('error', (error: NodeJS.ErrnoException) => {
      if (commandClosedInputUnread(error)) return;
      fail(
        new Error(`product command ${channel} input failed: ${error.message}`, { cause: error }),
      );
    });
  };
  watchInput('stdin', child.stdin);
  if (options.descriptor?.kind === 'input') watchInput('descriptor 3', child.stdio[3]);
  child.stdout!.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.byteLength;
    if (stdoutBytes > maximumStdoutBytes) {
      exceeded();
      return;
    }
    stdout.push(chunk);
    options.onStdout?.(chunk.toString('utf8'));
  });
  child.stderr!.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.byteLength;
    if (stderrBytes > maximumStdoutBytes) {
      exceeded();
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
        exceeded();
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
  const onAbort = () => terminate(new Error('product command was aborted'));
  const { timeoutMs } = options;
  const timeout =
    timeoutMs === undefined
      ? undefined
      : setTimeout(
          () => terminate(new Error(`product command did not finish within ${timeoutMs} ms`)),
          timeoutMs,
        );
  let stopping: Disposable | undefined;
  if (options.signal.aborted) onAbort();
  else stopping = addAbortListener(options.signal, onAbort);
  if (options.input !== undefined) child.stdin!.end(options.input);
  else child.stdin!.end();
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });
  let status: number | null;
  try {
    status = await Promise.race([closed, abandoned.promise]);
    await Promise.race([stop, abandoned.promise]);
  } finally {
    stopping?.[Symbol.dispose]();
    clearTimeout(timeout);
    clearTimeout(drain);
  }
  if (failures[0] !== undefined) throw failures[0];
  return {
    status,
    stdout: Buffer.concat(stdout).toString('utf8'),
    stderr: Buffer.concat(stderr).toString('utf8'),
    descriptor: Buffer.concat(descriptor).toString('utf8'),
  };
}
