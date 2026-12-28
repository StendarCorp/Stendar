import { spawn, spawnSync } from 'node:child_process';
import fs, {
  copyFileSync,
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
import { syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';

import {
  childExit,
  processRunning,
  recordProcess,
  signalProcess,
  signalProcessGroup,
  stopChild,
  type RecordedProcess,
} from '../../control/src/resources/process-signal.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { exitedProcess, neverAssignedPid, runningProcess } from '../../tests/processes.js';
import { verifyChange } from '../ci/verify-change.ts';
import {
  authoredFilesRunner,
  divergedRepository,
  evidencePath,
  passingRunner,
  passingScan,
} from './verify-change-fixture.ts';
import { deriveCiWorkflows } from '../ci/repository-facts.ts';
import {
  WORKFLOW_PATH,
  mergedCheckoutInUse,
  notChecks,
  processStartTime,
  readStaticChecks,
  removeStaleCheckouts,
  runStaticChecks,
} from '../ci/run-static-checks.ts';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const runnerPath = fileURLToPath(new URL('../ci/run-static-checks.ts', import.meta.url));
const processSignalPath = 'control/src/resources/process-signal.ts';

const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

function fixture(workflow: string) {
  const root = mkdtempSync(join(tmpdir(), 'static-checks-'));
  fixtures.push(root);
  mkdirSync(join(root, 'scripts/ci'), { recursive: true });
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  copyFileSync(runnerPath, join(root, 'scripts/ci/run-static-checks.ts'));
  mkdirSync(join(root, dirname(processSignalPath)), { recursive: true });
  for (const resource of [processSignalPath, 'control/src/resources/termination.ts'])
    copyFileSync(join(repositoryRoot, resource), join(root, resource));
  symlinkSync(join(repositoryRoot, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, '.gitignore'), 'node_modules\n');
  writeFileSync(join(root, WORKFLOW_PATH), workflow);
  return root;
}

function outputs() {
  const directory = mkdtempSync(join(tmpdir(), 'static-checks-out-'));
  fixtures.push(directory);
  return directory;
}

function commit(root: string) {
  const git = (...args: string[]) =>
    spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args], {
      cwd: root,
      encoding: 'utf8',
    });
  git('init', '--quiet');
  git('add', '-A');
  expect(git('commit', '--quiet', '-m', 'fixture').status).toBe(0);
  return root;
}

async function recoveryCheckout() {
  const repo = divergedRepository();
  const directory = mkdtempSync(join(repo.evidenceParent, 'change-'));
  const merged = join(directory, 'merged');
  repo.git('worktree', 'add', '--detach', '--quiet', merged, repo.main);
  const owner = await exitedProcess();
  writeFileSync(
    join(directory, 'owner'),
    JSON.stringify({ ...owner, host: hostname(), space: readlinkSync('/proc/self/ns/pid') }),
  );
  const sweep = () =>
    verifyChange({
      ...repo,
      runner: passingRunner(repo),
      authoredFilesRunner: authoredFilesRunner(passingScan),
    });
  const installed = async (steps: string) => {
    const setup = "      - name: Checkout\n        run: 'true'\n";
    mkdirSync(join(merged, '.github/workflows'), { recursive: true });
    writeFileSync(join(merged, WORKFLOW_PATH), workflowWith(setup, install + steps, setup));
    return runStaticChecks(merged, {}, directory);
  };
  return { repo, directory, merged, sweep, installed };
}

function waitForZombie(pid: number) {
  const wait = spawnSync('bash', [
    '-c',
    'for i in {1..250}; do if grep -q ") Z " "/proc/$1/stat"; then exit 0; fi; sleep 0.01; done; exit 1',
    'observe',
    String(pid),
  ]);
  expect(wait.status).toBe(0);
}

function interceptStat(observe: (pid: number) => Buffer<ArrayBuffer> | undefined) {
  const read = fs.readFileSync;
  const spy = vi
    .spyOn(fs, 'readFileSync')
    .mockImplementation((...args: Parameters<typeof read>) => {
      const match = typeof args[0] === 'string' && /^\/proc\/(\d+)\/stat$/u.exec(args[0]);
      if (match) {
        const result = observe(Number(match[1]));
        if (result !== undefined) return result;
      }
      return read(...args);
    });
  syncBuiltinESMExports();
  return {
    [Symbol.dispose]() {
      spy.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

function withStatFault<T>(pid: number, fault: 'missing' | 'malformed' | 'denied', run: () => T): T {
  using _fault = interceptStat((observed) => {
    if (observed !== pid) return undefined;
    if (fault === 'malformed') return Buffer.from('malformed stat');
    throw Object.assign(new Error('unavailable stat'), {
      code: fault === 'missing' ? 'ENOENT' : 'EACCES',
    });
  });
  return run();
}

const worktrees = (root: string) =>
  spawnSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: root, encoding: 'utf8' })
    .stdout.split('\0')
    .filter((field) => field.startsWith('worktree '));

const install =
  '      - name: Install dependencies\n        run: corepack pnpm install --frozen-lockfile\n';

const workflowWith = (
  secretScan: string,
  pullRequestStatic: string,
  pullRequestModel = "      - run: 'true'\n",
) =>
  `jobs:\n  secret-scan:\n    steps:\n${secretScan}  pull-request-static:\n    steps:\n${pullRequestStatic}  pull-request-model:\n    steps:\n${pullRequestModel}`;

describe('verify:change reads the pull request static checks from ci.yml', () => {
  it('reads the check steps of both pull request jobs and leaves out their setup and the steps verify:change runs itself', () => {
    const names = readStaticChecks(repositoryRoot).map((check) => `${check.job}: ${check.name}`);

    expect(names).toContain('secret-scan: Check open-source readiness classifications');
    expect(names).toContain(
      'pull-request-static: Test the Doctor and MCP documentation against the workspace',
    );
    expect(names).toContain('pull-request-static: Check agent skill sources');
    expect(names).toContain(
      'pull-request-static: Check agent instructions for the names and phrases the pstack manifest forbids',
    );
    expect(names).toContain('pull-request-static: Check the proposed formal model mapping');
    expect(names).not.toContain('pull-request-static: Lint workspace');
    expect(names).not.toContain('pull-request-static: Check the generated daemon log error names');
    expect(names).not.toContain('secret-scan: Scan git history');
  });

  it('counts the dependency install of the pull request static job and no install in the other jobs', () => {
    const installed = readStaticChecks(repositoryRoot).map((check) => [check.job, check.packages]);

    expect(new Set(installed.map((entry) => entry.join(' ')))).toEqual(
      new Set(['secret-scan false', 'pull-request-static true', 'pull-request-model false']),
    );
  });

  it('gives the formal model checks the compared base and head when replaying CI locally', () => {
    const modelChecks = readStaticChecks(repositoryRoot).filter(
      (check) => check.job === 'pull-request-model',
    );

    expect(modelChecks.length).toBeGreaterThan(0);
    for (const check of modelChecks) {
      expect(check.commits, check.name).toEqual({ TURBO_SCM_BASE: 'base', TURBO_SCM_HEAD: 'head' });
    }
  });

  it('leaves out only steps that each pull request job has', () => {
    const workflow = deriveCiWorkflows(repositoryRoot).find(({ path }) => path === WORKFLOW_PATH);
    assert(workflow, `expected workflow ${WORKFLOW_PATH}`);
    for (const [job, skipped] of Object.entries(notChecks)) {
      const definition = workflow.jobs.find(({ id }) => id === job);
      assert(definition, `${WORKFLOW_PATH} must define job ${job}`);
      const names = definition.steps.map((step) => step.name);
      expect(
        Object.keys(skipped).filter((name) => !names.includes(name)),
        job,
      ).toEqual([]);
    }
  });

  it.each([
    ['env', '        env:\n          FOO: ${{ steps.scope.outputs.foo }}\n', 'env FOO'],
    ['if', "        if: runner.os == 'Linux'\n", 'if'],
    ['working-directory', '        working-directory: control\n', 'working-directory'],
    ['continue-on-error', '        continue-on-error: true\n', 'continue-on-error'],
    ['shell', '        shell: sh\n', 'shell'],
    ['an expression', '', 'an expression in run', 'echo ${{ github.sha }}'],
  ])(
    'refuses a check step whose %s a local run cannot reproduce',
    (_setting, settings, refused, run = 'corepack pnpm check:foo') => {
      const root = fixture(
        workflowWith(
          "      - run: 'true'\n",
          `      - name: Check foo\n${settings}        run: ${run}\n`,
        ),
      );

      expect(() => readStaticChecks(root)).toThrow(
        `pull-request-static step "Check foo" sets ${refused},`,
      );
    },
  );

  it('refuses an action step that notChecks does not list, and job defaults', () => {
    expect(() =>
      readStaticChecks(
        fixture(
          workflowWith(
            "      - run: 'true'\n",
            '      - name: Check foo\n        uses: foo/check@v1\n',
          ),
        ),
      ),
    ).toThrow('pull-request-static step "Check foo" sets uses, no run,');
    expect(() =>
      readStaticChecks(
        fixture(
          workflowWith(
            "      - run: 'true'\n",
            "      - name: Check foo\n        run: 'true'\n",
          ).replace(
            '  pull-request-static:\n',
            '  pull-request-static:\n    defaults:\n      run:\n        working-directory: control\n',
          ),
        ),
      ),
    ).toThrow('pull-request-static step "Check foo" sets defaults on its workflow or job,');
  });

  it('gives a check step the compared base and head commits its env names, and fails it without them', () => {
    const out = outputs();
    const root = commit(
      fixture(
        workflowWith(
          "      - run: 'true'\n",
          "      - run: 'true'\n",
          `      - name: Compare commits\n        env:\n          BASE_SHA: \${{ github.event.pull_request.base.sha }}\n          HEAD_SHA: \${{ github.event.pull_request.head.sha }}\n        run: echo "$BASE_SHA..$HEAD_SHA" > ${out}/compared\n`,
        ),
      ),
    );
    const run = (...commits: string[]) =>
      spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts', ...commits], {
        cwd: root,
        encoding: 'utf8',
      });

    const missing = run();
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain('Compare commits needs the compared base and head commit');

    expect(run('base-sha', 'head-sha').status).toBe(0);
    expect(readFileSync(join(out, 'compared'), 'utf8')).toBe('base-sha..head-sha\n');
  });

  it('runs each check step with pnpm told not to install, as the CI job runs it after its own install', () => {
    const root = commit(
      fixture(
        workflowWith(
          "      - run: 'true'\n",
          `${install}      - name: Reads the install setting\n        run: echo "$pnpm_config_verify_deps_before_run" > setting\n`,
        ),
      ),
    );
    const { pnpm_config_verify_deps_before_run: _inherited, ...environment } = process.env;

    const result = spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts'], {
      cwd: root,
      encoding: 'utf8',
      env: environment,
    });

    expect(result.status).toBe(0);
    expect(readFileSync(join(root, 'setting'), 'utf8')).toBe('false\n');
  });

  it.each([
    ['runs the plain install', '', ''],
    [
      'changes the install environment',
      '        env:\n          CC: false\n',
      '; Uses the package',
    ],
    ['skips the install', '        if: false\n', '; Uses the package'],
    ['lets the install fail', '        continue-on-error: true\n', '; Uses the package'],
  ])(
    'runs a check step in a clean checkout with no dependencies until its job %s, as in CI',
    (_case, settings, failsAfter) => {
      const root = fixture(
        workflowWith(
          '      - name: Mentions an install\n        run: if false; then corepack pnpm install --frozen-lockfile; fi\n      - name: Needs a package\n        run: node scripts/check.mjs\n      - name: Runs an installed tool\n        run: node_modules/.bin/oxlint --version\n      - name: Runs a tool on the path\n        run: oxlint --version\n',
          `      - name: Runs before the install\n        run: node scripts/check.mjs\n      - name: Install dependencies\n${settings}        run: corepack pnpm install --frozen-lockfile\n      - name: Uses the package\n        run: node scripts/check.mjs\n`,
        ),
      );
      writeFileSync(
        join(root, 'scripts/check.mjs'),
        "import { load } from 'js-yaml';\n\nload('[]');\n",
      );
      commit(root);

      const result = spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts'], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: [join(root, 'node_modules/.bin'), process.env.PATH].join(delimiter),
          NODE_PATH: join(root, 'node_modules'),
        },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Cannot find package 'js-yaml'");
      expect(result.stdout).toContain(
        `static checks failed: Needs a package; Runs an installed tool; Runs a tool on the path; Runs before the install${failsAfter}\n`,
      );
      expect(worktrees(root)).toHaveLength(1);
    },
  );

  it.each([
    [
      'the checkout has tracked edits',
      (root: string) => writeFileSync(join(root, '.gitignore'), 'node_modules\nedit\n'),
      false,
      'has tracked edits that are not committed',
    ],
    [
      'the checkout is not a git checkout',
      () => undefined,
      true,
      'is not the top of a git checkout',
    ],
  ])(
    'fails the check steps before the install when %s, and leaves no clean checkout behind',
    (_case, change, bare, message) => {
      const temporary = outputs();
      const root = fixture(
        workflowWith(
          '      - name: Checks the commit\n        run: exit 0\n',
          "      - run: 'true'\n",
        ),
      );
      if (!bare) commit(root);
      change(root);

      const result = spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts'], {
        cwd: root,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, TMPDIR: temporary },
      });

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(message);
      expect(result.stdout).toContain('static checks failed: Checks the commit');
      expect(readdirSync(temporary)).toEqual([]);
    },
  );

  it('fails the check steps before the install when the clean checkout can reach installed packages', () => {
    const temporary = outputs();
    symlinkSync(join(repositoryRoot, 'node_modules'), join(temporary, 'node_modules'));
    mkdirSync(join(temporary, 'tmp'));
    const root = commit(
      fixture(
        workflowWith(
          '      - name: Checks the commit\n        run: exit 0\n',
          "      - run: 'true'\n",
        ),
      ),
    );

    const result = spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts'], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH,
        TMPDIR: join(temporary, 'tmp'),
      },
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `the clean checkout can reach ${join(temporary, 'node_modules')}`,
    );
    expect(readdirSync(join(temporary, 'tmp'))).toEqual([]);
    expect(worktrees(root)).toHaveLength(1);
  });

  it('removes all clean checkouts a killed run left behind, and keeps every checkout it cannot prove is its own and dead', async () => {
    const temporary = outputs();
    const root = commit(
      fixture(
        workflowWith(
          '      - run: echo scan-started $$ && exec sleep 30\n',
          '      - run: echo static-started $$ && exec sleep 30\n',
          '      - run: echo model-started $$ && exec sleep 30\n',
        ),
      ),
    );
    const { pid: dead, startTime: deadStart } = await exitedProcess();
    const space = readlinkSync('/proc/self/ns/pid');
    const leftover = (name: string, owner: object, parent = temporary, ...lock: string[]) => {
      const directory = join(parent, name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'owner'), JSON.stringify(owner));
      spawnSync(
        'git',
        ['worktree', 'add', ...lock, '--detach', '--quiet', join(directory, 'checkout'), 'HEAD'],
        { cwd: root },
      );
      return name;
    };
    const liveStart = processStartTime(process.pid);
    leftover(
      'stendar-static-checks-locked',
      { pid: dead, startTime: deadStart, host: hostname(), space },
      temporary,
      '--lock',
    );
    leftover('stendar-static-checks-unrecorded', {
      pid: neverAssignedPid(),
      host: hostname(),
      space,
    });
    const starting = leftover('stendar-static-checks-starting', {
      pid: dead,
      startTime: deadStart,
      host: hostname(),
      space,
    });
    writeFileSync(join(temporary, starting, 'active-group'), 'starting');
    const kept = [
      starting,
      leftover('stendar-static-checks-live', {
        pid: process.pid,
        startTime: liveStart,
        host: hostname(),
        space,
      }),
      leftover('stendar-static-checks-unrecorded-live', {
        pid: process.pid,
        host: hostname(),
        space,
      }),
      leftover('stendar-static-checks-foreign', {
        pid: dead,
        startTime: deadStart,
        host: hostname(),
        space: 'pid:[1]',
      }),
      leftover('stendar-static-checks-elsewhere', {
        pid: dead,
        startTime: deadStart,
        host: `${hostname()}-other`,
        space,
      }),
    ];
    const plain = join(temporary, 'stendar-static-checks-plain');
    mkdirSync(join(plain, 'checkout'), { recursive: true });
    writeFileSync(
      join(plain, 'owner'),
      JSON.stringify({ pid: dead, startTime: deadStart, host: hostname(), space }),
    );
    const tricky = `a\nworktree ${temporary}`;
    leftover(
      'stendar-static-checks-plain',
      { pid: process.pid, startTime: liveStart, host: hostname(), space },
      join(temporary, tricky),
    );
    const killed = spawn(process.execPath, ['scripts/ci/run-static-checks.ts'], {
      cwd: root,
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, TMPDIR: temporary },
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: true,
    });
    const leader = killed.pid === undefined ? undefined : recordProcess(killed.pid);
    if (leader === undefined) {
      throw new Error(
        'the static checks run has no pid, or exited before its process was recorded',
      );
    }
    const exited = new Promise((done) => {
      killed.on('exit', done);
    });
    const steps: RecordedProcess[] = [];
    let output = '';
    killed.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    try {
      await expect
        .poll(() => output.match(/-started [0-9]+\n/gu)?.length, { timeout: 5_000 })
        .toBe(3);
      for (const [, pid] of output.matchAll(/-started ([0-9]+)\n/gu)) {
        const step = recordProcess(Number(pid));
        assert(step);
        steps.push(step);
      }
      const markers = steps.map(({ pid }) =>
        join(dirname(readlinkSync(`/proc/${pid}/cwd`)), 'active-group'),
      );
      await expect
        .poll(() => markers.map((marker) => readFileSync(marker, 'utf8')), { timeout: 5_000 })
        .toEqual(steps.map(({ pid }) => String(pid)));
      signalProcess(leader, 'SIGKILL');
      await exited;
      expect(worktrees(root)).toHaveLength(10);
      writeFileSync(
        join(root, WORKFLOW_PATH),
        workflowWith('      - name: Passes\n        run: exit 0\n', "      - run: 'true'\n"),
      );
      commit(root);
      const concurrent = spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts'], {
        cwd: root,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, TMPDIR: temporary },
      });
      expect(concurrent.status).toBe(0);
      expect(worktrees(root)).toHaveLength(10);
    } finally {
      signalProcessGroup(leader, 'SIGKILL');
      for (const step of steps) signalProcess(step, 'SIGKILL');
      await exited;
    }
    await expect.poll(() => steps.some(processRunning)).toBe(false);

    const result = spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, TMPDIR: temporary },
    });

    expect(result.status).toBe(0);
    expect(readdirSync(temporary).sort()).toEqual(
      [tricky.split('/')[0], ...kept, basename(plain)].sort(),
    );
    expect(readdirSync(join(plain, 'checkout'))).toEqual([]);
    expect(worktrees(root)).toHaveLength(7);
  });

  it('keeps a checkout with a live owner when the recorded start time cannot be checked', async () => {
    const repo = divergedRepository();
    const parent = outputs();
    const checkout = join(parent, 'checkout');
    repo.git('worktree', 'add', '--detach', '--quiet', checkout, repo.main);
    const { child, recorded } = await runningProcess();
    const sweep = () => removeStaleCheckouts(repo.cwd, (directory) => directory === checkout);
    try {
      writeFileSync(
        join(parent, 'owner'),
        JSON.stringify({ ...recorded, host: hostname(), space: readlinkSync('/proc/self/ns/pid') }),
      );
      withStatFault(recorded.pid, 'missing', sweep);
      expect(processRunning(recorded)).toBe(true);
      expect(worktrees(repo.cwd)).toContain('worktree ' + checkout);
    } finally {
      await stopChild(child);
    }
    sweep();
    expect(worktrees(repo.cwd)).toHaveLength(1);
  }, 30_000);

  it('removes a clean checkout whose recorded owner PID now belongs to a process with another start time', () => {
    const temporary = outputs();
    const root = commit(
      fixture(workflowWith('      - name: Passes\n        run: exit 0\n', "      - run: 'true'\n")),
    );
    const directory = join(temporary, 'stendar-static-checks-reused');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, 'owner'),
      JSON.stringify({
        pid: process.pid,
        startTime: `${processStartTime(process.pid)}0`,
        host: hostname(),
        space: readlinkSync('/proc/self/ns/pid'),
      }),
    );
    spawnSync(
      'git',
      ['worktree', 'add', '--detach', '--quiet', join(directory, 'checkout'), 'HEAD'],
      {
        cwd: root,
      },
    );
    expect(worktrees(root)).toHaveLength(2);

    const result = spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, TMPDIR: temporary },
    });

    expect(result.status, result.stdout).toBe(0);
    expect(readdirSync(temporary)).toEqual([]);
    expect(worktrees(root)).toHaveLength(1);
  });

  it('stops active checks and their descendants on runner-only termination before removing checkouts', async () => {
    const out = outputs();
    const step = (name: string) => `      - name: ${name}
        run: |
          sleep 30 &
          echo "$$ $!" > "${out}/${name}"
          wait
      - run: touch "${out}/late"
`;
    const root = commit(fixture(workflowWith(step('scan'), step('static'), step('model'))));
    const child = spawn(process.execPath, ['scripts/ci/run-static-checks.ts'], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
    });
    const leader = child.pid && recordProcess(child.pid);
    assert(leader);
    const exited = childExit(child);
    const active: RecordedProcess[] = [];
    try {
      for (const name of ['scan', 'static', 'model']) {
        const file = join(out, name);
        await expect
          .poll(() => (existsSync(file) ? readFileSync(file, 'utf8') : ''), { timeout: 5_000 })
          .toMatch(/^[1-9]\d* [1-9]\d*\n$/u);
        for (const pid of readFileSync(file, 'utf8').trim().split(' ')) {
          const owned = recordProcess(Number(pid));
          assert(owned);
          active.push(owned);
        }
      }
      signalProcess(leader, 'SIGTERM');
      const status = await exited;
      expect(active.filter(processRunning)).toEqual([]);
      expect(status).toEqual({ code: 143, signal: null });
      expect(readdirSync(out).sort()).toEqual(['model', 'scan', 'static']);
      expect(worktrees(root)).toHaveLength(1);
    } finally {
      signalProcessGroup(leader, 'SIGKILL');
      for (const owned of active) signalProcess(owned, 'SIGKILL');
      await exited;
    }
  });

  it('keeps the checkout and blocks the next step after a normal exit with an unobservable surviving descendant', async () => {
    const { repo, directory, merged, sweep, installed } = await recoveryCheckout();
    const worker = join(directory, 'worker');
    const next = join(directory, 'next');
    const marker = join(directory, 'active-group-checks');
    const steps = `      - name: Start a background worker
        run: |
          sleep 45 </dev/null >/dev/null 2>&1 &
          echo "$$ $!" > "${worker}"
      - name: Next step
        run: touch "${next}"
`;
    const interrupted = async () => {
      const read = fs.readFileSync;
      let member: number | undefined;
      using _fault = interceptStat((pid) => {
        if (member === undefined && existsSync(worker)) {
          member = Number(read(worker, 'utf8').trim().split(' ')[1]);
        }
        return pid === member ? Buffer.from('malformed stat') : undefined;
      });
      return await installed(steps);
    };
    try {
      const failure = await interrupted().catch((cause: unknown) => cause);
      const [group, pid] = readFileSync(worker, 'utf8').trim().split(' ');
      const owned = recordProcess(Number(pid));
      assert(owned);
      expect(existsSync(next)).toBe(false);
      expect(readFileSync(marker, 'utf8')).toBe(group);
      assert(failure instanceof Error);
      expect(failure.message).toMatch(/group.*exit/u);
      expect(sweep().reason).toBe('full-verifier-passed');
      expect(worktrees(repo.cwd)).toContain('worktree ' + merged);
      expect(processRunning(owned)).toBe(true);
    } finally {
      if (existsSync(worker)) {
        const owned = recordProcess(Number(readFileSync(worker, 'utf8').trim().split(' ')[1]));
        if (owned) {
          signalProcess(owned, 'SIGTERM');
          await expect.poll(() => processRunning(owned)).toBe(false);
        }
      }
    }
    expect(sweep().reason).toBe('full-verifier-passed');
    expect(worktrees(repo.cwd)).toHaveLength(1);
  }, 30_000);

  it('never overwrites an unresolved group to start a new step', async () => {
    const { directory, installed } = await recoveryCheckout();
    const marker = join(directory, 'active-group-checks');
    const next = join(directory, 'next');
    writeFileSync(marker, 'starting');
    const failure = await installed(`      - name: New step
        run: touch "${next}"
`).catch((cause: unknown) => cause);
    expect(existsSync(next)).toBe(false);
    expect(readFileSync(marker, 'utf8')).toBe('starting');
    assert(failure instanceof Error);
    expect(failure.message).toMatch(/EEXIST/u);
  }, 30_000);

  it.each([1, 2])(
    'retains the checkout when scan expires during observation %i',
    async (sample) => {
      const { repo, directory, merged, sweep } = await recoveryCheckout();
      const stopped = spawn('true', { detached: true, stdio: 'ignore' });
      const pid = stopped.pid;
      assert(pid);
      const closed = childExit(stopped);
      const marker = join(directory, 'active-group-tests');
      try {
        waitForZombie(pid);
        writeFileSync(marker, String(pid));
        let elapsed = 0;
        let samples = 0;
        let lateReads = 0;
        const expired = () => {
          using _time = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
          using _stat = interceptStat((observed) => {
            if (elapsed) lateReads++;
            if (observed === pid && ++samples === sample) elapsed = 2_001;
            return undefined;
          });
          return mergedCheckoutInUse(merged);
        };
        expect(expired()).toBe(true);
        expect(samples).toBe(sample);
        expect(lateReads).toBe(0);
        expect(readFileSync(marker, 'utf8')).toBe(String(pid));
        expect(worktrees(repo.cwd)).toContain('worktree ' + merged);
      } finally {
        await closed;
      }
      expect(sweep().reason).toBe('full-verifier-passed');
      expect(worktrees(repo.cwd)).toHaveLength(1);
    },
    30_000,
  );

  it('rechecks a stopped group as unrelated processes disappear during checkout recovery', async () => {
    const { repo, directory, sweep } = await recoveryCheckout();
    const child = join(directory, 'unrelated');
    const other = spawn(
      'bash',
      ['-c', 'for i in {1..4}; do sleep 45 & echo $!; done > "$1"; wait', 'other', child],
      {
        detached: true,
        stdio: 'ignore',
      },
    );
    try {
      const children = () =>
        existsSync(child) ? readFileSync(child, 'utf8').trim().split('\n') : [];
      await expect.poll(children).toHaveLength(4);
      const unrelated = new Map(
        children().map((value) => {
          const record = recordProcess(Number(value));
          assert(record);
          return [record.pid, record];
        }),
      );
      const stopped = spawn('true', { detached: true, stdio: 'ignore' });
      const pid = stopped.pid;
      assert(pid);
      const closed = childExit(stopped);
      try {
        waitForZombie(pid);
        writeFileSync(join(directory, 'active-group-tests'), String(pid));
        using _fault = interceptStat((observed) => {
          const record = unrelated.get(observed);
          if (!record) return undefined;
          unrelated.delete(observed);
          signalProcess(record, 'SIGTERM');
          const wait = spawnSync('bash', [
            '-c',
            'for i in {1..250}; do if ! test -d "/proc/$1"; then exit 0; fi; sleep 0.01; done; exit 1',
            'observe',
            String(record.pid),
          ]);
          expect(wait.status).toBe(0);
          return undefined;
        });
        expect(sweep().reason).toBe('full-verifier-passed');
        expect(unrelated.size).toBe(0);
        expect(worktrees(repo.cwd)).toHaveLength(1);
      } finally {
        await closed;
      }
    } finally {
      await stopChild(other, { group: true });
    }
  }, 30_000);

  it('retains a checkout when a group turns over between enumeration and observation', async () => {
    const { repo, directory, merged, sweep } = await recoveryCheckout();
    const successor = join(directory, 'successor');
    const leader = spawn(
      'bash',
      [
        '-c',
        'read -r start; sleep 45 </dev/null >/dev/null 2>&1 & echo $! > "$1"',
        'handoff',
        successor,
      ],
      {
        cwd: merged,
        detached: true,
        stdio: ['pipe', 'ignore', 'ignore'],
      },
    );
    const pid = leader.pid;
    assert(pid);
    const closed = childExit(leader);
    writeFileSync(join(directory, 'active-group-tests'), String(pid));
    let switched = false;
    const duringHandoff = () => {
      using _handoff = interceptStat((observed) => {
        if (observed !== pid || switched) return undefined;
        switched = true;
        leader.stdin.end('start\n');
        waitForZombie(pid);
        return undefined;
      });
      return sweep();
    };
    try {
      expect(duringHandoff().reason).toBe('full-verifier-passed');
      expect(switched).toBe(true);
      const member = recordProcess(Number(readFileSync(successor, 'utf8')));
      assert(member);
      expect(worktrees(repo.cwd)).toContain('worktree ' + merged);
      await closed;
      expect(sweep().reason).toBe('full-verifier-passed');
      expect(processRunning(member)).toBe(true);
      expect(worktrees(repo.cwd)).toContain('worktree ' + merged);
    } finally {
      await stopChild(leader, { group: true });
    }
    expect(sweep().reason).toBe('full-verifier-passed');
    expect(worktrees(repo.cwd)).toHaveLength(1);
  }, 30_000);

  it('retains a merged checkout while either installed worker survives its killed runner', async () => {
    const repo = divergedRepository();
    const out = outputs();
    const step = (name: string, file: string) => `      - name: ${name}
        run: |
          printf '%s' "$$" > "${out}/${file}"
          if test "${file}" = checks; then
            for lane in checks tests; do
              for i in {1..200}; do
                if test -s "${out}/$lane" && cmp -s "${out}/$lane" "../active-group-$lane"; then break; fi
                sleep 0.02
              done
              cmp "${out}/$lane" "../active-group-$lane"
            done
            grep -aq 'scripts/ci/run-static-checks.ts' "/proc/$PPID/cmdline"
            kill -KILL "$PPID"
          fi
          exec "${process.execPath}" -e '
            const deadline = Date.now() + 15000;
            const timer = setInterval(() => {
              if (Date.now() >= deadline || require("node:fs").existsSync(process.argv[1])) clearInterval(timer);
            }, 30);
          ' "${out}/${file}-done"
`;
    const setup = "      - name: Checkout\n        run: 'true'\n";
    repo.write(
      WORKFLOW_PATH,
      workflowWith(
        setup,
        install +
          step('Installed check', 'checks') +
          step('Test the Doctor and MCP documentation against the workspace', 'tests'),
        setup,
      ),
    );
    for (const path of [
      'scripts/ci/run-static-checks.ts',
      processSignalPath,
      'control/src/resources/termination.ts',
    ])
      repo.write(path, readFileSync(join(repositoryRoot, path), 'utf8'));
    const head = repo.commit();
    const verify = () =>
      verifyChange({
        ...repo,
        head,
        installRunner: ({ cwd }) => {
          symlinkSync(join(repositoryRoot, 'node_modules'), join(cwd, 'node_modules'));
          return { status: 0 };
        },
        staticChecksRunner: undefined,
        authoredFilesRunner: authoredFilesRunner(passingScan),
      });
    const release = (worker: string) => writeFileSync(join(out, worker + '-done'), '');
    const { pid, startTime } = await exitedProcess();
    try {
      const result = verify();
      expect(result.reason).toBe('static-checks-failed');
      const directory = dirname(evidencePath(result.evidence.summary));
      const merged = join(directory, 'merged');
      expect(worktrees(repo.cwd)).toContain('worktree ' + merged);
      const observed = (worker: string) =>
        recordProcess(Number(readFileSync(join(out, worker), 'utf8')));
      const checks = observed('checks');
      const tests = observed('tests');
      assert(checks && tests);
      expect(readFileSync(join(directory, 'active-group-checks'), 'utf8')).toBe(String(checks.pid));
      expect(readFileSync(join(directory, 'active-group-tests'), 'utf8')).toBe(String(tests.pid));
      writeFileSync(
        join(directory, 'owner'),
        JSON.stringify({
          pid,
          startTime,
          host: hostname(),
          space: readlinkSync('/proc/self/ns/pid'),
        }),
      );
      repo.git('checkout', '--quiet', '--detach', repo.head);
      const sweep = () =>
        verifyChange({
          ...repo,
          runner: passingRunner(repo),
          authoredFilesRunner: authoredFilesRunner(passingScan),
        });
      release('checks');
      await expect.poll(() => processRunning(checks)).toBe(false);
      expect(sweep().reason).toBe('full-verifier-passed');
      expect(processRunning(tests)).toBe(true);
      expect(worktrees(repo.cwd)).toContain('worktree ' + merged);
      for (const fault of ['missing', 'malformed', 'denied'] as const) {
        expect(withStatFault(tests.pid, fault, sweep).reason).toBe('full-verifier-passed');
        expect(processRunning(tests)).toBe(true);
        expect(worktrees(repo.cwd), fault).toContain('worktree ' + merged);
      }
      release('tests');
      await expect.poll(() => processRunning(tests)).toBe(false);
      expect(sweep().reason).toBe('full-verifier-passed');
      expect(worktrees(repo.cwd)).toHaveLength(1);
    } finally {
      release('tests');
      release('checks');
    }
  }, 30_000);

  it('waits for concurrent installed checks after a step receives a signal and orders failures', () => {
    const out = outputs();
    const root = commit(
      fixture(
        workflowWith(
          "      - run: 'true'\n",
          `      - name: Install dependencies
        run: corepack pnpm install --frozen-lockfile
      - name: Installed check
        run: |
          touch "${out}/ready"
          for i in {1..100}; do
            if test -e "${out}/tests"; then touch "${out}/overlap"; exit 1; fi
            sleep 0.02
          done
          exit 2
      - name: Test the Doctor and MCP documentation against the workspace
        run: |
          touch "${out}/tests"
          kill -TERM $$
      - name: Final step
        run: touch "${out}/finished"
`,
        ),
      ),
    );
    const result = spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'static checks failed: Installed check; Test the Doctor and MCP documentation against the workspace\n',
    );
    expect(readdirSync(out).sort()).toEqual(['finished', 'overlap', 'ready', 'tests']);
    expect(worktrees(root)).toHaveLength(1);
  });

  it('overlaps independent clean checkouts, waits for every job and reports failures in workflow order', () => {
    const out = outputs();
    const root = commit(
      fixture(
        workflowWith(
          `      - name: First job
        run: |
          touch "${out}/ready"
          for i in {1..100}; do
            if test -e "${out}/peer"; then touch "${out}/overlap"; exit 1; fi
            sleep 0.02
          done
          exit 2
      - name: Final step
        run: touch "${out}/finished"
`,
          "      - run: 'true'\n",
          `      - name: Second job
        run: |
          for i in {1..100}; do
            if test -e "${out}/ready"; then touch "${out}/peer"; exit 3; fi
            sleep 0.02
          done
          exit 4
`,
        ),
      ),
    );
    const result = spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('static checks failed: First job; Second job\n');
    expect(readdirSync(out).sort()).toEqual(['finished', 'overlap', 'peer', 'ready']);
    expect(worktrees(root)).toHaveLength(1);
  });

  it('runs every check step, names each one that failed, and exits non-zero', () => {
    const out = outputs();
    const root = commit(
      fixture(
        workflowWith(
          '      - name: Fails first\n        run: exit 3\n      - name: Fails in a pipe\n        shell: bash\n        run: false | true\n',
          `      - name: Passes\n        run: touch ${out}/passed\n`,
        ),
      ),
    );

    const result = spawnSync(process.execPath, ['scripts/ci/run-static-checks.ts'], {
      cwd: root,
      encoding: 'utf8',
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('static checks failed: Fails first; Fails in a pipe\n');
    expect(readFileSync(join(out, 'passed'), 'utf8')).toBe('');
  });
});
