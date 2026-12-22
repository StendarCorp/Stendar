import { url as debuggerAddress } from 'node:inspector';
import {
  TestRunner,
  type RunnerTestCase,
  type RunnerTestFile,
  type RunnerTestSuite,
  type SerializedConfig,
} from 'vitest';
import { ownTestProcess } from '../test-clock-option.ts';
import {
  isFromParentProcess,
  monotonicMilliseconds,
  progressRecorder,
  type TestProgress,
} from './progress.ts';

const vitestLimitField = '_currentTaskTimeout';

export default class ProgressRunner extends TestRunner {
  readonly #record: (progress: TestProgress) => void;
  readonly #runningTests = new Map<string, string>();
  #limitsEnd = 0;
  #sawLimit = false;

  constructor(config: SerializedConfig) {
    super(config);
    const progressFile = ownTestProcess();
    if (progressFile === undefined || !isFromParentProcess(progressFile)) {
      throw new Error(
        'This test process was not started by the pool in tests/test-limits/owned-forks.ts, so nothing would stop it if a test blocked it. Set test.pool to ownedForks().',
      );
    }
    this.#record = progressRecorder(progressFile);
    let vitestLimit: number | undefined;
    Object.defineProperty(this, vitestLimitField, {
      get: () => vitestLimit,
      set: (limitMilliseconds: number | undefined) => {
        vitestLimit = limitMilliseconds;
        if (limitMilliseconds === undefined) return;
        this.#sawLimit = true;
        this.#limitsEnd = Math.max(this.#limitsEnd, monotonicMilliseconds() + limitMilliseconds);
        this.#progress();
      },
    });
    this.#progress();
  }

  override onCollectStart(file: RunnerTestFile): void {
    super.onCollectStart(file);
    this.#progress();
  }

  override async onBeforeRunSuite(suite: RunnerTestSuite): Promise<void> {
    this.#progress();
    await super.onBeforeRunSuite(suite);
  }

  override onBeforeTryTask(test: RunnerTestCase): void {
    super.onBeforeTryTask(test);
    this.#runningTests.set(test.id, test.fullTestName);
    this.#progress();
  }

  override onAfterTryTask(test: RunnerTestCase): void {
    if (!this.#sawLimit && test.timeout > 0 && Number.isFinite(test.timeout)) {
      throw new Error(
        `This version of Vitest no longer tells its runner about each time limit through ${vitestLimitField}, so a healthy test with a long limit would be stopped early. Read the limits in tests/test-limits/runner.ts from where this version keeps them.`,
      );
    }
    super.onAfterTryTask(test);
  }

  onAfterRetryTask(test: RunnerTestCase): void {
    this.#runningTests.delete(test.id);
    this.#progress();
  }

  override async onAfterRunSuite(suite: RunnerTestSuite): Promise<void> {
    this.#progress();
    await super.onAfterRunSuite(suite);
  }

  #progress(): void {
    this.#record({
      at: monotonicMilliseconds(),
      limitsEnd: this.#limitsEnd,
      tests: [...this.#runningTests.values()],
      debugged: debuggerAddress() !== undefined,
    });
  }
}
