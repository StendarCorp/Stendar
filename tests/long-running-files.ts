import type { Reporter, TestCase, TestModule } from 'vitest/node';

interface RunningFile {
  readonly notice: NodeJS.Timeout;
  lastTest?: string;
}

export class LongRunningFiles implements Reporter {
  readonly #running = new Map<string, RunningFile>();
  readonly #noticeAfterSeconds: number;

  constructor(noticeAfterSeconds: number) {
    this.#noticeAfterSeconds = noticeAfterSeconds;
  }

  onTestModuleQueued(file: TestModule): void {
    const notice = setTimeout(() => {
      const lastTest = this.#running.get(file.id)?.lastTest;
      const progress =
        lastTest === undefined
          ? 'It has not reported a test yet.'
          : `The last test it reported starting, though a later one may have begun: ${lastTest}`;
      process.stderr.write(
        `${file.relativeModuleId} is still running after ${String(this.#noticeAfterSeconds)} seconds. ${progress}\n`,
      );
    }, this.#noticeAfterSeconds * 1_000).unref();
    this.#running.set(file.id, { notice });
  }

  onTestCaseReady(test: TestCase): void {
    const running = this.#running.get(test.module.id);
    if (running !== undefined) running.lastTest = test.fullName;
  }

  onTestModuleEnd(file: TestModule): void {
    clearTimeout(this.#running.get(file.id)?.notice);
    this.#running.delete(file.id);
  }
}
