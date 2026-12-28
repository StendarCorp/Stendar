import { basename, relative, sep } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

const workersPerRunner = 2;
const estimatedSeconds = new Map<string, number>([
  ['run-planned-models', 200],
  ['squashed-tree', 180],
  ['built-process-lifecycle', 80],
  ['connection-lifecycle-faults', 80],
  ['verify-change-checks', 75],
  ['coinbase-exchange-recovery', 70],
  ['coinbase-exchange-disclosure', 70],
  ['connection-lifecycle-disclosure', 70],
  ['verify-change', 65],
  ['exchange-lifecycle-faults', 55],
  ['time-policy', 55],
  ['verify-stendar-credential-enrollment', 50],
  ['formal-replays', 50],
  ['coinbase-exchange-flow', 35],
  ['connection-lifecycle-built-process', 35],
  ['exchange-lifecycle-races', 30],
  ['oxc-tooling', 35],
  ['parse-policy', 30],
  ['compare-review-plans', 30],
  ['outcome-policy', 30],
  ['process-signal-policy', 30],
  ['typescript-import-resolver', 25],
  ['review-coverage', 25],
  ['effect-promise-policy', 20],
  ['input-policy', 20],
  ['gitleaks-coverage', 20],
  ['docs-telemetry', 20],
  ['coinbase-exchange-conjunction', 20],
  ['prove-fix', 20],
  ['feature-verification', 20],
  ['exchange-lifecycle-built-process', 15],
  ['file-write-policy', 15],
  ['connection-lifecycle-entrypoints', 15],
  ['exchange-lifecycle-storage-fault', 15],
  ['verification-diagnostics', 15],
  ['review-plan', 15],
  ['logging-policy', 15],
  ['signal-policy', 15],
  ['exit-policy', 15],
  ['packaged-program-policy', 15],
  ['connection-lifecycle-flow', 15],
]);

const seconds = (file: TestSpecification): number =>
  estimatedSeconds.get(basename(file.moduleId, '.test.ts')) ?? 5;

export class IntegrationSequencer extends BaseSequencer {
  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return Promise.resolve(files);
    const workers = Array.from({ length: shard.count * workersPerRunner }, () => 0);
    const ordered = files.toSorted(
      (a, b) =>
        seconds(b) - seconds(a) || (a.moduleId < b.moduleId ? -1 : a.moduleId > b.moduleId ? 1 : 0),
    );
    const selected: TestSpecification[] = [];
    for (const file of ordered) {
      const earliest = Math.min(...workers);
      const worker = workers.indexOf(earliest);
      workers[worker] = earliest + seconds(file);
      if (worker % shard.count === shard.index - 1) selected.push(file);
    }
    return Promise.resolve(selected);
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    if (this.ctx.config.shard)
      return files.toSorted(
        (a, b) => a.project.config.sequence.groupOrder - b.project.config.sequence.groupOrder,
      );
    const ordered = await super.sort(files);
    const scriptsOnly = ordered.every(
      (file) =>
        file.project === ordered[0]?.project &&
        relative(this.ctx.config.root, file.moduleId).startsWith('scripts' + sep),
    );
    if (scriptsOnly) {
      const model = ordered.findIndex(
        (file) => basename(file.moduleId) === 'run-planned-models.test.ts',
      );
      if (model > 0) ordered.unshift(...ordered.splice(model, 1));
    }
    return ordered;
  }
}
