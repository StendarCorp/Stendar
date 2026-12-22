import type { Plugin } from 'vitest/config';
import type { Reporter, TestCase, TestModule } from 'vitest/node';

export const runningFileNoticeSeconds = 120;

interface RunningFile {
  readonly notice: NodeJS.Timeout;
  lastTest?: string;
}

class RunningFiles implements Reporter {
  readonly #everySeconds: number;
  readonly #running = new Map<string, RunningFile>();

  constructor(everySeconds: number) {
    this.#everySeconds = everySeconds;
  }

  onTestModuleQueued(file: TestModule): void {
    let seconds = 0;
    const notice = setInterval(() => {
      seconds += this.#everySeconds;
      const lastTest = this.#running.get(file.id)?.lastTest;
      const progress =
        lastTest === undefined
          ? 'It has not reported a test yet.'
          : `The last test it reported starting, though a later one may have begun: ${lastTest}`;
      process.stderr.write(
        `${file.relativeModuleId} is still running after ${String(seconds)} seconds. ${progress}\n`,
      );
    }, this.#everySeconds * 1_000).unref();
    this.#running.set(file.id, { notice });
  }

  onTestCaseReady(test: TestCase): void {
    const running = this.#running.get(test.module.id);
    if (running !== undefined) running.lastTest = test.fullName;
  }

  onTestModuleEnd(file: TestModule): void {
    clearInterval(this.#running.get(file.id)?.notice);
    this.#running.delete(file.id);
  }
}

export const nameRunningFiles = (everySeconds: number): Plugin => {
  const reporter = new RunningFiles(everySeconds);
  return {
    name: 'stendar:name-running-files',
    configureVitest({ vitest }) {
      if (!vitest.config.reporters.includes(reporter)) vitest.config.reporters.push(reporter);
    },
  };
};
