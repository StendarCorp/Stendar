import type { TestContext } from 'vitest';

export const trackTestPhases = <const Phase extends string>(
  context: Pick<TestContext, 'onTestFailed' | 'signal'>,
  phases: readonly Phase[],
  now: () => number = () => performance.now(),
  write: (message: string) => void = (message) => {
    process.stderr.write(`${message}\n`);
  },
) => {
  let previousMark = now();
  const durations = new Map<Phase, number>();

  context.onTestFailed(() => {
    const summary = phases.map((phase) => {
      const duration = durations.get(phase);
      return `${phase}=${duration === undefined ? 'not reached' : `${Math.round(duration)}ms`}`;
    });
    write(`Test phase durations [${summary.join(', ')}]`);
  });

  return {
    mark: (phase: Phase) => {
      if (context.signal.aborted || durations.has(phase)) return;
      const reached = now();
      durations.set(phase, reached - previousMark);
      previousMark = reached;
    },
    readDurations: ({ phases, output }: { phases: readonly Phase[]; output: string }) => {
      for (const match of output.matchAll(/^test-phase: ([^=\r\n]+)=([0-9]+)\r?$/gmu)) {
        const phase = phases.find((phase) => phase === match[1]);
        const duration = Number(match[2]);
        if (phase !== undefined && !durations.has(phase) && Number.isSafeInteger(duration)) {
          durations.set(phase, duration);
        }
      }
    },
  };
};
