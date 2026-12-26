import type { Plugin } from 'vitest/config';
import type { Reporter, TestModule } from 'vitest/node';

class RunningFiles implements Reporter {
  readonly #running = new Map<string, string>();

  onTestModuleQueued(file: TestModule): void {
    this.#running.set(file.id, file.relativeModuleId);
    this.#print();
  }

  onTestModuleEnd(file: TestModule): void {
    this.#running.delete(file.id);
    this.#print();
  }

  #print(): void {
    const names = this.#running.size === 0 ? 'none' : [...this.#running.values()].join(', ');
    process.stderr.write(`Test files started and not finished: ${names}\n`);
  }
}

const reporter = new RunningFiles();

export const nameRunningFiles: Plugin = {
  name: 'stendar:name-running-files',
  configureVitest({ vitest }) {
    if (!vitest.config.reporters.includes(reporter)) vitest.config.reporters.push(reporter);
  },
};
