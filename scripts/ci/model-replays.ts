import type { TestRun } from './test-runs.ts';

export interface ShownRun {
  readonly test: string;
  readonly passed: number;
  readonly problem: string | null;
}

export function shownRun(test: string, { status, entries }: TestRun): ShownRun {
  const own = entries.filter(({ file }) => file === test);
  const other = own.find(({ outcome }) => outcome !== 'passed');
  const passed = own.filter(({ outcome }) => outcome === 'passed').length;
  const problemIn = () => {
    if (other !== undefined)
      return `${other.test ?? 'the file'}: ${other.message ?? other.outcome}`;
    if (passed === 0) return 'no test in it ran';
    if (status === null) return 'its tests passed, but Vitest was stopped before it ended';
    return status === 0 ? null : `its tests passed, but Vitest exited ${status}`;
  };
  return { test, passed, problem: problemIn() };
}
