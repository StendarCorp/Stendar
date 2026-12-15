import { relative } from 'node:path';
import { expect, it } from 'vitest';
import { createVitest } from 'vitest/node';

it('distributes slow integration files and covers the same suite once regardless of discovery order', async () => {
  const slow = [
    'tests/integration/squashed-tree.test.ts',
    'tests/integration/built-process-lifecycle.test.ts',
    'tests/integration/connection-lifecycle-faults.test.ts',
  ];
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
      for (const file of files) discovered.add(relative(process.cwd(), file.moduleId));
      const sequencer = new runner.config.sequence.sequencer(runner);
      const shard = await sequencer.shard(index % 2 === 0 ? files.toReversed() : files);
      const paths = shard.map((file) => relative(process.cwd(), file.moduleId));
      expect(paths.filter((path) => slow.includes(path))).toHaveLength(1);
      assigned.push(...paths);
    } finally {
      await runner.close();
    }
  }
  expect(assigned.toSorted()).toEqual([...discovered].sort());
});
