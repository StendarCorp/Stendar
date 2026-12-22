import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { processRunning, stopChild } from '../../control/src/resources/process-signal.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';
import { matching } from '../matchers.ts';
import { runningProcess } from '../processes.ts';
import { testLimitProjectProblem } from '../test-limits/keeper.ts';
import { RunningLimits } from '../test-limits/running-limits.ts';

vi.setConfig({ testTimeout: 60_000 });

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
const inRepository = (file: string): string => pathToFileURL(path.join(repositoryRoot, file)).href;

const sharedSetup = `test: { globalSetup: [${JSON.stringify(path.join(repositoryRoot, 'tests/isolated-home.ts'))}], testTimeout: 1_000, hookTimeout: 1_000 }`;
const quickSetup = `test: { globalSetup: ['quick-setup.ts'], testTimeout: 1_000, hookTimeout: 1_000, retry: 2 }`;

const quickSetupFile = `import { keepTestLimits } from ${JSON.stringify(inRepository('tests/test-limits/keeper.ts'))};
import { anchorTestClock } from ${JSON.stringify(inRepository('tests/test-clock-option.ts'))};
export default (project) => {
  const restore = anchorTestClock(process.env);
  const release = keepTestLimits(project, { graceMilliseconds: 1_000, unlimitedWorkMilliseconds: 4_000 });
  return () => { release(); restore(); };
};
`;

const project = (setup: string, files: Readonly<Record<string, string>>): string => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'stendar-test-limits-project-')));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  symlinkSync(path.join(repositoryRoot, 'node_modules'), path.join(directory, 'node_modules'));
  mkdirSync(path.join(directory, 'seen'));
  const entries = {
    'package.json': '{"type":"module"}',
    'vitest.config.ts': `export default { ${setup} };`,
    'quick-setup.ts': quickSetupFile,
    ...files,
  };
  for (const [name, source] of Object.entries(entries)) {
    writeFileSync(path.join(directory, name), source);
  }
  return directory;
};

const runVitest = async (
  directory: string,
  {
    limitMilliseconds = 45_000,
    environment = {},
  }: {
    readonly limitMilliseconds?: number;
    readonly environment?: Readonly<Record<string, string>>;
  } = {},
) => {
  const child = spawn(
    process.execPath,
    [path.join(repositoryRoot, 'node_modules/vitest/vitest.mjs'), 'run', '--root', directory],
    {
      cwd: repositoryRoot,
      env: {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH,
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        ...environment,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  );
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += stripVTControlCharacters(chunk);
    });
  }
  try {
    await once(child, 'close', { signal: AbortSignal.timeout(limitMilliseconds) });
    return { status: child.exitCode, output };
  } catch (cause) {
    throw new Error(`The nested test run did not end within its own deadline.\n${output}`, {
      cause,
    });
  } finally {
    if (child.pid !== undefined) await stopChild(child, { group: true });
  }
};

const seen = (directory: string, name: string): string =>
  readFileSync(path.join(directory, 'seen', name), 'utf8');

const annotations = (output: string): readonly string[] =>
  output
    .split('\n')
    .filter((line) => line.startsWith('::error ') && line.includes('was stopped from outside'))
    .map((line) => line.replaceAll('%0A', '\n').replaceAll('%25', '%'));

const helpers = `import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
const note = (name, text = '') => { writeFileSync(new URL('seen/' + name, import.meta.url), String(text)); };
const block = (milliseconds) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds); };
const pause = (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); });
`;

const forever = 'setInterval(() => {}, 1_000_000)';
const startsDaemon = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(forever)}], { env: {}, detached: true, stdio: 'ignore' });
child.unref();
console.log(child.pid);`;

describe('a test that blocks its own process', () => {
  it('fails under its own name once the program it waits for is ended, and the rest of its file and its cleanup still run', async () => {
    const directory = project(sharedSetup, {
      'waits.test.ts': `${helpers}
let helper;
beforeAll(() => { helper = spawn(process.execPath, ['-e', ${JSON.stringify(forever)}], { stdio: 'ignore' }); });
afterAll(() => { note('cleanup', helper.exitCode === null && helper.signalCode === null); helper.kill('SIGKILL'); });
it('waits for a program that never ends', () => {
  execFileSync('sh', ['-c', 'sleep 600 & wait']);
});
it('runs afterwards', () => { note('afterwards'); });
`,
    });

    const { status, output } = await runVitest(directory);

    expect(status, output).toBe(1);
    expect(output).toMatch(/Tests\s+1 failed \| 1 passed \(2\)/u);
    expect(seen(directory, 'cleanup')).toBe('true');
    expect(existsSync(path.join(directory, 'seen', 'afterwards'))).toBe(true);
    expect(annotations(output)).toEqual([
      matching.stringMatching(
        /^::error file=\S+waits\.test\.ts,.*waits\.test\.ts: "waits for a program that never ends" went on past its own limit of 1 s, so it was stopped from outside\..* the last program it had started, sh, was ended/u,
      ),
    ]);
  });

  it('fails the run even with retries, and leaves nothing it started running and everything else alone', async () => {
    const unrelated = await runningProcess();
    onTestFinished(async () => {
      await stopChild(unrelated.child, { signal: 'SIGKILL' });
    });
    const directory = project(quickSetup, {
      'loops.test.ts': `${helpers}
it('skips itself', ({ skip }) => { skip(); });
it('never gives its process back', () => {
  const child = spawn(process.execPath, ['-e', ${JSON.stringify(forever)}], { stdio: 'ignore', detached: true });
  const orphan = execFileSync('sh', ['-c', 'sleep 600 > /dev/null 2>&1 & echo $!'], { env: { PATH: process.env.PATH } });
  const daemon = execFileSync(process.execPath, ['-e', ${JSON.stringify(startsDaemon)}], { env: { PATH: process.env.PATH } });
  note('started', [process.pid, child.pid, orphan.toString().trim(), daemon.toString().trim()].join(' '));
  for (;;);
});
it('never starts', () => { note('never'); });
`,
      'loads.test.ts': `${helpers}
await new Promise(() => { setInterval(() => {}, 1_000); });
it('never starts', () => { note('never'); });
`,
      'hook.test.ts': `${helpers}
beforeAll(() => { for (;;); });
it('never starts', () => { note('never'); });
`,
      'healthy.test.ts': `${helpers}
it('passes', () => { note('healthy'); });
`,
    });

    const { status, output } = await runVitest(directory);

    expect(status, output).toBe(1);
    expect(output).toMatch(/Test Files\s+1 passed \(4\)/u);
    expect(existsSync(path.join(directory, 'seen', 'never'))).toBe(false);
    const started = seen(directory, 'started').split(' ').map(Number);
    expect(started).toHaveLength(4);
    expect(started.filter((pid) => processRunning(pid))).toEqual([]);
    expect(processRunning(unrelated.recorded)).toBe(true);
    expect(annotations(output).toSorted()).toEqual([
      matching.stringMatching(
        /hook\.test\.ts: a hook outside its tests went on past its own limit/u,
      ),
      matching.stringMatching(
        /loads\.test\.ts: loading or finishing the file went on past the limit for work that has none of its own, 4 s/u,
      ),
      matching.stringMatching(
        /loops\.test\.ts: "never gives its process back" went on past its own limit of 1 s,.* its process was ended with the 3 other processes it had started/u,
      ),
    ]);
  });
});

describe('a test that waits only on its first try', () => {
  it('still fails the run when a retry passes', async () => {
    const directory = project(quickSetup, {
      'retried.test.ts': `${helpers}
let tries = 0;
it('waits on its first try', () => {
  tries += 1;
  if (tries === 1) execFileSync('sleep', ['600']);
});
`,
    });

    const { status, output } = await runVitest(directory);

    expect(output).toMatch(/Tests\s+1 passed \(1\)/u);
    expect(status, output).toBe(1);
    expect(annotations(output)).toEqual([
      matching.stringMatching(/"waits on its first try" .* it had started, sleep, was ended/u),
    ]);
  });
});

describe('a healthy file that blocks its process', () => {
  it('passes with its cleanup for as long as its own limits allow', async () => {
    const directory = project(quickSetup, {
      'slow.test.ts': `${helpers}
beforeAll(() => { block(6_000); }, 8_000);
afterAll(() => { note('cleanup'); });
it('verifies for a long time without yielding', () => { block(7_000); }, 9_000);
describe('back to back', () => {
  it.each([1, 2, 3, 4, 5, 6])('part %i', () => { block(400); });
});
it.concurrent('takes turns with a short test', async () => { await pause(100); block(6_000); }, 9_000);
it.concurrent('is short', async () => { await pause(50); }, 9_000);
`,
    });

    const { status, output } = await runVitest(directory);

    expect(status, output).toBe(0);
    expect(output).toMatch(/Tests\s+9 passed \(9\)/u);
    expect(annotations(output)).toEqual([]);
    expect(existsSync(path.join(directory, 'seen', 'cleanup'))).toBe(true);
  });

  it('keeps its own limit after an earlier hook timed out in its own process and settles late', async () => {
    const directory = project(quickSetup.replace('retry: 2', 'retry: 0'), {
      'late.test.ts': `${helpers}
let prepared = false;
beforeEach(async () => { if (!prepared) { prepared = true; await pause(1_500); } });
afterAll(() => { note('cleanup'); });
it('fails in its hook', () => { note('never'); });
it('starts before that hook settles', async () => { await pause(800); block(7_000); }, 9_000);
`,
    });

    const { status, output } = await runVitest(directory);

    expect(status, output).toBe(1);
    expect(output).toMatch(/Tests\s+1 failed \| 1 passed \(2\)/u);
    expect(output).toContain('Hook timed out in 1000ms');
    expect(annotations(output)).toEqual([]);
    expect(existsSync(path.join(directory, 'seen', 'cleanup'))).toBe(true);
  });
});

describe('what the limits depend on', () => {
  it('leaves a mutation run to the limits that Stryker keeps from outside', async () => {
    const directory = project(sharedSetup, {
      'mutant.test.ts': `${helpers}
it('blocks', () => { block(13_000); });
`,
    });

    const { status, output } = await runVitest(directory, {
      environment: { STRYKER_MUTATOR_WORKER: '0' },
    });

    expect(status, output).toBe(1);
    expect(output).toContain('Test timed out in 1000ms');
    expect(output).not.toContain('stopped from outside');
  });

  it('keeps only the limits inside each process on a platform without /proc', async () => {
    const directory = project(`test: { globalSetup: ['elsewhere.ts'], testTimeout: 1_000 }`, {
      'elsewhere.ts': `import setup from ${JSON.stringify(inRepository('tests/isolated-home.ts'))};
export default async (project) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  try {
    return await setup(project);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
};
`,
      'without-proc.mjs': `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
for (const name of ['readFileSync', 'readdirSync']) {
  const original = fs[name];
  fs[name] = (target, ...options) => {
    if (!String(target).startsWith('/proc')) return original(target, ...options);
    throw Object.assign(new Error('ENOENT: ' + target), { code: 'ENOENT' });
  };
}
syncBuiltinESMExports();
`,
      'elsewhere.test.ts': `${helpers}
it('passes', () => { note('passes'); });
it('blocks', () => { block(13_000); });
it('runs afterwards', () => { note('afterwards'); });
`,
    });

    const { status, output } = await runVitest(directory, {
      environment: {
        NODE_OPTIONS: `--import=${pathToFileURL(path.join(directory, 'without-proc.mjs')).href}`,
      },
    });

    expect(status, output).toBe(1);
    expect(output).toContain('Test timed out in 1000ms');
    expect(output).toContain('1 failed | 2 passed');
    expect(output).not.toContain('stopped from outside');
    expect(seen(directory, 'passes')).toBe('');
    expect(seen(directory, 'afterwards')).toBe('');
  });

  it('fails every test when Vitest no longer has the field that carries each limit', async () => {
    const directory = project(sharedSetup, {
      'rename.mjs': `import { registerHooks } from 'node:module';
registerHooks({
  load: (url, context, next) => {
    const loaded = next(url, context);
    if (!url.includes('/@vitest/runner/')) return loaded;
    return { ...loaded, source: String(loaded.source).replaceAll('_currentTaskTimeout', '_renamedTimeout') };
  },
});
`,
      'passes.test.ts': `${helpers}
it('would pass', () => {});
`,
    });

    const { status, output } = await runVitest(directory, {
      environment: {
        NODE_OPTIONS: `--import=${pathToFileURL(path.join(directory, 'rename.mjs')).href}`,
      },
    });

    expect(status, output).toBe(1);
    expect(output).toContain(
      'This version of Vitest no longer tells its runner about each time limit',
    );
  });

  it('refuses a project that replaces the runner or may ignore the failure', () => {
    expect(testLimitProjectProblem({}, {})).toBeUndefined();
    expect(testLimitProjectProblem({ runner: '/other/runner.ts' }, {})).toContain('test.runner');
    expect(testLimitProjectProblem({}, { dangerouslyIgnoreUnhandledErrors: true })).toContain(
      'can ignore unhandled errors',
    );
    expect(testLimitProjectProblem({}, { onUnhandledError: () => false })).toContain(
      'can ignore unhandled errors',
    );
  });

  it('never moves a running limit forward when it cannot tell which limit ended', () => {
    const limits = new RunningLimits(300);
    limits.begin(1_000, 0);
    limits.begin(100, 0);
    limits.end(50);
    expect(limits.current(50)).toEqual({ limitMilliseconds: 1_000, deadline: 1_000 });
    limits.end(60);
    expect(limits.current(60)).toEqual({ deadline: 360 });
  });
});

it('ends a nested run at its own deadline, with the blocked test process it started', async () => {
  const directory = project('test: { testTimeout: 1_000 }', {
    'blocks.test.ts': `${helpers}
it('blocks', () => { note('blocked', process.pid); block(600_000); });
`,
  });

  await expect(runVitest(directory, { limitMilliseconds: 8_000 })).rejects.toThrow(
    'did not end within its own deadline',
  );

  expect(processRunning(Number(seen(directory, 'blocked')))).toBe(false);
});
