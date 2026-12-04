import type { TestContext } from 'vitest';

export const trackTestPhases = <const Phase extends string>(
  context: Pick<TestContext, 'onTestFailed' | 'signal'>,
  phases: readonly Phase[],
  now: () => number = () => performance.now(),
  write: (message: string) => void = (message) => {
    process.stderr.write(`${message}\n`);
  },
): ((phase: Phase) => void) => {
  let previousMark = now();
  const durations = new Map<Phase, number>();

  context.onTestFailed(() => {
    const summary = phases.map((phase) => {
      const duration = durations.get(phase);
      return `${phase}=${duration === undefined ? 'not reached' : `${Math.round(duration)}ms`}`;
    });
    write(`Test phase durations [${summary.join(', ')}]`);
  });

  return (phase) => {
    if (context.signal.aborted || durations.has(phase)) return;
    const reached = now();
    durations.set(phase, reached - previousMark);
    previousMark = reached;
  };
};
