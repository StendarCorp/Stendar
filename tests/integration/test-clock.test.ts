import {
  type ChildProcess,
  exec,
  execFile,
  execFileSync,
  execSync,
  fork,
  spawn,
  spawnSync,
} from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARE_ENV, Worker } from 'node:worker_threads';
import { Clock, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { recordProcess, signalProcessGroup } from '../../control/src/resources/process-signal.ts';
import { isolatedChildEnvironment, testClockProjectProblem } from '../isolated-home.ts';
import { anchorTestClock, testClockOption, testClockPreload } from '../test-clock-option.ts';

const dayMilliseconds = 86_400_000;

const tenCalendarYears = Date.UTC(2037, 0, 1) - Date.UTC(2027, 0, 1);

const unclocked = ['-u', 'NODE_OPTIONS'];

const realNow = (): number =>
  Number(
    execFileSync(
      '/usr/bin/env',
      [...unclocked, process.execPath, '-e', 'console.log(Date.now())'],
      {
        encoding: 'utf8',
      },
    ),
  );

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));

const verifierHelper = '.agents/skills/verify-stendar/helpers/verify-stendar.sh';

const helperRoot = (cli: string): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-helper-clock-'));
  for (const file of [
    verifierHelper,
    '.nvmrc',
    'package.json',
    'tests/test-clock.ts',
    'tests/test-clock-option.ts',
    'tests/test-clock-preload.ts',
  ]) {
    cpSync(path.join(repositoryRoot, file), path.join(root, file), { recursive: true });
  }
  mkdirSync(path.join(root, 'tooling/verify-stendar/dist'), { recursive: true });
  writeFileSync(path.join(root, 'tooling/verify-stendar/dist/cli.js'), cli);
  mkdirSync(path.join(root, 'bin'));
  writeFileSync(path.join(root, 'bin/corepack'), '#!/bin/sh\nexit 0\n');
  chmodSync(path.join(root, 'bin/corepack'), 0o755);
  execFileSync('git', ['init', '--quiet', root]);
  return root;
};

type HelperRun = 'workspace' | 'installed' | 'performance';

type HelperCaller = 'clean' | 'clocked';

const helperArguments = (run: HelperRun, caller: HelperCaller = 'clean'): string[] => [
  ...(caller === 'clean' ? unclocked : []),
  'bash',
  verifierHelper,
  ...(run === 'performance' ? ['--performance'] : []),
];

const callerOptions = '--max-old-space-size=4096';

const helperEnvironment = (
  root: string,
  run: HelperRun,
  caller: HelperCaller = 'clean',
): NodeJS.ProcessEnv => ({
  ...isolatedChildEnvironment(),
  PATH: [path.join(root, 'bin'), path.dirname(process.execPath), '/usr/bin', '/bin'].join(
    path.delimiter,
  ),
  TMPDIR: root,
  ...(caller === 'clocked' ? { NODE_OPTIONS: callerOptions } : {}),
  ...(run === 'installed' ? { STENDAR_VERIFY_BUILD: 'installed' } : {}),
});

const printYearAndOptions =
  "console.log(`${String(new Date().getUTCFullYear())} ${JSON.stringify(process.env.NODE_OPTIONS ?? '')}`)";

const helperRun = (run: HelperRun, caller: HelperCaller): string => {
  const root = helperRoot(printYearAndOptions);
  try {
    const output = execFileSync('/usr/bin/env', helperArguments(run, caller), {
      cwd: root,
      encoding: 'utf8',
      env: helperEnvironment(root, run, caller),
    });
    return output
      .split('\n')
      .filter((line) => /^\d{4} /u.test(line))
      .join(' | ');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const stopSlowlyOnInterrupt = [
  "import { existsSync, writeFileSync } from 'node:fs';",
  "import path from 'node:path';",
  'const alive = setInterval(() => undefined, 1000);',
  "process.on('SIGINT', () => {",
  '  setTimeout(() => {',
  "    const kept = existsSync(process.env.STENDAR_VERIFY_SCRATCH ?? '') ? 'kept' : 'removed';",
  "    writeFileSync(path.join(process.env.TMPDIR ?? '', 'scratch-after-interrupt'), kept);",
  '    clearInterval(alive);',
  '  }, 300);',
  '});',
  "console.log('ready');",
].join('\n');

const scratchAfterInterrupt = async (): Promise<string> => {
  const root = helperRoot(stopSlowlyOnInterrupt);
  try {
    const helper = spawn('/usr/bin/env', helperArguments('workspace'), {
      cwd: root,
      detached: true,
      env: helperEnvironment(root, 'workspace'),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const closed = once(helper, 'close');
    let output = '';
    for await (const chunk of helper.stdout) {
      output += String(chunk);
      if (output.includes('ready')) {
        break;
      }
    }
    const recorded = helper.pid === undefined ? undefined : recordProcess(helper.pid);
    if (recorded === undefined) {
      throw new Error('The verifier helper did not start.');
    }
    signalProcessGroup(recorded, 'SIGINT');
    await closed;
    const marker = path.join(root, 'scratch-after-interrupt');
    await vi.waitFor(() => {
      if (!existsSync(marker)) {
        throw new Error('The verifier has not finished stopping.');
      }
    });
    return readFileSync(marker, 'utf8');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const printYear = 'console.log(new Date().getUTCFullYear())';

const printYearAndChildYear = [
  "const { spawnSync } = require('node:child_process');",
  `const grandchild = spawnSync(process.execPath, ['-e', ${JSON.stringify(printYear)}], { env: {}, encoding: 'utf8' });`,
  'console.log(`${String(new Date().getUTCFullYear())} ${grandchild.stdout.trim()}`);',
].join('\n');

const commandOutput = (
  start: (done: (error: Error | null, stdout: string) => void) => unknown,
): Promise<string> =>
  new Promise((resolve, reject) => {
    start((error, stdout) => {
      if (error === null) {
        resolve(stdout.trim());
      } else {
        reject(error);
      }
    });
  });

const childOutput = (child: ChildProcess): Promise<string> =>
  new Promise((resolve, reject) => {
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    child.once('error', reject);
    child.once('close', () => {
      resolve(output.trim());
    });
  });

const shiftedYear = (): string => String(new Date(realNow() + tenCalendarYears).getUTCFullYear());

const realYear = (): string => String(new Date(realNow()).getUTCFullYear());

const printNow = 'console.log(Date.now())';

const workerReport = (options: ConstructorParameters<typeof Worker>[1]): Promise<string> =>
  new Promise((resolve, reject) => {
    const worker = new Worker(
      [
        "const { parentPort } = require('node:worker_threads');",
        "const { execFileSync } = require('node:child_process');",
        `const child = String(execFileSync(process.execPath, ['-e', ${JSON.stringify(printYear)}])).trim();`,
        'parentPort.postMessage(`${String(new Date().getUTCFullYear())} ${child}`);',
      ].join('\n'),
      { ...options, eval: true },
    );
    worker.once('message', (message: unknown) => {
      void worker.terminate();
      resolve(String(message));
    });
    worker.once('error', reject);
  });

describe('the test clock every test process runs on', () => {
  it('runs Date.now, new Date() and the Effect clock in the test process and in a child ten calendar years ahead of a process that reads the system clock, while real time keeps passing', () => {
    const before = realNow();
    const shifted = [
      Date.now(),
      Date.parse(new Date().toISOString()),
      Effect.runSync(Clock.currentTimeMillis),
      Number(execFileSync(process.execPath, ['-e', printNow], { encoding: 'utf8' })),
    ];
    const after = realNow();
    for (const reading of shifted) {
      expect(reading).toBeGreaterThanOrEqual(before + tenCalendarYears);
      expect(reading).toBeLessThanOrEqual(after + tenCalendarYears);
    }
  });

  it('leaves dates built from explicit values exactly as the system builds them', () => {
    expect(new Date(0).toISOString()).toBe('1970-01-01T00:00:00.000Z');
    expect(new Date('2027-01-01T00:00:00.000Z').getTime()).toBe(Date.UTC(2027, 0, 1));
    expect(Date.parse('2030-05-06T07:08:09.000Z')).toBe(Date.UTC(2030, 4, 6, 7, 8, 9));
    expect(new Date(Date.UTC(2031, 1, 2)).toISOString()).toBe('2031-02-02T00:00:00.000Z');
  });

  it('lets a test that replaces Date.now control what Date.now returns', () => {
    vi.spyOn(Date, 'now').mockReturnValue(5);
    expect(Date.now()).toBe(5);
  });

  it('makes every date in the next nine years, January 1 2027 included, already past for code under test', () => {
    expect(Date.parse('2027-01-01T00:00:00.000Z')).toBeLessThan(Date.now());
    expect(realNow() + 9 * 365 * dayMilliseconds).toBeLessThan(Date.now());
    expect(new Date(Date.now() + dayMilliseconds).getTime()).toBeGreaterThan(Date.now());
  });

  it('reaches a child started with an explicit environment and its own child started with an empty environment', () => {
    const run = spawnSync(process.execPath, ['-e', printYearAndChildYear], {
      env: isolatedChildEnvironment(),
      encoding: 'utf8',
    });
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toBe(`${shiftedYear()} ${shiftedYear()}`);
  });

  it('reaches a child started by each synchronous call with no options, options without an environment, or an explicit environment', () => {
    const command = `"${process.execPath}" -e "${printYear}"`;
    const years = [
      execFileSync(process.execPath, ['-e', printYear]),
      execFileSync(process.execPath, ['-e', printYear], { encoding: 'utf8' }),
      execFileSync(process.execPath, ['-e', printYear], { env: isolatedChildEnvironment() }),
      spawnSync(process.execPath, ['-e', printYear]).stdout,
      spawnSync(process.execPath, ['-e', printYear], { env: undefined }).stdout,
      execSync(command),
      execSync(command, { encoding: 'utf8' }),
      execSync(command, { env: isolatedChildEnvironment() }),
    ].map((output) => String(output).trim());
    expect(years).toEqual(Array.from({ length: 8 }, shiftedYear));
    expect(process.env.NODE_OPTIONS ?? '').not.toContain(testClockOption);
  });

  it('reaches a child started without waiting by spawn, fork, exec and execFile, with an inherited or an explicit environment', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'stendar-async-clock-'));
    try {
      const script = path.join(folder, 'print-year.cjs');
      writeFileSync(script, printYear);
      const command = `"${process.execPath}" -e "${printYear}"`;
      const env = isolatedChildEnvironment();
      const years = await Promise.all([
        childOutput(spawn(process.execPath, ['-e', printYear])),
        childOutput(spawn(process.execPath, ['-e', printYear], { env })),
        childOutput(fork(script, [], { stdio: 'pipe' })),
        childOutput(fork(script, [], { stdio: 'pipe', env })),
        commandOutput((done) => exec(command, done)),
        commandOutput((done) => exec(command, { env }, done)),
        commandOutput((done) => execFile(process.execPath, ['-e', printYear], done)),
        commandOutput((done) => execFile(process.execPath, ['-e', printYear], { env }, done)),
      ]);
      expect(years).toEqual(Array.from({ length: 8 }, shiftedYear));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('gives a launcher the command-line arguments that put a Node program started with an empty environment on the test clock', () => {
    const clockArguments = [Reflect.get(Date, Symbol.for('stendar.test-clock.node-arguments'))]
      .flat()
      .map(String);
    expect(clockArguments).toStrictEqual(['--require', testClockPreload]);
    const run = spawnSync(
      '/usr/bin/env',
      ['-i', process.execPath, ...clockArguments, '-e', printYear],
      { encoding: 'utf8' },
    );
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toBe(shiftedYear());
  });

  it('reaches a worker thread and the child it starts, with an inherited or an explicit environment', async () => {
    await expect(workerReport({})).resolves.toBe(`${shiftedYear()} ${shiftedYear()}`);
    await expect(workerReport({ env: isolatedChildEnvironment() })).resolves.toBe(
      `${shiftedYear()} ${shiftedYear()}`,
    );
  });

  it('refuses a worker thread that shares its environment, because its settings would leave the test process', () => {
    expect(() => new Worker('0', { eval: true, env: SHARE_ENV })).toThrow(
      'A worker that shares its environment cannot run on the test clock.',
    );
  });

  it('keeps a single clock option in a nested run, and restore puts back what the parent set', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: `--max-old-space-size=4096 ${testClockOption}`,
    };
    const restore = anchorTestClock(env);
    expect(env.NODE_OPTIONS).toBe(`--max-old-space-size=4096 ${testClockOption}`);
    restore();
    expect(env).toEqual({ NODE_OPTIONS: `--max-old-space-size=4096 ${testClockOption}` });
  });

  it("adds its option after the developer's own Node options and leaves their spacing as written", () => {
    const own = '--title="two  spaces" --max-old-space-size=512';
    const env: NodeJS.ProcessEnv = { NODE_OPTIONS: own };
    anchorTestClock(env);
    expect(env.NODE_OPTIONS).toBe(`${own} ${testClockOption}`);
  });

  it('hides its own setting from process.env in the test process and in a child it starts', () => {
    expect(process.env.NODE_OPTIONS ?? '').not.toContain(testClockOption);
    const seen = execFileSync(
      process.execPath,
      ['-e', "console.log(JSON.stringify(process.env.NODE_OPTIONS ?? ''))"],
      { env: isolatedChildEnvironment(), encoding: 'utf8' },
    );
    expect(JSON.parse(seen)).not.toContain(testClockOption);
  });

  it.each(['clean', 'clocked'] as const)(
    'runs the source verifier of the workspace build on the test clock with no Node options of a %s caller',
    (caller) => {
      expect(helperRun('workspace', caller)).toBe(`${shiftedYear()} ""`);
    },
  );

  it.each(['clean', 'clocked'] as const)(
    'runs the verifier of an installed release on the real clock with no Node options of a %s caller',
    (caller) => {
      expect(helperRun('installed', caller)).toBe(`${realYear()} ""`);
    },
  );

  it.each(['clean', 'clocked'] as const)(
    'measures the performance of the workspace build on the real clock with no Node options of a %s caller, so the measured processes load no test code',
    (caller) => {
      expect(helperRun('performance', caller)).toBe(`${realYear()} ""`);
    },
  );

  it('lets an interrupted verifier finish stopping before the helper removes its scratch folder', async () => {
    expect(await scratchAfterInterrupt()).toBe('kept');
  });
});

describe('the Vitest projects that run on the test clock', () => {
  it('refuses a project whose pool starts no process of its own for its tests', () => {
    expect(testClockProjectProblem({ pool: 'threads', env: {} })).toContain('forks pool');
    expect(testClockProjectProblem({ pool: 'vmForks', env: {} })).toContain('forks pool');
  });

  it('refuses a project that replaces NODE_OPTIONS through its test environment', () => {
    expect(
      testClockProjectProblem({
        pool: 'forks',
        env: { NODE_OPTIONS: '--max-old-space-size=4096' },
      }),
    ).toContain('test.execArgv');
  });

  it('accepts a project in the forks pool whose test environment, if it has one, leaves NODE_OPTIONS alone', () => {
    expect(testClockProjectProblem({ pool: 'forks', env: { TZ: 'UTC' } })).toBeUndefined();
    expect(testClockProjectProblem({ pool: 'forks' })).toBeUndefined();
  });
});
