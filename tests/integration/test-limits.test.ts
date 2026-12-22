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
import {
  processMayRun,
  processRunning,
  recordProcess,
  signalProcess,
  signalProcessGroup,
  stopChild,
  type RecordedProcess,
} from '../../control/src/resources/process-signal.ts';
import { requireLane } from '../applicability.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';
import { matching } from '../matchers.ts';
import { runningProcess } from '../processes.ts';
import { ownedForksName, ownedTestProcessProblem } from '../test-limits/owned-forks.ts';

vi.setConfig({ testTimeout: 60_000 });

const repositoryRoot = path.resolve(import.meta.dirname, '../..');
const inRepository = (file: string): string =>
  JSON.stringify(pathToFileURL(path.join(repositoryRoot, file)).href);

const sharedSetup = JSON.stringify(path.join(repositoryRoot, 'tests/isolated-home.ts'));
const quickPool = `ownedForks({ quietMilliseconds: 3_000, marginMilliseconds: 1_000, cleanupMilliseconds: 3_000 })`;

interface Setup {
  readonly pool?: string;
  readonly globalSetup?: string;
  readonly more?: string;
}

const project = (
  files: Readonly<Record<string, string>>,
  { pool = quickPool, globalSetup = sharedSetup, more = '' }: Setup = {},
): string => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'stendar-test-limits-project-')));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  symlinkSync(path.join(repositoryRoot, 'node_modules'), path.join(directory, 'node_modules'));
  mkdirSync(path.join(directory, 'seen'));
  const entries = {
    'package.json': '{"type":"module"}',
    'vitest.config.ts': `import { ownedForks } from ${inRepository('tests/test-limits/owned-forks.ts')};
export default { test: { pool: ${pool}, globalSetup: [${globalSetup}], testTimeout: 1_000, hookTimeout: 1_000, ${more} } };
`,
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
    during,
  }: {
    readonly limitMilliseconds?: number;
    readonly environment?: Readonly<Record<string, string>>;
    readonly during?: (run: RecordedProcess) => Promise<void>;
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
  const closed = once(child, 'close');
  try {
    const recorded = child.pid === undefined ? undefined : recordProcess(child.pid);
    if (during !== undefined && recorded !== undefined) await during(recorded);
    await once(child, 'close', { signal: AbortSignal.timeout(limitMilliseconds) });
    return { status: child.exitCode, output };
  } catch (cause) {
    await stopChild(child, { signal: 'SIGKILL', group: process.platform === 'linux' });
    await closed;
    throw new Error(`The nested test run did not end within its own deadline.\n${output}`, {
      cause,
    });
  }
};

const preload = (directory: string, name: string): Readonly<Record<string, string>> => ({
  NODE_OPTIONS: `--import=${pathToFileURL(path.join(directory, name)).href}`,
});

const rewritingVitest = (module: string, from: string, to: string): string =>
  `import { registerHooks } from 'node:module';
registerHooks({
  load: (url, context, next) => {
    const loaded = next(url, context);
    if (!url.includes(${JSON.stringify(module)})) return loaded;
    return { ...loaded, source: String(loaded.source).replaceAll(${JSON.stringify(from)}, ${JSON.stringify(to)}) };
  },
});
`;

const seen = (directory: string, name: string): string =>
  readFileSync(path.join(directory, 'seen', name), 'utf8');

const annotations = (output: string): readonly string[] =>
  output
    .split('\n')
    .filter((line) => line.startsWith('::error '))
    .toSorted();

const helpers = `import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
const note = (name, text = '') => { writeFileSync(new URL('seen/' + name, import.meta.url), String(text)); };
const block = (milliseconds) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds); };
const pause = (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); });
`;

const passes = `${helpers}
it('passes', () => { note('healthy'); });
`;

const forever = 'setInterval(() => {}, 1_000_000)';
const startsDaemon = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(forever)}], { env: {}, detached: true, stdio: 'ignore' });
child.unref();
console.log(child.pid);`;

const withoutProc = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const existsSync = fs.existsSync;
fs.existsSync = (target) => !String(target).startsWith('/proc') && existsSync(target);
for (const name of ['readFileSync', 'readdirSync']) {
  const original = fs[name];
  fs[name] = (target, ...options) => {
    if (!String(target).startsWith('/proc')) return original(target, ...options);
    throw Object.assign(new Error('ENOENT: ' + target), { code: 'ENOENT' });
  };
}
syncBuiltinESMExports();
`;

describe('a test file that makes no progress', () => {
  it('is named and stopped on any platform, and fails the run although the other files pass', async () => {
    const directory = project(
      {
        'without-proc.mjs': withoutProc,
        'blocks.test.ts': `${helpers}
it('never gives its process back', () => { for (;;); });
it('never starts', () => { note('never'); });
`,
        'loads.test.ts': `${helpers}
await new Promise(() => { setInterval(() => {}, 1_000); });
it('never starts', () => { note('never'); });
`,
        'hook.test.ts': `${helpers}
beforeAll(() => { block(600_000); });
it('never starts', () => { note('never'); });
`,
        'retried.test.ts': `${helpers}
let tries = 0;
it('waits on its first try', () => { tries += 1; if (tries === 1) block(600_000); });
`,
        'healthy.test.ts': passes,
      },
      { more: 'retry: 2' },
    );

    const { status, output } = await runVitest(directory, {
      environment: preload(directory, 'without-proc.mjs'),
    });

    expect(status, output).toBe(1);
    expect(output).toMatch(/Test Files\s+1 passed \(5\)/u);
    expect(existsSync(path.join(directory, 'seen', 'never'))).toBe(false);
    expect(annotations(output)).toEqual([
      matching.stringMatching(
        /^::error file=\S+blocks\.test\.ts,.*blocks\.test\.ts: "never gives its process back" went on past its own time limit and made no progress for 3 s, so its process was stopped from outside\./u,
      ),
      matching.stringMatching(
        /hook\.test\.ts: loading the file, or work outside its tests, made no progress for 3 s/u,
      ),
      matching.stringMatching(
        /loads\.test\.ts: loading the file, or work outside its tests, made no progress for 3 s/u,
      ),
      matching.stringMatching(/retried\.test\.ts: "waits on its first try" went on past/u),
    ]);
    expect(output).toContain('This system has no /proc to find them in.');
  });

  it('takes the programs it started with it, leaves every other program alone, and names one it cannot be sure of', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'programs a test file left behind are found through /proc',
    });
    const unrelated = await runningProcess();
    onTestFinished(async () => {
      await stopChild(unrelated.child, { signal: 'SIGKILL' });
    });
    const directory = project({
      'waits.test.ts': `${helpers}
const env = { PATH: process.env.PATH };
it('waits for a program that never ends', () => {
  const child = spawn(process.execPath, ['-e', ${JSON.stringify(forever)}], { stdio: 'ignore', detached: true });
  const orphan = execFileSync('sh', ['-c', 'sleep 600 > /dev/null 2>&1 & echo $!'], { env });
  const daemon = execFileSync(process.execPath, ['-e', ${JSON.stringify(startsDaemon)}], { env });
  const cleaned = spawn('env', ['-i', 'sleep', '600'], { stdio: 'ignore' });
  note('cleaned', cleaned.pid);
  note('started', [process.pid, child.pid, orphan.toString().trim(), daemon.toString().trim()].join(' '));
  execFileSync('sh', ['-c', 'sleep 600 & wait']);
});
`,
    });

    const { status, output } = await runVitest(directory);
    const cleaned = Number(seen(directory, 'cleaned'));
    onTestFinished(() => {
      const recorded = recordProcess(cleaned);
      if (recorded !== undefined) signalProcess(recorded, 'SIGKILL');
    });

    expect(status, output).toBe(1);
    const started = seen(directory, 'started').split(' ').map(Number);
    expect(started).toHaveLength(4);
    expect(started.filter((pid) => processRunning(pid))).toEqual([]);
    expect(processRunning(unrelated.recorded)).toBe(true);
    expect(processRunning(cleaned)).toBe(true);
    expect(output).toMatch(
      /waits\.test\.ts: programs it had started that are gone now: (?:(?:node|sh|sleep) \(\d+\)(?:, )?){5}\. Not confirmed as its own, so left alone: sleep \(\d+\)\. They started with a cleaned environment\./u,
    );
    expect(output).toContain(`left alone: sleep (${String(cleaned)})`);
  });
});

describe('a healthy file', () => {
  it('runs for as long as its own limits allow, in a test, in a hook and while it waits, blocked or not', async () => {
    const directory = project({
      'slow.test.ts': `${helpers}
block(2_500);
beforeAll(() => { block(6_000); }, 8_000);
describe('a hook with a longer limit than any test', () => {
  afterEach(() => { block(7_000); }, 20_000);
  it('verifies for a long time without yielding', () => { block(6_000); }, 9_000);
});
describe('back to back', () => {
  it.each([1, 2, 3, 4, 5, 6])('part %i', () => { block(800); });
});
it.concurrent('takes turns with a short test', async () => { await pause(5_500); }, 9_000);
it.concurrent('is short', async () => { await pause(50); });
afterAll(() => { note('cleanup'); });
`,
    });

    const { status, output } = await runVitest(directory);

    expect(status, output).toBe(0);
    expect(output).toMatch(/Tests\s+9 passed \(9\)/u);
    expect(annotations(output)).toEqual([]);
    expect(existsSync(path.join(directory, 'seen', 'cleanup'))).toBe(true);
  });

  it('gets its whole time again after the run itself was paused, as with Ctrl+Z', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the test pauses the run through its Linux process group',
    });
    const directory = project({
      'loads.test.ts': `${helpers}
note('loading');
await pause(2_000);
it('passes', () => {});
`,
    });

    const { status, output } = await runVitest(directory, {
      during: async (run) => {
        await vi.waitFor(() => seen(directory, 'loading'), { timeout: 10_000 });
        signalProcessGroup(run, 'SIGSTOP');
        await new Promise((resolve) => {
          setTimeout(resolve, 6_000);
        });
        signalProcessGroup(run, 'SIGCONT');
      },
    });

    expect(status, output).toBe(0);
  });

  it('is not stopped while a debugger is attached to its process', async () => {
    const directory = project(
      { 'paused.test.ts': `${helpers}\nit('is paused', () => { block(7_000); }, 0);\n` },
      { more: `execArgv: ['--inspect=127.0.0.1:0']` },
    );

    const { status, output } = await runVitest(directory);

    expect(status, output).toBe(0);
  });
});

describe('what stopping a test file depends on', () => {
  it('leaves a mutation run to the limits that Stryker keeps from outside', async () => {
    const directory = project(
      { 'mutant.test.ts': `${helpers}\nit('blocks', () => { block(6_000); });\n` },
      { pool: `'forks'` },
    );

    const { status, output } = await runVitest(directory, {
      environment: { STRYKER_MUTATOR_WORKER: '0' },
    });

    expect(status, output).toBe(1);
    expect(output).toContain('Test timed out in 1000ms');
    expect(output).not.toContain('stopped from outside');
  });

  it.each([
    {
      change: 'no longer has the field that carries each limit',
      module: '/@vitest/runner/',
      from: '_currentTaskTimeout',
      to: '_renamedTimeout',
      message: 'This version of Vitest no longer tells its runner about each time limit',
    },
    {
      change: 'starts its own processes in place of the pool a project names',
      module: '/vitest/dist/chunks/cli-api',
      from: 'customPool.createPoolWorker(options)',
      to: 'new ForksPoolWorker(options)',
      message: 'This test process was not started by the pool in tests/test-limits/owned-forks.ts',
    },
    {
      change: 'no longer reads the pool a project names',
      module: '/vitest/dist/chunks/',
      from: 'resolved.poolRunner = options.pool',
      to: 'resolved.pool = "forks"',
      message:
        'This Vitest project runs its tests in the forks pool. Set test.pool to ownedForks()',
    },
  ])('fails when Vitest $change', async ({ module, from, to, message }) => {
    const directory = project({
      'changed.mjs': rewritingVitest(module, from, to),
      'healthy.test.ts': passes,
    });

    const { status, output } = await runVitest(directory, {
      environment: preload(directory, 'changed.mjs'),
    });

    expect(status, output).toBe(1);
    expect(output).toContain(message);
  });

  it('refuses a project in another pool, with another runner, or that may ignore the failure', () => {
    expect(ownedTestProcessProblem({ pool: ownedForksName })).toBeUndefined();
    expect(ownedTestProcessProblem({ pool: 'forks' })).toContain('test.pool');
    expect(ownedTestProcessProblem({ pool: 'threads' })).toContain('test.pool');
    expect(ownedTestProcessProblem({ pool: ownedForksName, runner: '/other/runner.ts' })).toContain(
      'test.runner',
    );
    for (const run of [
      { dangerouslyIgnoreUnhandledErrors: true },
      { onUnhandledError: () => false },
    ]) {
      expect(ownedTestProcessProblem({ pool: ownedForksName }, run)).toContain(
        'can ignore unhandled errors',
      );
    }
  });
});

it('ends a nested run at its own deadline, with the blocked test process it started', async () => {
  const directory = project(
    {
      'blocks.test.ts': `${helpers}
it('blocks', () => { note('blocked', process.pid); block(600_000); });
`,
    },
    { pool: `'forks'`, globalSetup: '' },
  );

  await expect(runVitest(directory, { limitMilliseconds: 8_000 })).rejects.toThrow(
    'did not end within its own deadline',
  );

  await expect
    .poll(() => processMayRun(Number(seen(directory, 'blocked'))), { timeout: 5_000 })
    .toBe(false);
});
