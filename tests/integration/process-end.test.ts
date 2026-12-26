import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import {
  commandOnPath,
  elevatedLaunch,
  elevationAvailable,
  elevationOptIn,
  hostRedirectCapability,
} from '../../tooling/verify-stendar/src/fake-coinbase/privilege.ts';
import { requireLane } from '../applicability.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';

const testTimeoutMilliseconds = 40_000;
const childLimitMilliseconds = 20_000;
const runStatus = 7;

const terminationModule = JSON.stringify(
  new URL('../../control/dist/resources/termination.js', import.meta.url).href,
);

const program = (lines: readonly string[]): readonly string[] => [
  '--input-type=module',
  '-e',
  [
    `import * as termination from ${terminationModule};`,
    ...lines,
    `await termination.runUntilTermination(async () => ${runStatus}, { end: termination.endAtOnce });`,
  ].join('\n'),
];

const programWithSomethingUnanswered = (): readonly string[] => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-process-end-'));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const unanswered = path.join(directory, 'unanswered');
  execFileSync('mkfifo', [unanswered]);
  return program([
    "import { open } from 'node:fs';",
    `open(${JSON.stringify(unanswered)}, 'r', () => undefined);`,
    'setInterval(() => undefined, 1_000);',
  ]);
};

const endOf = (command: string, args: readonly string[]) => {
  const { error, signal, status, stderr } = spawnSync(command, args, {
    env: isolatedChildEnvironment(),
    encoding: 'utf8',
    timeout: childLimitMilliseconds,
    killSignal: 'SIGKILL',
  });
  return { error, signal, status, stderr };
};

const rootCapability = () =>
  hostRedirectCapability({
    uid: process.getuid?.(),
    commands: ['unshare'],
    locate: commandOnPath,
    canElevate: elevationAvailable,
    context: process.env.GITHUB_ACTIONS === undefined ? 'local' : 'ci',
    optIn: elevationOptIn(),
  });

const endedByItself = { error: undefined, signal: null, status: runStatus, stderr: '' };

it(
  'a process ends with the status of its run while something it asked for stays unanswered',
  () => {
    expect(endOf(process.execPath, programWithSomethingUnanswered())).toEqual(endedByItself);
  },
  testTimeoutMilliseconds,
);

it(
  'the first process of a container ends with the status of its run in the same case',
  (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && rootCapability().kind === 'available',
      reason: 'a process namespace of its own needs Linux and root',
    });
    const capability = rootCapability();
    const { command, args } = elevatedLaunch({
      elevate: capability.kind === 'available' ? capability.elevate : [],
      command: 'unshare',
      args: [
        '--pid',
        '--fork',
        '--kill-child',
        process.execPath,
        ...programWithSomethingUnanswered(),
      ],
    });

    expect(endOf(command, args)).toEqual(endedByItself);
  },
  testTimeoutMilliseconds,
);

it(
  'a process that can start no shell still ends with the status of its run',
  () => {
    const refused = "process.execve = () => { throw new Error('no shell'); };";

    expect(endOf(process.execPath, program([refused]))).toEqual(endedByItself);
  },
  testTimeoutMilliseconds,
);
