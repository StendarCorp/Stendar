import { type ChildProcess, fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { isolatedChildEnvironment } from '../../../../tests/isolated-home.ts';
import type { PathPlaceholder } from '../../src/logger.ts';
import type { MeterKind, WorkMeasures } from './work-measures.ts';
import type { WorkRequest, WorkResponse } from './work-meter-process.ts';

export interface WorkMeter {
  readonly ready: Promise<void>;
  readonly measure: (text: string, budget?: Partial<WorkMeasures>) => Promise<WorkMeasures>;
  readonly close: () => Promise<void>;
  readonly runningChildren: () => readonly number[];
}

interface MeterChild {
  readonly process: ChildProcess;
  readonly events: EventEmitter;
  readonly stopReason: () => string | undefined;
  readonly stopped: Promise<void>;
  readonly ready: Promise<void>;
}

const UNOPTIMIZED = ['--no-turbofan', '--no-maglev'];

const nextMessage = async (child: MeterChild): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const already = child.stopReason();
    if (already !== undefined) {
      reject(new Error(already));
      return;
    }
    const onMessage = (message: unknown): void => {
      child.events.off('stopped', onStopped);
      resolve(message);
    };
    const onStopped = (reason: string): void => {
      child.process.off('message', onMessage);
      reject(new Error(reason));
    };
    child.process.once('message', onMessage);
    child.events.once('stopped', onStopped);
  });

const sendTo = async (child: MeterChild, message: WorkRequest): Promise<void> =>
  new Promise((resolve, reject) => {
    if (!child.process.connected) {
      reject(new Error(child.stopReason() ?? 'the work meter has no open message channel'));
      return;
    }
    child.process.send(message, (error) => {
      if (error === null) resolve();
      else reject(error);
    });
  });

const startChild = (
  entry: URL,
  args: readonly string[],
  execArgv: readonly string[],
): MeterChild => {
  const process = fork(fileURLToPath(entry), [...args], {
    env: { ...isolatedChildEnvironment() },
    execArgv: [...execArgv],
    serialization: 'advanced',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const events = new EventEmitter();
  let reason: string | undefined;
  const stopped = new Promise<void>((resolve) => {
    const stop = (why: string): void => {
      if (reason !== undefined) return;
      reason = why;
      events.emit('stopped', why);
      resolve();
    };
    process.once('exit', (code, signal) => {
      stop(`the work meter stopped (exit code ${code}, signal ${signal})`);
    });
    process.on('error', (error) => {
      if (process.pid === undefined) stop(`the work meter did not start: ${error.message}`);
    });
  });
  const child = {
    process,
    events,
    stopReason: () => reason,
    stopped,
  };
  const ready = nextMessage({ ...child, ready: stopped }).then((message) => {
    if (typeof message !== 'object' || message === null || !('ready' in message)) {
      throw new Error('the work meter sent something other than readiness first');
    }
  });
  ready.catch(() => undefined);
  return { ...child, ready };
};

export const openWorkMeter = (
  entry: URL,
  args: readonly string[] = [],
  execArgv: readonly string[] = [],
): WorkMeter => {
  const children = new Set<MeterChild>();
  let closing: Promise<void> | undefined;
  const start = (): MeterChild => {
    const child = startChild(entry, args, execArgv);
    children.add(child);
    void child.stopped.then(() => children.delete(child));
    return child;
  };
  let current = start();
  let busy = false;
  const measure = async (
    text: string,
    budget: Partial<WorkMeasures> = {},
  ): Promise<WorkMeasures> => {
    if (closing !== undefined) throw new Error('the work meter is closed');
    if (busy) {
      current.process.kill();
      current = start();
    }
    const child = current;
    busy = true;
    try {
      await child.ready;
      if (closing !== undefined) throw new Error('the work meter is closed');
      const [response] = await Promise.all([
        nextMessage(child),
        sendTo(child, { text, budget }).catch(async (error: unknown) => {
          child.process.kill();
          await child.stopped;
          throw new Error(child.stopReason() ?? String(error));
        }),
      ]);
      const answer = response as WorkResponse;
      if ('failure' in answer) throw new Error(answer.failure);
      return answer.measures;
    } finally {
      if (child === current) busy = false;
    }
  };
  const close = async (): Promise<void> => {
    closing ??= (async () => {
      const running = [...children];
      for (const child of running) child.process.kill();
      await Promise.all(running.map(async (child) => child.stopped));
    })();
    return closing;
  };
  const runningChildren = (): readonly number[] =>
    [...children].flatMap(({ process }) => (process.pid === undefined ? [] : [process.pid]));
  return { ready: current.ready, measure, close, runningChildren };
};

export const openSanitizerWorkMeter = (kind: MeterKind): WorkMeter =>
  openWorkMeter(
    new URL('work-meter-process.ts', import.meta.url),
    [kind],
    kind === 'source' ? UNOPTIMIZED : [],
  );

export const openLogRedactorWorkMeter = (directories: readonly PathPlaceholder[]): WorkMeter =>
  openWorkMeter(new URL('work-meter-process.ts', import.meta.url), [
    'matcher',
    JSON.stringify(directories),
  ]);
