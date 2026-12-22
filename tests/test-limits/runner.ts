import { renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  inject,
  TestRunner,
  type RunnerTestCase,
  type RunnerTestFile,
  type RunnerTestSuite,
  type SerializedConfig,
} from 'vitest';
import { recordProcess } from '../../control/src/resources/process-signal.ts';
import { testProcessVariable } from '../test-clock-option.ts';
import { monotonicMilliseconds, type TestLimitRecord } from './record.ts';
import { RunningLimits } from './running-limits.ts';

const vitestLimitField = '_currentTaskTimeout';

const files = { write: writeFileSync, rename: renameSync };

interface LimitCounts {
  readonly begun: number;
  readonly ended: number;
}

export default class LimitRecordingRunner extends TestRunner {
  readonly #settings = inject('testLimits');
  readonly #limits = new RunningLimits(this.#settings.unlimitedWorkMilliseconds);
  readonly #process: Pick<TestLimitRecord, 'pid' | 'startTime'>;
  readonly #runningTests = new Map<string, string>();
  readonly #countsBeforeTry = new Map<string, LimitCounts>();
  #counts: LimitCounts = { begun: 0, ended: 0 };
  #file = '';
  #changes = 0;

  constructor(config: SerializedConfig) {
    super(config);
    const recorded = recordProcess(process.pid);
    if (recorded === undefined) throw new Error('The test process could not record itself.');
    this.#process = recorded;
    process.env[testProcessVariable] = `${String(recorded.pid)}-${recorded.startTime}`;
    let vitestLimit: number | undefined;
    Object.defineProperty(this, vitestLimitField, {
      get: () => vitestLimit,
      set: (limitMilliseconds: number | undefined) => {
        vitestLimit = limitMilliseconds;
        const now = monotonicMilliseconds();
        if (limitMilliseconds === undefined) {
          this.#limits.end(now);
          this.#counts = { ...this.#counts, ended: this.#counts.ended + 1 };
        } else {
          this.#limits.begin(limitMilliseconds, now);
          this.#counts = { ...this.#counts, begun: this.#counts.begun + 1 };
        }
        this.#record();
      },
    });
  }

  onBeforeCollect(paths: string[]): void {
    this.#file = paths[0] ?? '';
    this.#record();
  }

  override onCollectStart(file: RunnerTestFile): void {
    super.onCollectStart(file);
    this.#file = file.filepath;
    this.#record();
  }

  override onBeforeTryTask(test: RunnerTestCase): void {
    super.onBeforeTryTask(test);
    this.#countsBeforeTry.set(test.id, this.#counts);
    this.#runningTests.set(test.id, test.fullTestName);
    this.#record();
  }

  override onAfterTryTask(test: RunnerTestCase): void {
    const before = this.#countsBeforeTry.get(test.id);
    if (
      before !== undefined &&
      test.timeout > 0 &&
      Number.isFinite(test.timeout) &&
      (this.#counts.begun === before.begun || this.#counts.ended === before.ended)
    ) {
      throw new Error(
        `This version of Vitest no longer tells its runner about each time limit through ${vitestLimitField}, so a test that blocks its process would run until the job's limit. Read the limits in tests/test-limits/runner.ts from where this version keeps them.`,
      );
    }
    super.onAfterTryTask(test);
  }

  onTaskFinished(): void {
    this.#record();
  }

  onAfterRetryTask(test: RunnerTestCase): void {
    this.#countsBeforeTry.delete(test.id);
    this.#runningTests.delete(test.id);
    this.#record();
  }

  override async onAfterRunSuite(suite: RunnerTestSuite): Promise<void> {
    this.#record();
    await super.onAfterRunSuite(suite);
  }

  override onAfterRunFiles(): void {
    super.onAfterRunFiles();
    this.#record();
  }

  #record(): void {
    this.#changes += 1;
    const record: TestLimitRecord = {
      ...this.#process,
      change: this.#changes,
      file: this.#file,
      tests: [...this.#runningTests.values()],
      ...this.#limits.current(monotonicMilliseconds()),
    };
    const target = path.join(this.#settings.directory, String(this.#process.pid));
    files.write(`${target}.next`, JSON.stringify(record));
    files.rename(`${target}.next`, target);
  }
}
