import { relative, resolve, sep } from 'node:path';
import { assert, expect, it } from 'vitest';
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
});

it('starts the longest script file first even without a full local timing history', async () => {
  const runner = await createVitest('test', {
    config: 'tests/integration/vitest.config.ts',
    watch: false,
    cache: false,
  });
  try {
    const project = runner.projects[0];
    assert(project);
    const files = [
      'scripts/ci/review-coverage.test.ts',
      'scripts/security/verify-change.test.ts',
      'scripts/ci/run-planned-models.test.ts',
    ].map((path) => project.createSpecification(resolve(path)));
    const sequencer = new runner.config.sequence.sequencer(runner);
    const ordered = await sequencer.sort([...files]);
    expect(ordered[0]?.moduleId).toBe(resolve('scripts/ci/run-planned-models.test.ts'));
    expect(ordered.map((file) => file.moduleId).sort()).toEqual(
      files.map((file) => file.moduleId).sort(),
    );
  } finally {
    await runner.close();
  }
});
