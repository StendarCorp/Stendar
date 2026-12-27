import { relative, resolve, sep } from 'node:path';
import { assert, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';

it.each([3, 6, 12])(
  'distributes slow files across %i shards and covers the suite once regardless of discovery order',
  async (count) => {
    const slow = [
      'scripts/ci/run-planned-models.test.ts',
      'scripts/ci/review-coverage.test.ts',
      'tests/integration/squashed-tree.test.ts',
      'scripts/ci/compare-review-plans.test.ts',
      'scripts/ci/review-policy.test.ts',
      'scripts/ci/emergency-review.test.ts',
      'scripts/security/verify-change-checks.test.ts',
      'tests/integration/built-process-lifecycle.test.ts',
      'tests/integration/connection-lifecycle-faults.test.ts',
      'tests/integration/formal-replays.test.ts',
      'tests/integration/coinbase-exchange-recovery.test.ts',
      'tests/integration/coinbase-exchange-disclosure.test.ts',
    ].slice(0, count);
    const assigned: string[] = [];
    const discovered = new Set<string>();
    for (let index = 1; index <= slow.length; index++) {
      const runner = await createVitest('test', {
        config: 'tests/integration/vitest.config.ts',
        watch: false,
        shard: `${index}/${slow.length}`,
      });
      try {
        const files = await runner.globTestSpecifications();
        const project = runner.projects[0];
        assert(project);
        for (const name of ['a\u0301', '\u00e1']) {
          files.push(project.createSpecification(resolve(`tests/integration/${name}.test.ts`)));
        }
        for (const file of files)
          discovered.add(relative(process.cwd(), file.moduleId).split(sep).join('/'));
        const sequencer = new runner.config.sequence.sequencer(runner);
        const shard = await sequencer.shard(index % 2 === 0 ? files.toReversed() : files);
        const paths = shard.map((file) =>
          relative(process.cwd(), file.moduleId).split(sep).join('/'),
        );
        expect(paths.filter((path) => slow.includes(path))).toHaveLength(1);
        assigned.push(...paths);
      } finally {
        await runner.close();
      }
    }
    expect(assigned.toSorted()).toEqual([...discovered].sort());
  },
);
