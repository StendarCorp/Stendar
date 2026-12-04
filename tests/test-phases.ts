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
  const record = (phase: Phase, duration: () => number): void => {
    if (context.signal.aborted || durations.has(phase)) return;
    durations.set(phase, duration());
  };

  context.onTestFailed(() => {
    const summary = phases.map((phase) => {
      const duration = durations.get(phase);
      return `${phase}=${duration === undefined ? 'not reached' : `${Math.round(duration)}ms`}`;
    });
    write(`Test phase durations [${summary.join(', ')}]`);
  });

  return {
    mark: (phase: Phase) =>
      record(phase, () => {
        const reached = now();
        const duration = reached - previousMark;
        previousMark = reached;
        return duration;
      }),
    readDurations: ({ phases, output }: { phases: readonly Phase[]; output: string }) => {
      for (const match of output.matchAll(/^test-phase: ([^=\r\n]+)=([0-9]+)\r?$/gmu)) {
        const phase = phases.find((phase) => phase === match[1]);
        const duration = Number(match[2]);
        if (phase !== undefined && Number.isSafeInteger(duration)) {
          record(phase, () => duration);
        }
      }
    },
  };
};
