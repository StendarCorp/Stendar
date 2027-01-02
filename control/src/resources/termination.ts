import { Effect } from 'effect';

const exitStatus = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
} as const;

export const cleanupLimitMilliseconds = 5_000;

export type TerminationSignal = keyof typeof exitStatus;

export interface TerminationHold {
  readonly release: (exitCode?: number) => void;
}

export type ChangeState = 'unanswered' | 'answered';

export interface StateChange {
  readonly abandoned: (state: ChangeState) => void;
}

export interface SentStateChange {
  readonly answered: () => void;
}

export interface CleanupLimit {
  readonly longerCleanupMilliseconds?: number;
}

interface Hold {
  readonly stop: (signal: TerminationSignal) => void;
  readonly limit: number;
}

interface Scope {
  readonly changes: Set<StateChange>;
}

const holds = new Set<Hold>();
const scopes = new Set<Scope>();
const stopFailures: unknown[] = [];
const answered = new WeakSet<StateChange>();
const cutOffReports = new Set<() => void>();
let received: TerminationSignal | undefined;
let installed = false;
let exiting = false;
let deadline: NodeJS.Timeout | undefined;

const committed = (): Scope[] => [...scopes].filter((scope) => scope.changes.size > 0);

const sentChanges = (): StateChange[] => [
  ...new Set(committed().flatMap((scope) => [...scope.changes])),
];

const unanswered = (): StateChange[] => sentChanges().filter((change) => !answered.has(change));

const exitProcess = (exitCode: number): void => {
  process.exit(exitCode);
};

export const endAtOnce = (exitCode: number): void => {
  try {
    process.execve?.('/bin/sh', ['sh', '-c', `exit ${String(exitCode)}`], {});
  } finally {
    exitProcess(exitCode);
  }
};

let end = exitProcess;

export const outputDrainLimitMilliseconds = 2_000;

const drained = (stream: NodeJS.WriteStream): Promise<void> =>
  stream.writableLength === 0
    ? Promise.resolve()
    : new Promise((resolve) => {
        stream.write('', () => resolve());
      });

const exitAfterOutput = (exitCode: number): void => {
  if (exiting) return;
  exiting = true;
  clearTimeout(deadline);
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    clearTimeout(limit);
    if (stopFailures.length === 0) {
      end(exitCode);
      return;
    }
    const failure = new AggregateError(stopFailures, `stopping on ${String(received)} failed`);
    process.nextTick(() => {
      throw failure;
    });
  };
  const limit = setTimeout(finish, outputDrainLimitMilliseconds);
  setImmediate(() => {
    void Promise.all([drained(process.stdout), drained(process.stderr)]).then(finish);
  });
};

const abandon = (signal: TerminationSignal): void => {
  if (exiting) return;
  for (const report of cutOffReports) report();
  for (const change of sentChanges())
    change.abandoned(answered.has(change) ? 'answered' : 'unanswered');
  exitAfterOutput(exitStatus[signal]);
};

export const reportOnCutOff = (report: () => void): (() => void) => {
  cutOffReports.add(report);
  return () => {
    cutOffReports.delete(report);
  };
};

export const waitingText = (signal: TerminationSignal): string =>
  `Stopping on ${signal} once the daemon answers the change this command sent. Send the signal again to stop now.`;

const terminate = (signal: TerminationSignal): void => {
  if (received !== undefined) {
    if (unanswered().length > 0) abandon(received);
    return;
  }
  received = signal;
  const limit = Math.max(cleanupLimitMilliseconds, ...[...holds].map((hold) => hold.limit));
  deadline = setTimeout(() => abandon(signal), limit);
  for (const hold of [...holds].toReversed()) {
    try {
      hold.stop(signal);
    } catch (cause) {
      stopFailures.push(cause);
    }
  }
  if (unanswered().length > 0) process.stderr.write(`${waitingText(signal)}\n`);
};

export class TerminationReceived extends Error {
  public readonly signal: TerminationSignal;
  public readonly exitCode: number;

  public constructor(signal: TerminationSignal) {
    super(`Stopped on ${signal}`);
    this.name = 'TerminationReceived';
    this.signal = signal;
    this.exitCode = exitStatus[signal];
  }
}

export const receivedSignal = (): TerminationSignal | undefined => received;

const throwIfTerminated = (): void => {
  if (received !== undefined) throw new TerminationReceived(received);
};

export class UnscopedStateChange extends Error {
  public constructor() {
    super('a state change began outside exitingOnTermination, so a signal would cut it off');
    this.name = 'UnscopedStateChange';
  }
}

export const beginStateChange = (change: StateChange): SentStateChange => {
  throwIfTerminated();
  if (scopes.size === 0) throw new UnscopedStateChange();
  answered.delete(change);
  for (const scope of scopes) scope.changes.add(change);
  return {
    answered: () => {
      answered.add(change);
    },
  };
};

const isTerminationSignal = (name: string): name is TerminationSignal => name in exitStatus;

const listeners = new Map(
  Object.keys(exitStatus)
    .filter(isTerminationSignal)
    .map((signal) => [signal, () => terminate(signal)] as const),
);

const install = (): void => {
  if (installed) return;
  installed = true;
  for (const [signal, listener] of listeners) process.on(signal, listener);
};

const uninstall = (): void => {
  if (!installed) return;
  installed = false;
  for (const [signal, listener] of listeners) process.off(signal, listener);
};

export const holdTermination = (
  stop: (signal: TerminationSignal) => void,
  options: CleanupLimit = {},
): TerminationHold => {
  const hold: Hold = { stop, limit: options.longerCleanupMilliseconds ?? cleanupLimitMilliseconds };
  holds.add(hold);
  install();
  let released = false;
  return {
    release: (exitCode) => {
      if (released) return;
      released = true;
      holds.delete(hold);
      if (received === undefined) {
        if (holds.size === 0) uninstall();
        return;
      }
      if (holds.size === 0) exitAfterOutput(exitCode ?? exitStatus[received]);
    },
  };
};

export const unsettledRunStatus = 13;

export const unsettledRunText =
  'the work this process entry started never settled and nothing kept the event loop running, so it stops unfinished';

const reportingAnUnsettledRun = (): (() => void) => {
  let reported = false;
  const report = (): void => {
    if (reported) return;
    reported = true;
    process.stderr.write(`${unsettledRunText}\n`);
    process.exitCode = unsettledRunStatus;
  };
  process.on('beforeExit', report);
  return () => {
    process.off('beforeExit', report);
  };
};

export const runUntilTermination = async (
  run: (signal: AbortSignal) => Promise<number>,
  options: CleanupLimit & { readonly end?: typeof endAtOnce } = {},
): Promise<never> => {
  end = options.end ?? end;
  const controller = new AbortController();
  const hold = holdTermination(() => {
    controller.abort();
  }, options);
  const settled = reportingAnUnsettledRun();
  let exitCode = 1;
  try {
    exitCode = await run(controller.signal);
  } finally {
    settled();
    hold.release(exitCode);
  }
  exitAfterOutput(exitCode);
  return new Promise<never>(() => undefined);
};

export const exitingOnTermination = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const scope: Scope = { changes: new Set() };
      scopes.add(scope);
      let notify: ((signal: TerminationSignal) => void) | undefined;
      const hold = holdTermination((signal) => {
        if (scope.changes.size === 0) notify?.(signal);
      });
      const terminated = Effect.callback<TerminationSignal>((resume) => {
        if (received !== undefined && scope.changes.size === 0 && committed().length > 0) {
          resume(Effect.succeed(received));
          return;
        }
        notify = (signal) => {
          resume(Effect.succeed(signal));
        };
        return Effect.sync(() => {
          notify = undefined;
        });
      });
      return { scope, hold, terminated };
    }),
    ({ hold, terminated }) =>
      Effect.raceFirst(
        Effect.map(effect, (value) => ({ kind: 'settled' as const, value })),
        Effect.map(terminated, (signal) => ({ kind: 'terminated' as const, signal })),
      ).pipe(
        Effect.flatMap((outcome) => {
          if (outcome.kind === 'settled') return Effect.succeed(outcome.value);
          if (committed().length > 0) return Effect.die(new TerminationReceived(outcome.signal));
          return Effect.andThen(
            Effect.sync(() => {
              hold.release();
            }),
            Effect.never,
          );
        }),
      ),
    ({ scope, hold }) =>
      Effect.sync(() => {
        scopes.delete(scope);
        hold.release();
      }),
  );
