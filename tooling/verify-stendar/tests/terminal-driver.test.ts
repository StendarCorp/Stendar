import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { requireLane } from '../../../tests/applicability.js';
import { systemNow } from '../../../tests/test-clock.js';
import {
  sampledProcess,
  sleepingProcessReads,
  timerSleepSample,
} from '../../../tests/fixtures/terminal-wait.js';
import { inheritedProcessEnvironment } from '../src/process-environment.js';
import { processCommandLine, waitsForInput } from '../src/process-ownership.js';
import { terminationGraceMs } from '../src/product-command.js';
import {
  defaultScriptCommand,
  driveTerminal,
  utilLinuxScriptAvailable,
  type InputWait,
  type TerminalStep,
} from '../src/terminal-driver.js';
import { lookUntil } from '@stendar/control/resources/wait';
import {
  processRunning,
  processStat,
  recordProcess,
  signalProcess,
} from '@stendar/control/resources/process-signal';

const scriptAvailable =
  process.platform === 'linux' && utilLinuxScriptAvailable(defaultScriptCommand);
const typedSecret = 'typed terminal secret value';
const scriptReason = 'util-linux script drives the pseudo-terminal on linux';
const dirs: string[] = [];
const recordedFixtures: { readonly pidFile: string }[] = [];

afterEach(() => {
  for (const { pidFile } of recordedFixtures.splice(0)) {
    if (!existsSync(pidFile)) continue;
    const owned = recordProcess(Number(readFileSync(pidFile, 'utf8')));
    if (owned !== undefined && processCommandLine(owned.pid)?.includes(pidFile))
      signalProcess(owned, 'SIGKILL');
  }
  for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'verify-stendar-terminal-'));
  dirs.push(directory);
  return directory;
}

async function exitedWithin(pidFile: string, timeoutMs: number): Promise<boolean> {
  const pid = Number(readFileSync(pidFile, 'utf8'));
  return lookUntil(
    () => !processRunning(pid),
    (exited) => exited,
    { within: timeoutMs, pause: 25 },
  );
}

async function fileWithin(path: string, timeoutMs: number): Promise<void> {
  const appeared = await lookUntil(
    () => existsSync(path),
    (exists) => exists,
    { within: timeoutMs, pause: 25 },
  );
  if (!appeared) throw new Error(`${path} did not appear within ${timeoutMs} ms`);
}

function drive(
  source: string,
  steps: readonly TerminalStep[],
  options: {
    readonly scriptCommand?: string;
    readonly args?: readonly string[];
    readonly promptTimeoutMs?: number;
    readonly exitTimeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly pagePrompt?: string;
    readonly secrets?: () => readonly string[];
    readonly onOutput?: (terminal: string) => void;
    readonly inputWait?: InputWait;
  } = {},
) {
  return driveTerminal({
    scriptCommand: options.scriptCommand ?? defaultScriptCommand,
    command: process.execPath,
    args: ['-e', source, ...(options.args ?? [])],
    cwd: tmpdir(),
    env: inheritedProcessEnvironment(),
    steps,
    secrets: options.secrets ?? (() => []),
    ...(options.onOutput === undefined ? {} : { onOutput: options.onOutput }),
    signal: options.signal ?? AbortSignal.timeout(15_000),
    ...(options.promptTimeoutMs === undefined ? {} : { promptTimeoutMs: options.promptTimeoutMs }),
    ...(options.exitTimeoutMs === undefined ? {} : { exitTimeoutMs: options.exitTimeoutMs }),
    ...(options.pagePrompt === undefined ? {} : { pagePrompt: options.pagePrompt }),
    ...(options.inputWait === undefined ? {} : { inputWait: options.inputWait }),
  });
}

const promptAfterDelay = `
let early = false;
let prompted = false;
let value = '';
const finish = () => {
  process.stdout.write(JSON.stringify({ early, value: value.trim() }));
  process.exit(0);
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (!prompted) early = true;
  value += chunk;
  if (prompted && value.includes('\\n')) finish();
});
setTimeout(() => {
  prompted = true;
  process.stderr.write('Name: ');
  if (value.includes('\\n')) finish();
}, 300);
`;

const discardsInputThatArrivesWithItsPrompt = `
let answering = false;
let discarded = '';
let value = '';
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (!answering) {
    discarded += chunk;
    return;
  }
  value += chunk;
  if (value.includes('\\r')) {
    process.stdout.write(JSON.stringify({ discarded, value: value.trim() }));
    process.exit(0);
  }
});
process.stderr.write('Name: ');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
setImmediate(() => {
  answering = true;
});
`;

const recordAnyInput = `
const { writeFileSync } = require('node:fs');
process.stderr.write(process.argv[1] === 'exit' ? 'Bye\\n' : 'Other: ');
if (process.argv[1] === 'exit') process.exit(0);
process.stdin.on('data', (chunk) => writeFileSync(process.argv[2], chunk));
setTimeout(() => process.exit(0), 5_000);
`;

const collectsAllInput = `
let value = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  value += chunk;
  if (value.includes('\\n')) setTimeout(() => {
    process.stdout.write(JSON.stringify(value.replaceAll('\\r', '')));
    process.exit(0);
  }, 200);
});
process.stderr.write('Name: ');
`;

const printsAfterItsPrompt = `
${collectsAllInput}
for (let dots = 1; dots <= 5; dots += 1) setTimeout(() => process.stderr.write('.'), dots * 100);
`;

const asksLate = `
setTimeout(() => {
  ${collectsAllInput}
}, 1_500);
`;

const asksAndEnds = `
process.stderr.write('Name: ');
setTimeout(() => process.exit(7), 200);
`;

const asksAndEndsWithoutWaiting = `
process.stderr.write('Name: ');
const end = Date.now() + 200;
while (Date.now() < end);
process.exit(7);
`;

const wrapperThatOutlivesItsCommand = (ending: string): string => {
  const path = join(temporaryDirectory(), 'script');
  writeFileSync(path, `#!/bin/sh\n/bin/sh -c "$4"\n${ending}\n`, { mode: 0o755 });
  return path;
};

const onlyInTheLastLook = (limitMs: number): InputWait => {
  const limitOver = performance.now() + limitMs;
  return { reached: () => performance.now() >= limitOver, pauseMs: 60_000 };
};

const midRunSecret = 'pairing-link-one-time-secret-value-9f2c7d';

const printsSecretThenStalls = `
process.stderr.write('Open this link on the phone:\\n' + process.argv[1] + '\\n');
setInterval(() => undefined, 1_000);
`;

const fragmentsOf = (value: string, length: number): string[] =>
  [...value]
    .map((_character, index) => value.slice(index, index + length))
    .filter((fragment) => fragment.length === length);

const twoPrompts = `
process.stdin.setEncoding('utf8');
const answers = [];
let buffer = '';
process.stderr.write('Name: ');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (buffer.includes('\\n')) {
    const index = buffer.indexOf('\\n');
    answers.push(buffer.slice(0, index).replace(/\\r$/u, ''));
    buffer = buffer.slice(index + 1);
    if (answers.length === 1) process.stderr.write('Passphrase: ');
    if (answers.length === 2) {
      process.stderr.write('received ' + answers[1] + '\\n');
      process.stdout.write(JSON.stringify(answers));
      process.exit(0);
    }
  }
});
`;

const discardsEnterThatArrivesWithItsPagePrompt = `
let answering = false;
let paged = false;
let discarded = '';
let value = '';
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (!answering) {
    discarded += chunk;
    return;
  }
  if (!paged) {
    if (!chunk.includes('\\r')) return;
    paged = true;
    answering = false;
    process.stderr.write('Name: ');
    setImmediate(() => {
      answering = true;
    });
    return;
  }
  value += chunk;
  if (value.includes('\\r')) {
    process.stdout.write(JSON.stringify({ discarded, value: value.trim() }));
    process.exit(0);
  }
});
process.stderr.write('More: ');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
setImmediate(() => {
  answering = true;
});
`;

const pagedPrompt = `
process.stdin.setEncoding('utf8');
const answers = [];
let buffer = '';
process.stderr.write('More: ');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  while (buffer.includes('\\n')) {
    const index = buffer.indexOf('\\n');
    answers.push(buffer.slice(0, index).replace(/\\r$/u, ''));
    buffer = buffer.slice(index + 1);
    if (answers.length === 1) process.stderr.write('More: ');
    if (answers.length === 2) process.stderr.write('Name: ');
    if (answers.length === 3) {
      process.stdout.write(JSON.stringify(answers));
      process.exit(0);
    }
  }
});
`;

const detachedStdoutHolder = `
const { spawn } = require('node:child_process');
const holder = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1_000);', process.argv[1]], {
  detached: true,
  stdio: ['ignore', 'inherit', 'ignore'],
});
require('node:fs').writeFileSync(process.argv[1], String(holder.pid));
process.stderr.write('Name: ');
setInterval(() => undefined, 1_000);
`;

const orphanableCommand = `
const { renameSync, writeFileSync } = require('node:fs');
process.on('SIGTERM', () => undefined);
process.on('SIGHUP', () => undefined);
const stopWrapper = () => process.kill(process.ppid, 'SIGSTOP');
if (process.argv[2] === 'stop-now') stopWrapper();
else process.stdin.on('data', stopWrapper);
writeFileSync(process.argv[1] + '.partial', String(process.pid));
renameSync(process.argv[1] + '.partial', process.argv[1]);
process.stderr.write('Name: ');
setInterval(() => undefined, 1_000);
`;

describe('verify-stendar terminal driver', () => {
  it('types the input only after the named prompt appears on the terminal', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const result = await drive(promptAfterDelay, [
      { prompt: 'Name: ', input: 'alice', secret: false },
    ]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ early: false, value: 'alice' });
  });

  it('types the input only once the command waits for it, so a command that stalls after its prompt and discards what arrived meanwhile still gets the input', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const result = await drive(discardsInputThatArrivesWithItsPrompt, [
      { prompt: 'Name: ', input: 'alice', secret: false },
    ]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ discarded: '', value: 'alice' });
  });

  it('presses Enter at each page prompt before the next named prompt', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const result = await drive(pagedPrompt, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
      pagePrompt: 'More: ',
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['', '', 'alice']);
  });

  it('presses Enter at a page prompt only once the command waits for it, so a command that stalls after its page prompt and discards what arrived meanwhile still pages on', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const result = await drive(
      discardsEnterThatArrivesWithItsPagePrompt,
      [{ prompt: 'Name: ', input: 'alice', secret: false }],
      { pagePrompt: 'More: ' },
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ discarded: '', value: 'alice' });
  });

  it('fails naming the prompt and types nothing when the named prompt never appears', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const received = join(temporaryDirectory(), 'received.txt');
    await expect(
      drive(recordAnyInput, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
        args: ['wait', received],
        promptTimeoutMs: 300,
      }),
    ).rejects.toThrow('terminal prompt "Name: " did not appear');
    expect(existsSync(received)).toBe(false);
  });

  it('types once when the program starts to wait for input during the last pause before the limit', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const result = await drive(
      collectsAllInput,
      [{ prompt: 'Name: ', input: 'alice', secret: false }],
      { promptTimeoutMs: 2_000, inputWait: onlyInTheLastLook(2_000) },
    );
    expect(JSON.parse(result.stdout)).toBe('alice\n');
  });

  it('types once when more output arrives while it waits for the program', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    let printed = '';
    const result = await drive(
      printsAfterItsPrompt,
      [{ prompt: 'Name: ', input: 'alice', secret: false }],
      {
        onOutput: (terminal) => {
          printed = terminal;
        },
        inputWait: { reached: () => printed.endsWith('.....'), pauseMs: 5 },
      },
    );
    expect(JSON.parse(result.stdout)).toBe('alice\n');
  });

  it('counts the time before the prompt towards the limit of the step', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const started = performance.now();
    const looks: number[] = [];
    await expect(
      drive(asksLate, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
        promptTimeoutMs: 3_000,
        inputWait: {
          reached: () => {
            looks.push(performance.now() - started);
            return false;
          },
          pauseMs: 60_000,
        },
      }),
    ).rejects.toThrow('did not appear within 3000 ms');
    const [first = 0, last = 0] = looks;
    expect(looks).toHaveLength(2);
    expect(last - first).toBeLessThan(2_000);
  });

  it('answers a page prompt in the last look too, and then the named prompt', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const result = await drive(pagedPrompt, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
      pagePrompt: 'More: ',
      promptTimeoutMs: 2_000,
      inputWait: onlyInTheLastLook(2_000),
    });
    expect(JSON.parse(result.stdout)).toEqual(['', '', 'alice']);
  });

  it('gives the next step its own full limit after an answer in the last look', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const started = performance.now();
    await expect(
      drive(
        twoPrompts,
        [
          { prompt: 'Name: ', input: 'alice', secret: false },
          { prompt: 'Never: ', input: 'bob', secret: false, timeoutMs: 700 },
        ],
        { promptTimeoutMs: 2_000, inputWait: onlyInTheLastLook(2_000) },
      ),
    ).rejects.toThrow('terminal prompt "Never: " did not appear within 700 ms');
    expect(performance.now() - started).toBeGreaterThanOrEqual(2_700);
  });

  it('fails at the limit and types nothing when the program never waits for input', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const received = join(temporaryDirectory(), 'received.txt');
    await expect(
      drive(recordAnyInput, [{ prompt: 'Other: ', input: 'alice', secret: false }], {
        args: ['wait', received],
        promptTimeoutMs: 500,
        inputWait: { reached: () => false, pauseMs: 5 },
      }),
    ).rejects.toThrow('terminal prompt "Other: " did not appear within 500 ms');
    expect(existsSync(received)).toBe(false);
  });

  it('ends at once when the program ends before it waits for input', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    await expect(
      drive(asksAndEnds, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
        promptTimeoutMs: 600_000,
        inputWait: { reached: () => false, pauseMs: 60_000 },
      }),
    ).rejects.toThrow('terminal prompt "Name: " did not appear before the command exited');
  });

  it.for([
    ['the program', undefined],
    ['a wrapper that outlived the program', 'exec sleep 0.3'],
  ] as const)(
    'fails as soon as %s ends when the program never waited for input',
    async ([, ending], context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: scriptAvailable,
        reason: scriptReason,
      });
      await expect(
        drive(asksAndEndsWithoutWaiting, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
          promptTimeoutMs: 600_000,
          ...(ending === undefined ? {} : { scriptCommand: wrapperThatOutlivesItsCommand(ending) }),
        }),
      ).rejects.toThrow('terminal prompt "Name: " did not appear before the command exited');
    },
  );

  it('fails at the limit of the step and types nothing when the program has ended and its wrapper hangs', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const typed = join(temporaryDirectory(), 'typed.txt');
    await expect(
      drive(asksAndEndsWithoutWaiting, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
        promptTimeoutMs: 1_000,
        scriptCommand: wrapperThatOutlivesItsCommand(`test -n "$(head -c 1)" && touch '${typed}'`),
      }),
    ).rejects.toThrow('terminal prompt "Name: " did not appear within 1000 ms');
    expect(existsSync(typed)).toBe(false);
  });

  it('ends at once when the run stops, or the process cannot be read, before the program waits for input', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const steps = [{ prompt: 'Name: ', input: 'alice', secret: false }];
    const stop = new AbortController();
    const stopped = drive(collectsAllInput, steps, {
      promptTimeoutMs: 600_000,
      signal: stop.signal,
      inputWait: {
        reached: () => {
          stop.abort();
          return false;
        },
        pauseMs: 60_000,
      },
    });
    await expect(stopped).rejects.toThrow('terminal command was aborted');
    const unreadable = drive(collectsAllInput, steps, {
      promptTimeoutMs: 600_000,
      inputWait: {
        reached: () => {
          throw new Error('the process entry could not be read');
        },
        pauseMs: 60_000,
      },
    });
    await expect(unreadable).rejects.toThrow('the process entry could not be read');
  });

  it('waits on each step for the deadline that step declares, not the run default', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const received = join(temporaryDirectory(), 'received.txt');
    await expect(
      drive(recordAnyInput, [{ prompt: 'Name: ', input: 'alice', secret: false, timeoutMs: 300 }], {
        args: ['wait', received],
        promptTimeoutMs: 600_000,
        exitTimeoutMs: 600_000,
      }),
    ).rejects.toThrow('terminal prompt "Name: " did not appear within 300 ms');
    expect(existsSync(received)).toBe(false);
  });

  it('fails naming the prompt when the command exits before the prompt appears', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    await expect(
      drive(recordAnyInput, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
        args: ['exit', join(temporaryDirectory(), 'received.txt')],
      }),
    ).rejects.toThrow('terminal prompt "Name: " did not appear');
  });

  it('names the end of what the command printed on stdout when it exits before the prompt appears', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    await expect(
      drive(`process.stdout.write('{"kind":"refused-before-the-prompt"}\\n');`, [
        { prompt: 'Name: ', input: 'alice', secret: false },
      ]),
    ).rejects.toThrow(/stdout ended with ".*refused-before-the-prompt/u);
  });

  it('returns the command stdout apart from the terminal transcript', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const result = await drive(
      `process.stdout.write('machine-output\\n'); process.stderr.write('terminal-diagnostic\\n');`,
      [],
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('machine-output\n');
    expect(result.transcript).toContain('terminal-diagnostic');
    expect(result.transcript).not.toContain('machine-output');
  });

  it('redacts a typed secret from the transcript wherever the terminal shows it', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const result = await drive(twoPrompts, [
      { prompt: 'Name: ', input: 'alice', secret: false },
      { prompt: 'Passphrase: ', input: typedSecret, secret: true },
    ]);
    expect(JSON.parse(result.stdout)).toEqual(['alice', typedSecret]);
    expect(result.transcript).toContain('Passphrase: [redacted]');
    expect(result.transcript).toContain('received [redacted]');
    expect(result.transcript).not.toContain(typedSecret);
  });

  it('keeps no fragment of a secret remembered while the command ran in the prompt timeout it reports', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const remembered: string[] = [];
    const thrown = await drive(
      printsSecretThenStalls,
      [{ prompt: 'Name: ', input: 'alice', secret: false }],
      {
        args: [midRunSecret],
        promptTimeoutMs: 600,
        secrets: () => remembered,
        onOutput: (terminal) => {
          if (terminal.includes(midRunSecret) && remembered.length === 0) {
            remembered.push(midRunSecret);
          }
        },
      },
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );

    const message = thrown instanceof Error ? thrown.message : '';
    expect(message).toContain('terminal prompt "Name: " did not appear');
    expect(fragmentsOf(midRunSecret, 16).filter((fragment) => message.includes(fragment))).toEqual(
      [],
    );
  });

  it('fails the run and types nothing when the output observer throws', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const received = join(temporaryDirectory(), 'received.txt');
    await expect(
      drive(recordAnyInput, [{ prompt: 'Other: ', input: 'alice', secret: false }], {
        args: ['wait', received],
        onOutput: () => {
          throw new Error('the observer refused this terminal');
        },
      }),
    ).rejects.toThrow('the terminal output observer failed');
    expect(existsSync(received)).toBe(false);
  });

  it('keeps typed input that is not a secret visible in the transcript', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const result = await drive(twoPrompts, [
      { prompt: 'Name: ', input: 'alice', secret: false },
      { prompt: 'Passphrase: ', input: typedSecret, secret: true },
    ]);
    expect(result.transcript).toContain('Name: alice');
  });

  it('refuses a typed secret shorter than 16 characters before it starts the command', async () => {
    const started = join(temporaryDirectory(), 'started.txt');
    await expect(
      drive(
        `require('node:fs').writeFileSync(process.argv[1], 'started');`,
        [{ prompt: 'Passphrase: ', input: 'fifteen-chars-x', secret: true }],
        { args: [started] },
      ),
    ).rejects.toThrow('typed secret input must be at least 16 characters');
    expect(existsSync(started)).toBe(false);
  });

  it('fails within the exit deadline when the command hangs after its final prompt', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const hangAfterAnswer = `
require('node:fs').writeFileSync(process.argv[1], 'prompting');
process.stderr.write('Name: ');
process.stdin.on('data', () => setInterval(() => undefined, 1_000));
`;
    const prompting = join(temporaryDirectory(), 'prompting.txt');
    await expect(
      drive(hangAfterAnswer, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
        args: [prompting],
        exitTimeoutMs: 500,
      }),
    ).rejects.toThrow('terminal command did not exit within 500 ms of its last step');
    expect(systemNow() - statSync(prompting).mtimeMs).toBeLessThan(5_000);
  });

  it('refuses typed input that contains a control character before it starts the command', async () => {
    const started = join(temporaryDirectory(), 'started.txt');
    await expect(
      drive(
        `require('node:fs').writeFileSync(process.argv[1], 'started');`,
        [{ prompt: 'Name: ', input: 'alice\u0003', secret: false }],
        { args: [started] },
      ),
    ).rejects.toThrow('typed terminal input must not contain control characters');
    expect(existsSync(started)).toBe(false);
  });

  it('fails naming util-linux script when the script command is missing', async () => {
    await expect(
      driveTerminal({
        scriptCommand: join(temporaryDirectory(), 'missing-script'),
        command: process.execPath,
        args: ['-e', ''],
        cwd: tmpdir(),
        env: inheritedProcessEnvironment(),
        steps: [],
        secrets: () => [],
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow('util-linux script is not available');
  });

  it('fails within the deadline when a command with no steps never exits', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const started = Date.now();
    await expect(
      drive('setInterval(() => undefined, 1_000);', [], { exitTimeoutMs: 500 }),
    ).rejects.toThrow('terminal command did not exit within 500 ms of its last step');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('waits out a command that starts slower than its exit deadline and then gives it that deadline after its last step', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const slowStart = `
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
process.stderr.write('Name: ');
process.stdin.on('data', () => setInterval(() => undefined, 1_000));
`;
    await expect(
      drive(slowStart, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
        exitTimeoutMs: 300,
      }),
    ).rejects.toThrow('terminal command did not exit within 300 ms of its last step');
  });

  it('settles on its deadline and kills a terminal command that ignores SIGTERM and SIGHUP even when the script wrapper is killed first', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const pidFile = join(temporaryDirectory(), 'command.pid');
    recordedFixtures.push({ pidFile });
    await expect(
      drive(orphanableCommand, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
        args: [pidFile, 'stop-on-input'],
        exitTimeoutMs: 300,
      }),
    ).rejects.toThrow('terminal command did not exit within 300 ms of its last step');
    expect(systemNow() - statSync(pidFile).mtimeMs).toBeLessThan(300 + terminationGraceMs + 3_000);
    expect(await exitedWithin(pidFile, 1_000)).toBe(true);
  });

  it('settles on abort and kills a terminal command that ignores SIGTERM and SIGHUP even when the script wrapper is killed first', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const pidFile = join(temporaryDirectory(), 'command.pid');
    recordedFixtures.push({ pidFile });
    const controller = new AbortController();
    const driven = drive(orphanableCommand, [], {
      args: [pidFile, 'stop-now'],
      promptTimeoutMs: 15_000,
      signal: controller.signal,
    });
    let aborted = 0;
    await Promise.all([
      expect(driven).rejects.toThrow('terminal command was aborted'),
      fileWithin(pidFile, 10_000).then(() => {
        aborted = Date.now();
        controller.abort();
      }),
    ]);
    expect(Date.now() - aborted).toBeLessThan(terminationGraceMs + 3_000);
    expect(await exitedWithin(pidFile, 1_000)).toBe(true);
  });

  it('settles on its deadline without signalling a detached process outside the terminal command group that still holds the command stdout', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: scriptAvailable,
      reason: scriptReason,
    });
    const pidFile = join(temporaryDirectory(), 'holder.pid');
    recordedFixtures.push({ pidFile });
    await expect(
      drive(detachedStdoutHolder, [{ prompt: 'Name: ', input: 'alice', secret: false }], {
        args: [pidFile],
        exitTimeoutMs: 300,
      }),
    ).rejects.toThrow('terminal command did not exit within 300 ms of its last step');
    expect(systemNow() - statSync(pidFile).mtimeMs).toBeLessThan(
      300 + 2 * terminationGraceMs + 3_000,
    );
    expect(processRunning(Number(readFileSync(pidFile, 'utf8')))).toBe(true);
  });
});

const wakingProcessSource =
  'const pause = new Int32Array(new SharedArrayBuffer(4)); process.stdout.write("looping"); for (;;) { Atomics.wait(pause, 0, 0, 1); const end = Date.now() + 1; while (Date.now() < end); }';

const startedLooping = async (child: ChildProcess): Promise<void> => {
  const exited = once(child, 'exit').then(() => {
    throw new Error('the sampled process exited before it started');
  });
  await Promise.race([once(child.stdout ?? child, 'data'), exited]);
  exited.catch(() => undefined);
};

const idleProcessSource = 'setInterval(() => undefined, 1000); process.stdout.write("looping");';

const waitingSamples = 5000;

const recordedReading = (path: string, value: string): string => {
  if (path.endsWith('/status')) return (value.match(/ctxt_switches:\s*\d+/gu) ?? []).join(' ');
  if (path.endsWith('/stat'))
    return `state ${value.slice(value.lastIndexOf(')') + 2).split(' ')[0] ?? ''}`;
  return `wchan ${value}`;
};

describe('verify-stendar process waiting check', () => {
  it('never takes a process that keeps waking from a futex wait as waiting for input', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the waiting check reads process state from /proc',
    });
    const waking = spawn(process.execPath, ['-e', wakingProcessSource], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const { pid } = waking;
      if (pid === undefined) throw new Error('the waking process did not start');
      await startedLooping(waking);
      const owned = { pid, startTime: processStat(pid)?.startTime ?? '' };
      const readings: string[] = [];
      const recordingRead = (path: string): string => {
        const value = readFileSync(path, 'utf8');
        readings.push(recordedReading(path, value));
        return value;
      };
      const takenAsWaiting: (readonly string[])[] = [];
      for (let sample = 0; sample < waitingSamples; sample += 1) {
        readings.length = 0;
        if (waitsForInput(owned, recordingRead)) takenAsWaiting.push([...readings]);
      }

      expect(takenAsWaiting).toEqual([]);
    } finally {
      waking.kill('SIGKILL');
    }
  });
  it('takes a select wait as input-ready only while the context-switch counts stay stable', () => {
    const waitChannel = 'do_select';
    expect({
      switchedAfterState: waitsForInput(
        sampledProcess,
        sleepingProcessReads({ waitChannel, switchAfter: 'stat' }),
      ),
      switchedAfterWaitChannel: waitsForInput(
        sampledProcess,
        sleepingProcessReads({ waitChannel, switchAfter: 'wchan' }),
      ),
      stayedAsleep: waitsForInput(sampledProcess, sleepingProcessReads({ waitChannel })),
    }).toEqual({ switchedAfterState: false, switchedAfterWaitChannel: false, stayedAsleep: true });
  });
  it.each([
    ['its status', 'status', 1],
    ['its stat', 'stat', 1],
    ['its wait channel', 'wchan', 1],
    ['its status again', 'status', 2],
  ])('takes a process that is gone when it reads %s as not waiting', (_c, file, gone) => {
    const sleeping = sleepingProcessReads({ waitChannel: 'do_select' });
    let reads = 0;
    const seen = waitsForInput(sampledProcess, (path) => {
      if (path.endsWith(`/${file}`)) reads += 1;
      return path.endsWith(`/${file}`) && reads === gone ? undefined : sleeping(path);
    });
    expect({ seen, reads }).toEqual({ seen: false, reads: gone });
  });
  it('takes a process with another start time as not waiting', () => {
    const another = { ...sampledProcess, startTime: '778' };
    expect(waitsForInput(another, sleepingProcessReads({ waitChannel: 'do_select' }))).toBe(false);
  });
  it('rejects timer sleep as an input wait', () => {
    expect(waitsForInput(sampledProcess, sleepingProcessReads(timerSleepSample))).toBe(false);
  });
  it('takes an idle process that waits in its event loop as waiting for input', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the waiting check reads process state from /proc',
    });
    const idle = spawn(process.execPath, ['-e', idleProcessSource], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const { pid } = idle;
      if (pid === undefined) throw new Error('the idle process did not start');
      await startedLooping(idle);
      const owned = { pid, startTime: processStat(pid)?.startTime ?? '' };

      await expect.poll(() => waitsForInput(owned), { interval: 5 }).toBe(true);
    } finally {
      idle.kill('SIGKILL');
    }
  });
});
