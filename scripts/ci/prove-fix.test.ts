import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { Schema } from 'effect';
import { afterEach, assert, describe, expect, it } from 'vitest';

import {
  fixProofExemptionTrailer,
  fixProofScope,
  fixProofWithoutRuns,
  judgeFixProof,
  proveFix,
  readTestReport,
  requireReviewFixProof,
  reviewFixProof,
  scriptPasses,
  type TestEntry,
} from './prove-fix.ts';
import { exitedProcess } from '../../tests/processes.js';
import {
  childExit,
  processStat,
  type RecordedProcess,
  processRunning,
  recordProcess,
  signalProcess,
  stopChild,
} from '../../control/src/resources/process-signal.ts';
import { verifyChange } from './verify-change.ts';
import {
  authoredFilesRunner,
  divergedRepository,
  evidencePath,
  scratch,
  passingRunner,
  passingScan,
} from '../security/verify-change-fixture.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { matching } from '../../tests/matchers.js';

const workspaceRoot = resolve(import.meta.dirname, '../..');
const { packageManager } = Schema.decodeUnknownSync(
  Schema.Struct({ packageManager: Schema.String }),
)(JSON.parse(readFileSync(join(workspaceRoot, 'package.json'), 'utf8')));
const roots: string[] = [];

afterEach(() => {
  for (const root of [...roots.splice(0), ...scratch.splice(0)])
    rmSync(root, { recursive: true, force: true });
});

const buggyTotal = 'export const total = (a: number, b: number): number => a - b;\n';
const fixedTotal = 'export const total = (a: number, b: number): number => a + b;\n';

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'prove-fix-'));
  roots.push(root);
  const cwd = join(root, 'repository');
  const evidenceDirectory = join(root, 'evidence');
  mkdirSync(cwd);
  mkdirSync(evidenceDirectory);
  const git = (...args: string[]): string => {
    const run = spawnSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd, encoding: 'utf8', env: { ...isolatedChildEnvironment(), PATH: process.env.PATH } },
    );
    if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr}`);
    return run.stdout.trim();
  };
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  const commit = (message: string): string => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=main');
  write('.gitignore', 'node_modules\n');
  write(
    'package.json',
    `${JSON.stringify({
      name: 'fixture',
      private: true,
      packageManager,
      scripts: { 'test:integration': 'vitest run --config tests/integration/vitest.config.ts' },
    })}\n`,
  );
  write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
  write(
    'tests/integration/vitest.config.ts',
    "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['tests/integration/**/*.test.ts'] } });\n",
  );
  write('tests/isolated-home.ts', 'export const isolated = true;\n');
  write('src/total.ts', buggyTotal);
  write('README.md', '# Fixture\n');
  symlinkSync(join(workspaceRoot, 'node_modules'), join(cwd, 'node_modules'));
  const base = commit('feat(total): add totals');
  return { cwd, evidenceDirectory, git, write, commit, base };
}

type Fixture = ReturnType<typeof repository>;

const linkModules = ({ tree }: { readonly tree: string }) => {
  symlinkSync(join(workspaceRoot, 'node_modules'), join(tree, 'node_modules'));
  return { status: 0 };
};

const prove = (
  repo: Fixture,
  head: string,
  build: () => { readonly status: number | null } = () => ({ status: 0 }),
) => {
  const comparison = `${repo.base}..${head}`;
  const scope = fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison });
  assert(scope.kind === 'applicable', `expected an applicable scope, got ${scope.kind}`);
  return proveFix({
    cwd: repo.cwd,
    tree: repo.cwd,
    base: repo.base,
    head,
    merged: head,
    scope,
    evidenceDirectory: repo.evidenceDirectory,
    install: linkModules,
    build,
  });
};

const totalTest = (expectation: string): string =>
  [
    "import { expect, it } from 'vitest';",
    "import { total } from '../../src/total.ts';",
    `it('adds the two amounts', () => { ${expectation} });`,
    '',
  ].join('\n');

describe('a fix proof runs the changed tests on the base and on the merged tree', () => {
  it.each(['SIGTERM', 'SIGKILL', 'normal exit'] as const)(
    'drains detached workspace fixtures before reclaiming a checkout on %s',
    async (signal) => {
      const repo = divergedRepository();
      repo.write(
        'package.json',
        JSON.stringify({ name: 'fixture', private: true, packageManager }),
      );
      repo.write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
      const names = ['one', 'two'];
      const events = join(repo.evidenceParent, 'fixtures');
      const finish = join(events, 'finish');
      mkdirSync(events);
      for (const name of names) {
        repo.write(
          `packages/${name}/package.json`,
          JSON.stringify({ name, private: true, scripts: { test: 'node start.mjs' } }),
        );
        repo.write(
          `packages/${name}/start.mjs`,
          [
            "import { spawn } from 'node:child_process';",
            "const fixture = spawn(process.execPath, ['-e', " +
              JSON.stringify(
                [
                  "const fs = require('node:fs');",
                  "process.on('SIGTERM', () => undefined);",
                  `fs.writeFileSync(${JSON.stringify(join(events, name))}, String(process.pid));`,
                  'setTimeout(() => undefined, 20000);',
                ].join('\n'),
              ) +
              "], { detached: true, stdio: 'ignore', env: {} });",
            'fixture.unref();',
            "import { existsSync } from 'node:fs';",
            "import { setTimeout as wait } from 'node:timers/promises';",
            `for(let i = 0; i < 400 && !existsSync(${JSON.stringify(finish)}); i++) await wait(50);`,
          ].join('\n'),
        );
      }
      const head = repo.commit();
      const run = () =>
        verifyChange({
          ...repo,
          head,
          runner: passingRunner(repo),
          authoredFilesRunner: authoredFilesRunner(passingScan),
        });
      const start = (checkout: string) =>
        spawn(
          process.execPath,
          [
            join(workspaceRoot, 'scripts/ci/test-runs.ts'),
            join(dirname(checkout), 'proof'),
            ...names.map((name) => `packages/${name}/add.test.ts`),
          ],
          {
            cwd: checkout,
            env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
            stdio: 'ignore',
          },
        );
      const owned = () =>
        names.flatMap((name) => {
          const file = join(events, name);
          if (!existsSync(file)) return [];
          const record = recordProcess(Number(readFileSync(file, 'utf8')));
          return record ? [record] : [];
        });
      const { pid, startTime } = await exitedProcess();
      const paused: RecordedProcess[] = [];
      let child: ReturnType<typeof start> | undefined;
      try {
        const result = verifyChange({
          ...repo,
          head,
          authoredFilesRunner: authoredFilesRunner(passingScan),
          runner: ({ cwd }) => {
            child = start(cwd);
            const ready = spawnSync('bash', [
              '-c',
              [
                'for i in {1..500}; do',
                '  if test -s "$1/one" && test -s "$1/two"; then exit 0; fi',
                '  sleep 0.02',
                'done',
                'exit 1',
              ].join('\n'),
              'worker',
              events,
            ]);
            if (ready.status !== 0) throw new Error('proof fixtures did not start');
            return passingRunner(repo)();
          },
        });
        expect(result.reason).toBe('merged-cleanup-failed');
        expect(result.reviewFixProof).toBeNull();
        assert(child);
        const coordinator = child;
        const exited = childExit(coordinator);
        const leader = recordProcess(coordinator.pid ?? 0);
        assert(leader);
        const directory = dirname(evidencePath(result.evidence.summary));
        const checkout = join(directory, 'merged');
        const retained = () => [
          existsSync(join(checkout, 'main.ts')),
          repo
            .git('worktree', 'list', '--porcelain')
            .split('\n')
            .includes('worktree ' + checkout),
        ];
        const fixtures = owned();
        expect(fixtures).toHaveLength(2);
        expect(retained()).toEqual([true, true]);
        writeFileSync(
          join(directory, 'owner'),
          JSON.stringify({
            pid,
            startTime,
            host: hostname(),
            space: readlinkSync('/proc/self/ns/pid'),
          }),
        );
        if (signal === 'SIGKILL') {
          for (const name of readdirSync('/proc')) {
            const worker = processStat(Number(name));
            if (worker?.parentPid !== leader.pid) continue;
            paused.push(worker);
            signalProcess(worker, 'SIGSTOP');
          }
          expect(paused).toHaveLength(2);
          await expect
            .poll(() => paused.every((worker) => processStat(worker.pid)?.state === 'T'))
            .toBe(true);
          signalProcess(leader, signal);
          expect((await exited).signal).toBe('SIGKILL');
          writeFileSync(finish, '');
          await expect
            .poll(
              () =>
                fixtures.every((fixture) =>
                  paused.some((worker) => processStat(fixture.pid)?.parentPid === worker.pid),
                ),
              { timeout: 5000 },
            )
            .toBe(true);
        }
        expect(run().reason).toBe('full-verifier-passed');
        expect(fixtures.every(processRunning)).toBe(true);
        expect(retained()).toEqual([true, true]);
        if (signal === 'normal exit') writeFileSync(finish, '');
        if (signal === 'SIGTERM') signalProcess(leader, signal);
        for (const worker of paused) signalProcess(worker, 'SIGCONT');
        if (signal === 'normal exit') expect((await exited).code).toBe(0);
        else expect((await exited).code).not.toBe(0);
        await expect.poll(() => fixtures.some(processRunning), { timeout: 10000 }).toBe(false);
        await expect.poll(() => paused.some(processRunning), { timeout: 5000 }).toBe(false);
        expect(run().reason).toBe('full-verifier-passed');
        expect(retained()).toEqual([false, false]);
      } finally {
        for (const worker of paused) signalProcess(worker, 'SIGCONT');
        writeFileSync(finish, '');
        for (const fixture of owned()) signalProcess(fixture, 'SIGKILL');
        if (child) await stopChild(child);
      }
    },
    30_000,
  );

  it.each(['ENOENT', 'EACCES'])(
    'bounds failure and protects the checkout with an unobservable adopted child on %s',
    async (fault) => {
      const repo = divergedRepository();
      const child = join(repo.evidenceParent, 'child');
      const observed = join(repo.evidenceParent, 'observed');
      const finish = join(repo.evidenceParent, 'finish');
      const late = join(repo.evidenceParent, 'late');
      const signaled = join(repo.evidenceParent, 'signaled');
      repo.write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
      repo.write(
        'package.json',
        JSON.stringify({
          name: 'fixture',
          private: true,
          packageManager,
          scripts: { 'test:integration': 'node start.mjs' },
        }),
      );
      repo.write(
        'packages/peer/package.json',
        JSON.stringify({ name: 'peer', private: true, scripts: { test: 'node ../../start.mjs' } }),
      );
      repo.write(
        'start.mjs',
        [
          "import { spawn } from 'node:child_process';",
          "import { existsSync, writeFileSync } from 'node:fs';",
          `if (existsSync(${JSON.stringify(child)})) writeFileSync(${JSON.stringify(late)}, 'started');`,
          'else {',
          "  const fixture = spawn(process.execPath, ['fixture.mjs'], { detached: true, stdio: 'ignore', env: {} });",
          `  writeFileSync(${JSON.stringify(child)}, String(fixture.pid));`,
          '  fixture.unref();',
          '}',
        ].join('\n'),
      );
      repo.write(
        'fixture.mjs',
        [
          "import { existsSync, writeFileSync } from 'node:fs';",
          "import { setTimeout as delay } from 'node:timers/promises';",
          `process.on('SIGTERM', () => writeFileSync(${JSON.stringify(signaled)}, 'term'));`,
          `for (let i = 0; i < 1000 && !existsSync(${JSON.stringify(finish)}); i++) await delay(25);`,
        ].join('\n'),
      );
      repo.write(
        'observe.mjs',
        [
          "import fs from 'node:fs';",
          "import { syncBuiltinESMExports } from 'node:module';",
          "if (process.argv[1]?.endsWith('/proof-worker.ts')) {",
          '  const read = fs.readFileSync;',
          `  const child = ${JSON.stringify(child)};`,
          '  let stat;',
          '  fs.readFileSync = (path, ...args) => {',
          "    if (!stat && fs.existsSync(child)) stat = '/proc/' + read(child, 'utf8') + '/stat';",
          '    if (path === stat) {',
          `      fs.writeFileSync(${JSON.stringify(observed)}, 'unavailable');`,
          `      throw Object.assign(new Error('unavailable stat'), { code: '${fault}' });`,
          '    }',
          '    return read(path, ...args);',
          '  };',
          '  syncBuiltinESMExports();',
          '}',
        ].join('\n'),
      );
      const head = repo.commit();
      const launch = (cwd: string, retry = false) =>
        spawnSync(
          process.execPath,
          [
            join(workspaceRoot, 'scripts/ci/test-runs.ts'),
            join(dirname(cwd), 'proof'),
            'tests/integration/total.test.ts',
            ...(retry ? ['packages/peer/total.test.ts'] : []),
          ],
          {
            cwd,
            encoding: 'utf8',
            timeout: 8_000,
            killSignal: 'SIGKILL',
            env: {
              ...isolatedChildEnvironment(),
              PATH: process.env.PATH,
              NODE_OPTIONS: retry ? '' : '--import=./observe.mjs',
            },
          },
        );
      const owner = await exitedProcess();
      const options = { ...repo, head, authoredFilesRunner: authoredFilesRunner(passingScan) };
      const sweep = () => verifyChange({ ...options, runner: passingRunner(repo) });
      let status: number | null = null;
      try {
        const result = verifyChange({
          ...options,
          runner: ({ cwd }) => {
            const run = launch(cwd);
            status = run.status;
            return { status: run.status };
          },
        });
        expect(existsSync(observed)).toBe(true);
        expect(status).toBe(1);
        expect(result.reason).toBe('verifier-failed');
        expect(result.reviewFixProof).toBeNull();
        const directory = dirname(evidencePath(result.evidence.summary));
        const checkout = join(directory, 'merged');
        const retained = () =>
          repo.git('worktree', 'list', '--porcelain').includes('worktree ' + checkout);
        const marker = join(directory, 'active-group-proof-0.owner');
        const fixture = recordProcess(Number(readFileSync(child, 'utf8')));
        assert(fixture);
        expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({
          pid: processStat(fixture.pid)?.parentPid,
        });
        writeFileSync(
          join(directory, 'owner'),
          JSON.stringify({
            ...owner,
            host: hostname(),
            space: readlinkSync('/proc/self/ns/pid'),
          }),
        );
        expect(sweep().reason).toBe('full-verifier-passed');
        expect(retained()).toBe(true);
        expect(launch(checkout, true).status).toBe(1);
        expect(existsSync(late)).toBe(false);
        expect(processRunning(fixture)).toBe(true);
        expect(existsSync(signaled)).toBe(false);
        writeFileSync(finish, '');
        await expect.poll(() => processRunning(fixture)).toBe(false);
        await expect.poll(() => existsSync(marker)).toBe(false);
        expect(sweep().reason).toBe('full-verifier-passed');
        expect(retained()).toBe(false);
        expect(existsSync(checkout)).toBe(false);
      } finally {
        writeFileSync(finish, '');
        if (existsSync(child)) {
          const live = recordProcess(Number(readFileSync(child, 'utf8')));
          if (live) await expect.poll(() => processRunning(live)).toBe(false);
        }
      }
    },
    30_000,
  );

  it.each(['node:ffi', 'EEXIST'])(
    'reclaims a refused workspace on %s',
    async (failure) => {
      const previous = String((await exitedProcess()).pid);
      const repo = divergedRepository();
      const launched = join(repo.evidenceParent, 'launched');
      repo.write('pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n");
      repo.write(
        'package.json',
        JSON.stringify({
          name: 'fixture',
          private: true,
          packageManager,
          scripts: {
            'test:integration': 'node launch.mjs',
          },
        }),
      );
      repo.write(
        'launch.mjs',
        `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(launched)},'started');`,
      );
      const head = repo.commit();
      const result = verifyChange({
        ...repo,
        head,
        authoredFilesRunner: authoredFilesRunner(passingScan),
        runner: ({ cwd }) => {
          if (failure === 'EEXIST')
            writeFileSync(join(dirname(cwd), 'active-group-proof-0'), previous);
          return spawnSync(
            process.execPath,
            [
              join(workspaceRoot, 'scripts/ci/test-runs.ts'),
              join(dirname(cwd), 'proof'),
              'tests/integration/total.test.ts',
            ],
            {
              cwd,
              encoding: 'utf8',
              env: {
                ...isolatedChildEnvironment(),
                PATH: process.env.PATH,
                NODE_OPTIONS: failure === 'node:ffi' ? '--no-experimental-ffi' : '',
              },
            },
          );
        },
      });
      const directory = dirname(evidencePath(result.evidence.summary));
      expect(result.reason).toBe('verifier-failed');
      expect(result.reviewFixProof).toBeNull();
      expect(readFileSync(join(directory, 'verifier.stderr.log'), 'utf8')).toContain(failure);
      if (failure === 'EEXIST')
        expect(readFileSync(join(directory, 'active-group-proof-0'), 'utf8')).toBe(previous);
      expect(existsSync(launched)).toBe(false);
      expect(existsSync(join(directory, 'merged'))).toBe(false);
      expect(repo.git('worktree', 'list', '--porcelain')).not.toContain(directory);
    },
    30_000,
  );

  it('overlaps two owning workspaces and reports a failed candidate and both passing peers in order', () => {
    const repo = repository();
    for (const name of ['one', 'two'])
      repo.write(
        `packages/${name}/package.json`,
        JSON.stringify({ name, private: true, scripts: { test: 'vitest run' } }),
      );
    const events = join(repo.evidenceDirectory, 'events');
    repo.write('src/total.ts', fixedTotal);
    const files = [
      'packages/one/total.test.ts',
      'packages/two/total.test.ts',
      'tests/integration/total.test.ts',
    ];
    for (const [index, file] of files.entries())
      repo.write(
        file,
        [
          "import { expect, it } from 'vitest';",
          "import { appendFileSync, readFileSync } from 'node:fs';",
          "import { setTimeout as wait } from 'node:timers/promises';",
          "import { total } from '../../src/total.ts';",
          `const events = ${JSON.stringify(events)};`,
          "it('adds two amounts', async () => {",
          `  appendFileSync(events, '${index}');`,
          "  for (let i = 0; i < 175 && readFileSync(events, 'utf8').length < 2; i++) await wait(20);",
          "  appendFileSync(events, '.');",
          `  expect(total(1, 2)).toBe(${index === 0 ? 4 : 3});`,
          '});',
        ].join('\n'),
      );
    const head = repo.commit('fix(total): add the amounts');
    const proof = prove(repo, head);

    expect(proof.verdict).toBe('head-fails');
    expect(proof.tests).toEqual(
      files.map((file, index) =>
        matching.objectContaining({
          file,
          head: index === 0 ? 'assertion-failed' : 'passed',
          base: [],
        }),
      ),
    );
    expect(readFileSync(events, 'utf8')).toMatch(/^(01|10)\.(\.2|2\.)\.$/u);
  }, 30_000);

  it('proves a fix whose test fails by assertion on the base twice and passes on the merged tree', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(1, 2)).toBe(3);'));
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head);

    expect(proof).toMatchObject({
      verdict: 'proven',
      base: repo.base,
      head,
      fixCommits: [head],
      tests: [
        {
          file: 'tests/integration/total.test.ts',
          test: 'adds the two amounts',
          head: 'passed',
          base: ['assertion-failed', 'assertion-failed'],
        },
      ],
    });
    expect(
      requireReviewFixProof(
        { cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` },
        JSON.stringify(reviewFixProof(proof)),
      ),
    ).toBe('reported-assertion');
    expect(repo.git('worktree', 'list', '--porcelain')).not.toContain('evidence/base');
  });

  it('refuses a fix whose changed test also passes on the base', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(0, 0)).toBe(0);'));
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head);

    expect(proof.verdict).toBe('not-reproduced');
    expect(proof.tests).toMatchObject([{ head: 'passed', base: ['passed', 'not-run'] }]);
  });

  it('refuses a fix whose changed test imports a module the base lacks as unable to run, not as proof', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('src/sum.ts', "export { total as sum } from './total.ts';\n");
    repo.write(
      'tests/integration/total.test.ts',
      [
        "import { expect, it } from 'vitest';",
        "import { sum } from '../../src/sum.ts';",
        "it('adds the two amounts', () => { expect(sum(1, 2)).toBe(3); });",
        '',
      ].join('\n'),
    );
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head);

    expect(proof.verdict).toBe('base-cannot-run');
    expect(proof.tests).toContainEqual(
      matching.objectContaining({ test: null, base: ['error', 'not-run'] }),
    );
  });

  it('refuses a fix whose changed test fails on the base only because an export is missing', () => {
    const repo = repository();
    repo.write('src/total.ts', `${fixedTotal}export const sum = total;\n`);
    repo.write(
      'tests/integration/total.test.ts',
      [
        "import { expect, it } from 'vitest';",
        "import { sum } from '../../src/total.ts';",
        "it('adds the two amounts', () => { expect(sum(1, 2)).toBe(3); });",
        '',
      ].join('\n'),
    );
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head);

    expect(proof.verdict).toBe('base-cannot-run');
    expect(proof.tests).toMatchObject([{ head: 'passed', base: ['error', 'not-run'] }]);
  });

  it('refuses a fix whose changed test fails on the merged tree without running the base', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(1, 2)).toBe(4);'));
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head);

    expect(proof.verdict).toBe('head-fails');
    expect(proof.tests).toMatchObject([{ head: 'assertion-failed', base: [] }]);
    expect(proof.logs).toHaveLength(1);
  });
});

describe('fix proof with the current script suite', () => {
  const check = (assertion: string, inventory?: string) => {
    const repo = repository();
    repo.write('formal/models.json', '[]\n');
    repo.write('formal/tools.ts', "process.stdout.write('fixture.jar');\n");
    repo.write(
      'tests/integration/vitest.config.ts',
      "export default { test: { include: ['scripts/**/*.test.ts'] } };\n",
    );
    const base = repo.commit('test(total): collect script tests');
    repo.write('src/total.ts', fixedTotal);
    const observed = join(repo.evidenceDirectory, 'observed');
    const script = (name: string, body: string) =>
      repo.write(
        'scripts/ci/' + name + '.test.ts',
        `
        import { appendFileSync } from 'node:fs';
        import { it, expect } from 'vitest';
        import { total } from '../../src/total.ts';
        const suite = process.env.STENDAR_TLA2TOOLS_JAR === 'fixture.jar';
        const run = suite ? 'suite' : total(1, 2) === 3 ? 'head' : 'base';
        appendFileSync(${JSON.stringify(observed)}, '${name} ' + run + '\\n');
        ${body}
      `,
      );
    script('ordinary', "it('adds zero', () => expect(total(1, 0)).toBe(1));");
    if (inventory !== undefined) script('inventory', inventory);
    script(
      'partial',
      "it.skipIf(suite)('needs a separate run', () => expect(total(1, 0)).toBe(1));",
    );
    script('changed', "it('adds two', () => { " + assertion + ' });');
    const head = repo.commit('fix(total): add the amounts');
    const pass = () => ({ status: 0 });
    const result = verifyChange({
      cwd: repo.cwd,
      base,
      head,
      evidenceParent: repo.evidenceDirectory,
      authoredFilesRunner: authoredFilesRunner(passingScan),
      formatRunner: pass,
      lintRunner: pass,
      typecheckRunner: pass,
      typeAwareLintRunner: pass,
      advisedCommandsRunner: pass,
      logErrorNamesRunner: pass,
      staticChecksRunner: pass,
      fixProofRunner: (input) => proveFix({ ...input, install: linkModules, build: pass }),
      runner: passingRunner({ evidenceParent: repo.evidenceDirectory }),
    });
    return { result, runs: readFileSync(observed, 'utf8').trim().split('\n').sort() };
  };

  it('reuses only complete fresh passes and repeats only files with a first assertion failure', () => {
    const { result, runs } = check('expect(total(1, 2)).toBe(3);');
    expect(result, result.failure).toMatchObject({
      status: 'passed',
      fixProof: { verdict: 'proven' },
    });
    expect(runs).toEqual([
      'changed base',
      'changed base',
      'changed head',
      'changed suite',
      'ordinary base',
      'ordinary suite',
      'partial base',
      'partial head',
      'partial suite',
    ]);
    expect(result.fixProof?.tests).toContainEqual(
      matching.objectContaining({
        test: 'adds zero',
        head: 'passed',
        base: ['passed', 'not-run'],
      }),
    );
    expect(result.reviewFixProof?.assertion?.test).toBe('adds two');
  });

  it.each([
    { change: 'loses an assertion', confirmation: ['one'] },
    { change: 'substitutes an assertion', confirmation: ['one', 'three'] },
    { change: 'reorders the same assertions', confirmation: ['two', 'one'] },
  ])('checks a confirmation that $change beside a genuine regression', ({ confirmation }) => {
    const { result, runs } = check(
      'expect(total(1, 2)).toBe(3);',
      `
      const names = suite ? ['one', 'two'] : ${JSON.stringify(confirmation)};
      for (const name of names) it(name, () => expect(total(1, 0)).toBe(1));
    `,
    );
    expect(runs.filter((line) => line.startsWith('inventory '))).toEqual([
      'inventory base',
      'inventory head',
      'inventory suite',
    ]);
    if (confirmation.includes('two')) {
      expect(result.status, result.failure).toBe('passed');
      expect(result.reviewFixProof?.assertion?.test).toBe('adds two');
      return;
    }
    expect(result.status).toBe('failed');
    expect(result.fixProof?.verdict).toBe('head-fails');
    expect(result.fixProof?.detail).toContain('inventory.test.ts');
    expect(result.reviewFixProof).toBeNull();
  });

  it('refuses an assertion that passes only in the script environment', () => {
    const { result } = check('expect(suite).toBe(true);');
    expect(result, result.failure).toMatchObject({
      status: 'failed',
      fixProof: { verdict: 'head-fails' },
      reviewFixProof: null,
    });
  });
}, 60_000);

describe('a fix proof asks the real Vitest report for its evidence', () => {
  it('refuses a fix whose test fails on the base without any recorded error', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write(
      'tests/integration/total.test.ts',
      totalTest('if (total(1, 2) !== 3) return Promise.any([]); expect(total(1, 2)).toBe(3);'),
    );
    expect(prove(repo, repo.commit('fix(total): add the amounts'))).toMatchObject({
      verdict: 'base-cannot-run',
      tests: [{ head: 'passed', base: ['error', 'not-run'] }],
    });
  });

  it('refuses a fix whose test passes only when Vitest repeats it', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write(
      'tests/integration/total.test.ts',
      `
        import { expect, it } from 'vitest';
        import { total } from '../../src/total.ts';
        let runs = 0;
        it('adds both amounts', { retry: 1 }, () => {
          expect(total(1, 2)).toBe(3);
          expect((runs += 1)).toBe(2);
        });
      `,
    );
    const proof = prove(repo, repo.commit('fix(total): add the amounts'));
    expect(proof).toMatchObject({ verdict: 'head-fails', tests: [{ head: 'error' }] });
  });

  it('proves a fix beside another file that fails in a test or only in a hook', () => {
    const others = [
      "it('fails', () => { throw new Error('no'); });",
      "describe('later', () => { afterAll(() => { throw new Error('no'); }); it('ends', () => {}); });",
    ];
    for (const failing of others) {
      const repo = repository();
      repo.write(
        'tests/integration/more/tests/integration/total.test.ts',
        `import { afterAll, describe, it } from 'vitest';\nit('is another file', () => {});\n${failing}\n`,
      );
      const base = repo.commit('test(total): add a failing file');
      repo.write('src/total.ts', fixedTotal);
      repo.write('tests/integration/total.test.ts', totalTest('expect(total(1, 2)).toBe(3);'));
      const proof = prove({ ...repo, base }, repo.commit('fix(total): add the amounts'));
      expect(proof.verdict, failing).toBe('proven');
    }
  });

  it('refuses a fix whose test file fails only in a hook, also when another file fails too', () => {
    const repo = repository();
    repo.write(
      'tests/integration/more/tests/integration/total.test.ts',
      "import { it } from 'vitest';\nit('is another file', () => { throw new Error('no'); });\n",
    );
    const base = repo.commit('test(total): add a failing file');
    repo.write('src/total.ts', fixedTotal);
    repo.write(
      'tests/integration/total.test.ts',
      `
        import { afterAll, describe } from 'vitest';
        ${totalTest('expect(total(1, 2)).toBe(3);')}
        describe('later', () => {
          afterAll(() => { throw new Error('left open'); });
          it('ends', () => {});
        });
      `,
    );
    const proof = prove({ ...repo, base }, repo.commit('fix(total): add the amounts'));
    expect(proof.verdict).toBe('head-fails');
    expect(proof.detail).toContain('Vitest counts the file as failed, but no test in it');
  });
});

describe('a fix proof prepares the base like the merged tree', () => {
  it('lays a changed test helper over the base, so a test that imports it still proves the fix', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('tests/support/expected.ts', 'export const expected = 3;\n');
    repo.write(
      'tests/integration/total.test.ts',
      [
        "import { expect, it } from 'vitest';",
        "import { total } from '../../src/total.ts';",
        "import { expected } from '../support/expected.ts';",
        "it('adds the two amounts', () => { expect(total(1, 2)).toBe(expected); });",
        '',
      ].join('\n'),
    );
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    expect(prove(repo, head).verdict).toBe('proven');
  });

  it('refuses to run tests on a base without the test home isolation and removes its worktree', () => {
    const repo = repository();
    repo.git('rm', '-q', 'tests/isolated-home.ts');
    const base = repo.commit('chore(tests): drop isolation');
    repo.write('src/total.ts', fixedTotal);
    repo.write('tests/isolated-home.ts', 'export const isolated = true;\n');
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(1, 2)).toBe(3);'));
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');
    const scope = fixProofScope({ cwd: repo.cwd, base, head, comparison: `${base}..${head}` });
    assert(scope.kind === 'applicable', `expected an applicable scope, got ${scope.kind}`);

    expect(() =>
      proveFix({
        cwd: repo.cwd,
        tree: repo.cwd,
        base,
        head,
        merged: head,
        scope,
        evidenceDirectory: repo.evidenceDirectory,
        install: linkModules,
        build: () => ({ status: 0 }),
      }),
    ).toThrow('The base lacks tests/isolated-home.ts');
    expect(repo.git('worktree', 'list', '--porcelain')).not.toContain('evidence/base');
  });

  it('reports a base build failure as unable to run and keeps the merged tree outcomes', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(1, 2)).toBe(3);'));
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    const proof = prove(repo, head, () => ({ status: 1 }));

    expect(proof.verdict).toBe('base-cannot-run');
    expect(proof.tests).toMatchObject([{ test: 'adds the two amounts', head: 'passed', base: [] }]);
  });
});

describe('a fix proof applies only to a fix commit that changes source', () => {
  it('does not apply to a fix that changes only documentation', () => {
    const repo = repository();
    repo.write('README.md', '# Fixture\n\nTotals add.\n');
    const head = repo.commit('fix(docs): say that totals add');

    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toMatchObject({ kind: 'not-applicable', fixCommits: [head] });
  });

  it('does not apply to a change without a fix commit', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    const head = repo.commit('feat(total): add the amounts');

    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toMatchObject({ kind: 'not-applicable', fixCommits: [] });
  });

  it('reports a fix that changes source without any test as missing its test', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    const head = repo.commit('fix(total): add the amounts instead of subtracting them');

    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toEqual({ kind: 'missing-test', fixCommits: [head], sources: ['src/total.ts'] });
  });

  it('requires a structured trailer before exempting an ordinary fix commit', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    const head = repo.commit(
      `fix(total): add the amounts\n\nExample from a previous fix\n\n${fixProofExemptionTrailer}: sample reason\n\nThis fix still needs its test.`,
    );
    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toMatchObject({ kind: 'missing-test', fixCommits: [head] });
  });

  it('ignores a fix-proof exemption borrowed from a merged-in branch', () => {
    const repo = repository();
    repo.git('checkout', '--quiet', '-b', 'side');
    repo.write('README.md', '# Fixture\n\nSide branch.\n');
    repo.commit(`docs: update guide\n\n${fixProofExemptionTrailer}: unrelated change`);
    repo.git('checkout', '--quiet', 'main');
    repo.write('src/total.ts', fixedTotal);
    const fix = repo.commit('fix(total): add the amounts');
    repo.git('merge', '--quiet', '-m', "Merge branch 'side'", 'side');
    const head = repo.git('rev-parse', 'HEAD');
    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toMatchObject({ kind: 'missing-test', fixCommits: [fix] });
  });

  it('honours an exemption trailer on any commit of the change and keeps its reason', () => {
    const repo = repository();
    repo.write('src/total.ts', fixedTotal);
    repo.commit('fix(total): add the amounts instead of subtracting them');
    repo.write('tests/integration/total.test.ts', totalTest('expect(total(1, 2)).toBe(3);'));
    const head = repo.commit(
      `test(total): cover addition\n\n${fixProofExemptionTrailer}: the base has no total to call\n`,
    );

    const input = { cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` };
    const scope = fixProofScope(input);
    assert(scope.kind === 'exempt');
    const proof = reviewFixProof(fixProofWithoutRuns({ scope, base: repo.base, head }));
    expect(proof?.exemptions).toEqual(['the base has no total to call']);
    expect(requireReviewFixProof(input, JSON.stringify(proof))).toBe('matched-exemption');
  });

  it('does not apply to a fix that changes only a configuration file', () => {
    const repo = repository();
    repo.write(
      'tests/integration/vitest.config.ts',
      "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['tests/**/*.test.ts'] } });\n",
    );
    repo.write('vitest.config.ts', 'export default {};\n');
    const head = repo.commit('fix(config): find every test');

    expect(
      fixProofScope({ cwd: repo.cwd, base: repo.base, head, comparison: `${repo.base}..${head}` }),
    ).toMatchObject({ kind: 'not-applicable', fixCommits: [head] });
  });
});

describe('a fix proof counts only repeated assertion failures on the base', () => {
  const entry = (outcome: TestEntry['outcome']): TestEntry => ({
    file: 'tests/integration/total.test.ts',
    test: 'adds the two amounts',
    outcome,
    message: null,
  });

  it('refuses a test that fails by assertion in only one of the two base runs', () => {
    expect(
      judgeFixProof({
        head: [entry('passed')],
        base: [[entry('assertion-failed')], [entry('passed')]],
      }).verdict,
    ).toBe('not-reproduced');
  });

  it('refuses a test that is skipped on the merged tree, even when it fails by assertion on the base', () => {
    expect(
      judgeFixProof({
        head: [entry('skipped')],
        base: [[entry('assertion-failed')], [entry('assertion-failed')]],
      }).verdict,
    ).toBe('not-reproduced');
  });
});

describe('a fix proof reads the Vitest report of only the changed files', () => {
  const report = (results: unknown) => {
    const root = mkdtempSync(join(tmpdir(), 'prove-fix-report-'));
    roots.push(root);
    const path = join(root, 'report.json');
    writeFileSync(path, JSON.stringify({ testResults: results }));
    return { root, path };
  };
  const wrongTotal = 'AssertionError: expected 1 to be 2';
  const file = (
    root: string,
    name: string,
    status: 'passed' | 'failed',
    failureMessages: readonly (string | null)[] = status === 'failed' ? [wrongTotal] : [],
  ) => ({
    name: join(root, name),
    status,
    message: '',
    assertionResults: [{ fullName: name, status, failureMessages }],
  });

  it('ignores a failing file that the Vitest filter also matched', () => {
    const { root } = report([]);
    const written = report([
      file(root, 'tests/a.test.ts', 'passed'),
      file(root, 'src/tests/a.test.ts', 'failed'),
    ]);
    expect(
      readTestReport({ tree: root, files: ['tests/a.test.ts'], report: written.path, status: 1 }),
    ).toEqual([
      { file: 'tests/a.test.ts', test: 'tests/a.test.ts', outcome: 'passed', message: null },
    ]);
  });

  it.each([
    ['a value that is not an error', [null], 'the test threw a value that is not an Error'],
    ['nothing that Vitest recorded', [], 'the test failed, but Vitest recorded no error'],
    ['an error without a word', [''], 'the test failed with an error that says nothing'],
    ['an assertion error and another one', [wrongTotal, 'Error: closed'], wrongTotal],
  ])('takes a test that failed with %s for no proof', (_name, failures, message) => {
    const { root } = report([]);
    const read = (status: 'passed' | 'failed') =>
      readTestReport({
        tree: root,
        files: ['tests/a.test.ts'],
        report: report([file(root, 'tests/a.test.ts', status, status === 'failed' ? failures : [])])
          .path,
        status: status === 'failed' ? 1 : 0,
      });
    const base = read('failed');
    expect(base).toEqual([
      { file: 'tests/a.test.ts', test: 'tests/a.test.ts', outcome: 'error', message },
    ]);
    expect(judgeFixProof({ head: read('passed'), base: [base, base] }).verdict).toBe(
      'base-cannot-run',
    );
  });

  it.each([
    ['failed', 'passed'],
    ['passed', 'failed'],
    ['passed', 'passed'],
  ] as const)(
    'proves nothing from a base run that reports one file twice, as %s and %s',
    (...outcomes) => {
      const { root } = report([]);
      const read = (statuses: readonly ('passed' | 'failed')[]) =>
        readTestReport({
          tree: root,
          files: ['tests/a.test.ts'],
          report: report(statuses.map((status) => file(root, 'tests/a.test.ts', status))).path,
          status: statuses.includes('failed') ? 1 : 0,
        });
      const base = read(outcomes);
      expect(base).toEqual([
        {
          file: 'tests/a.test.ts',
          test: null,
          outcome: 'not-run',
          message: 'Vitest reported it 2 times',
        },
      ]);
      const judge = (...runs: readonly TestEntry[][]) =>
        judgeFixProof({ head: read(['passed']), base: runs }).verdict;
      expect(judge(base, base)).toBe('base-cannot-run');
      expect(judge(read(['failed']), read(['failed']))).toBe('proven');
      expect(judgeFixProof({ head: base, base: [] }).verdict).toBe('head-fails');
    },
  );

  it.each(
    ['candidate', 'first base', 'second base'].flatMap((side) =>
      [
        'omitted',
        'extra',
        'duplicate name',
        'duplicate file',
        'reordered',
        'collection failure',
      ].map((variant) => ({ side, variant })),
    ),
  )(
    'checks assertion inventories beside a proven regression on the $side with $variant results',
    ({ side, variant }) => {
      const repo = repository();
      const regression = 'packages/one/total.test.ts';
      const peer = 'packages/two/peer.test.ts';
      const regressionRun = (passed: boolean): TestEntry => ({
        file: regression,
        test: 'adds amounts',
        outcome: passed ? 'passed' : 'assertion-failed',
        message: passed ? null : wrongTotal,
      });
      const read = (which: string) => {
        const passed = which === 'candidate';
        const result = file(repo.cwd, peer, passed ? 'passed' : 'failed');
        const other = { fullName: 'peer check', status: 'passed', failureMessages: [] };
        const rows = [...result.assertionResults, other];
        const selected = side === which;
        if (selected) {
          if (variant === 'omitted') rows.pop();
          if (variant === 'extra') rows.push({ ...other, fullName: 'extra check' });
          if (variant === 'duplicate name') rows.push(other);
          if (variant === 'reordered') rows.reverse();
        }
        const output =
          selected && variant === 'collection failure'
            ? { ...result, status: 'failed', assertionResults: [], message: 'import failed' }
            : { ...result, assertionResults: rows };
        const results = selected && variant === 'duplicate file' ? [output, output] : [output];
        return [
          regressionRun(passed),
          ...readTestReport({
            tree: repo.cwd,
            files: [peer],
            report: report(results).path,
            status: passed ? 0 : 1,
          }),
        ];
      };
      const judged = judgeFixProof({
        head: read('candidate'),
        base: [read('first base'), read('second base')],
      });
      const admission = reviewFixProof({
        ...judged,
        base: repo.base,
        head: repo.base,
        fixCommits: [],
        exemptions: [],
        logs: [],
      });
      if (variant === 'reordered' || (variant === 'collection failure' && side !== 'candidate')) {
        expect(judged.verdict, variant).toBe('proven');
        expect(admission?.assertion?.file, variant).toBe(regression);
      } else {
        expect(judged.verdict, variant).not.toBe('proven');
        expect(admission, variant).toBeNull();
      }
    },
  );

  it.each(['missing', 'empty', 'uncollected', 'partial', 'collected error'])(
    'checks first-base workspace coverage beside a proven regression with %s evidence',
    (kind) => {
      const repo = repository();
      const names = [
        'tests/integration/total.test.ts',
        'packages/peer/a.test.ts',
        'packages/peer/b.test.ts',
      ];
      const [regression, ...peer] = names;
      const head = names.map(
        (name): TestEntry => ({ file: name, test: name, outcome: 'passed', message: null }),
      );
      const failed: TestEntry = { ...head[0]!, outcome: 'assertion-failed', message: wrongTotal };
      const results = peer.map((name) => file(repo.cwd, name, 'passed'));
      const path = report(
        kind === 'empty'
          ? results.map((item) => ({ ...item, assertionResults: [] }))
          : kind === 'uncollected'
            ? []
            : kind === 'partial'
              ? results.slice(0, 1)
              : results.map((item) => ({
                  ...item,
                  assertionResults: [],
                  status: 'failed',
                  message: 'Import failed',
                })),
      ).path;
      const peerRun = readTestReport({
        tree: repo.cwd,
        files: peer,
        report: kind === 'missing' ? join(repo.cwd, 'absent.json') : path,
        status: 1,
      });
      const verdict = judgeFixProof({ head, base: [[failed, ...peerRun], [failed]] });
      const admission = reviewFixProof({
        ...verdict,
        base: repo.base,
        head: repo.base,
        fixCommits: [],
        exemptions: [],
        logs: [],
      });
      if (kind === 'collected error') {
        expect(verdict.verdict).toBe('proven');
        expect(admission?.assertion?.file).toBe(regression);
      } else {
        expect(verdict.verdict).toBe('base-cannot-run');
        expect(admission).toBeNull();
      }
    },
  );

  it.each(['', '   ', 'same name'])(
    'refuses ambiguous script and proof assertions named %j',
    (name) => {
      const repo = repository();
      const script = 'scripts/ci/total.test.ts';
      const read = (status: 'passed' | 'failed', ambiguous: boolean, reversed = false) => {
        const result = file(repo.cwd, script, status);
        const assertion = { ...result.assertionResults[0]!, fullName: name };
        const other = { fullName: name, status: 'passed', failureMessages: [] };
        const rows = ambiguous && name.trim() ? [other, assertion] : [assertion];
        const input = {
          tree: repo.cwd,
          files: [script],
          report: report([{ ...result, assertionResults: reversed ? rows.toReversed() : rows }])
            .path,
          status: status === 'passed' ? 0 : 1,
        };
        return { input, entries: readTestReport(input) };
      };
      const candidate = read('passed', true);
      const first = read('failed', true);
      const second = read('failed', true, true);
      expect(
        judgeFixProof({ head: candidate.entries, base: [first.entries, second.entries] }).verdict,
      ).toBe('head-fails');
      expect(scriptPasses(candidate.input)).toBeUndefined();
      if (name.trim()) {
        const passing = read('passed', false);
        const failing = read('failed', false);
        for (const base of [
          [first.entries, failing.entries],
          [failing.entries, second.entries],
        ])
          expect(judgeFixProof({ head: passing.entries, base }).verdict).toBe('base-cannot-run');
      }
    },
  );

  it('matches uniquely named assertions even when the result order changes', () => {
    const { root } = report([]);
    const name = 'tests/a.test.ts';
    const read = (status: 'passed' | 'failed', reverse = false) => {
      const result = file(root, name, status);
      const rows = [
        ...result.assertionResults,
        { fullName: 'peer', status: 'passed', failureMessages: [] },
      ];
      return readTestReport({
        tree: root,
        files: [name],
        status: status === 'passed' ? 0 : 1,
        report: report([{ ...result, assertionResults: reverse ? rows.toReversed() : rows }]).path,
      });
    };
    expect(
      judgeFixProof({ head: read('passed'), base: [read('failed'), read('failed', true)] }).verdict,
    ).toBe('proven');
  });

  it('marks every file as an error when Vitest fails without any failing test', () => {
    const { root } = report([]);
    const written = report([file(root, 'tests/a.test.ts', 'passed')]);
    expect(
      readTestReport({ tree: root, files: ['tests/a.test.ts'], report: written.path, status: 1 }),
    ).toContainEqual({
      file: 'tests/a.test.ts',
      test: null,
      outcome: 'error',
      message: 'Vitest exited 1 without a failing test',
    });
  });
});
