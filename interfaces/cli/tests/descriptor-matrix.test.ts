import { execFileSync, spawn, type StdioOptions } from 'node:child_process';
import { posixCommand } from '@stendar/control/contracts/shell-words';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import {
  bundleHarness,
  realTerminalReason,
  scriptAvailable,
  type BundledHarness,
} from './pty-driver.js';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';

const harnessSource = fileURLToPath(new URL('./descriptor-matrix-harness.ts', import.meta.url));
const childBoundMilliseconds = 15_000;
const secret = 'descriptor-matrix-secret';

const refusals = {
  notOpen: 'The secret input descriptor is not open',
  openedLater: 'The secret input descriptor was opened after the command started',
  notContent: 'The secret input descriptor must name a file, pipe, or socket',
  pipeWrittenHere: 'The secret input descriptor names a pipe this process writes',
  standardOutput: 'The secret input descriptor names standard output or standard error',
} as const;

type Refusal = keyof typeof refusals;

type Expected =
  | { readonly accepted: true }
  | { readonly refused: Refusal }
  | { readonly everyRefused: readonly Refusal[] };

type Launch =
  | { readonly via: 'shell'; readonly script: string }
  | {
      readonly via: 'spawn';
      readonly step: string;
      readonly target: string;
      readonly stdio: StdioOptions;
    }
  | { readonly via: 'shell-with-socket'; readonly script: string }
  | { readonly via: 'terminal'; readonly target: string; readonly redirect: string };

interface Row {
  readonly kind: string;
  readonly launch: Launch;
  readonly expected: Expected;
  readonly linuxReason?: string;
}

const harnessArguments = (step: string, target: string): string =>
  `"$1" "$2" "$3" ${step} ${target}`;

const reads = (target: string): string => harnessArguments('read', target);

const closeInherited =
  'for open in /proc/$$/fd/*; do fd=${open##*/}; if [ "$fd" -gt 3 ]; then eval "exec $fd<&-"; fi; done';

const rows: readonly Row[] = [
  {
    kind: 'a closed descriptor',
    launch: { via: 'shell', script: `exec ${reads('200')}` },
    expected: { refused: 'notOpen' },
  },
  {
    kind: 'standard input as a caller pipe',
    launch: { via: 'shell', script: `printf "%s" "$4" | ${reads('0')}` },
    expected: { accepted: true },
  },
  {
    kind: 'a duplicate of standard input as a caller pipe',
    launch: { via: 'shell', script: `printf "%s" "$4" | ${reads('3')} 3<&0` },
    expected: { accepted: true },
  },
  {
    kind: 'standard input as a file',
    launch: { via: 'shell', script: `exec ${reads('0')} <"$6"` },
    expected: { accepted: true },
  },
  {
    kind: 'standard input as a FIFO',
    launch: {
      via: 'shell',
      script: `( printf "%s" "$4" > "$5" ) & ${reads('0')} <"$5"; status=$?; wait; exit $status`,
    },
    expected: { accepted: true },
  },
  {
    kind: 'standard input as a caller socket',
    launch: { via: 'shell-with-socket', script: `exec ${reads('0')} 0<&3` },
    expected: { accepted: true },
  },
  {
    kind: 'standard input sharing one socket with standard output',
    launch: { via: 'shell-with-socket', script: `exec ${reads('0')} 0<&3 1>&3` },
    expected: { accepted: true },
  },
  {
    kind: 'a duplicate of standard input sharing one socket with standard output',
    launch: { via: 'shell-with-socket', script: `exec ${reads('4')} 0<&3 1>&3 4<&3` },
    expected: { refused: 'standardOutput' },
  },
  {
    kind: 'standard output as a pipe',
    launch: { via: 'shell', script: `${reads('1')} | cat` },
    expected: { refused: 'pipeWrittenHere' },
  },
  {
    kind: 'a duplicate of standard output as a pipe',
    launch: { via: 'shell', script: `${reads('3')} 3>&1 | cat` },
    expected: { refused: 'pipeWrittenHere' },
  },
  {
    kind: 'standard output as a socket',
    launch: { via: 'spawn', step: 'read', target: '1', stdio: ['ignore', 'pipe', 'ignore'] },
    expected: { refused: 'standardOutput' },
  },
  {
    kind: 'a duplicate of standard output as a socket',
    launch: { via: 'shell-with-socket', script: `exec ${reads('3')} 3>&1` },
    expected: { refused: 'standardOutput' },
  },
  {
    kind: 'standard output as a file',
    launch: { via: 'shell', script: `exec ${reads('1')} >>"$7"` },
    expected: { refused: 'standardOutput' },
  },
  {
    kind: 'a duplicate of standard output as a file',
    launch: { via: 'shell', script: `exec ${reads('3')} >>"$7" 3>&1` },
    expected: { refused: 'standardOutput' },
  },
  {
    kind: 'standard error as a pipe',
    launch: { via: 'shell', script: `${reads('2')} 2> >(cat)` },
    expected: { refused: 'pipeWrittenHere' },
  },
  {
    kind: 'a duplicate of standard error as a pipe',
    launch: { via: 'shell', script: `${reads('3')} 2> >(cat) 3>&2` },
    expected: { refused: 'pipeWrittenHere' },
  },
  {
    kind: 'standard error as a socket',
    launch: { via: 'spawn', step: 'read', target: '2', stdio: ['ignore', 'ignore', 'pipe'] },
    expected: { refused: 'standardOutput' },
  },
  {
    kind: 'a duplicate of standard error as a socket',
    launch: { via: 'shell-with-socket', script: `exec ${reads('4')} 2>&3 4>&2` },
    expected: { refused: 'standardOutput' },
  },
  {
    kind: 'standard error as a file',
    launch: { via: 'shell', script: `exec ${reads('2')} 2>>"$7"` },
    expected: { refused: 'standardOutput' },
  },
  {
    kind: 'a duplicate of standard error as a file',
    launch: { via: 'shell', script: `exec ${reads('3')} 2>>"$7" 3>&2` },
    expected: { refused: 'standardOutput' },
  },
  {
    kind: 'every descriptor Node opened for itself',
    launch: {
      via: 'shell',
      script: `${closeInherited}; exec ${harnessArguments('node-internal', '')}`,
    },
    expected: { everyRefused: ['notContent', 'pipeWrittenHere'] },
  },
  {
    kind: "the command's own socket",
    launch: { via: 'shell', script: `exec ${harnessArguments('own-socket', '')}` },
    expected: { everyRefused: ['openedLater'] },
  },
  {
    kind: 'a caller pipe',
    launch: { via: 'shell', script: `exec ${reads('3')} 3< <(printf "%s" "$4")` },
    expected: { accepted: true },
  },
  {
    kind: 'a duplicate of a caller pipe',
    launch: { via: 'shell', script: `exec ${reads('4')} 3< <(printf "%s" "$4") 4<&3` },
    expected: { accepted: true },
  },
  {
    kind: 'a caller pipe whose write end the caller also passed',
    launch: { via: 'shell', script: `exec ${reads('3')} 3< <(true) 4>/dev/fd/3` },
    expected: { refused: 'pipeWrittenHere' },
    linuxReason: 'only Linux reopens a pipe through /dev/fd for writing',
  },
  {
    kind: 'a FIFO whose writer is another process',
    launch: {
      via: 'shell',
      script: `( printf "%s" "$4" > "$5" ) & ${reads('3')} 3<"$5"; status=$?; wait; exit $status`,
    },
    expected: { accepted: true },
  },
  {
    kind: 'a duplicate of a FIFO whose writer is another process',
    launch: {
      via: 'shell',
      script: `( printf "%s" "$4" > "$5" ) & ${reads('4')} 3<"$5" 4<&3; status=$?; wait; exit $status`,
    },
    expected: { accepted: true },
  },
  {
    kind: 'a FIFO the caller also opened for writing',
    launch: { via: 'shell', script: `exec ${reads('3')} 4<>"$5" 3<"$5"` },
    expected: { refused: 'pipeWrittenHere' },
  },
  {
    kind: 'a caller pipe while standard output is a pipe',
    launch: { via: 'shell', script: `${reads('3')} 3< <(printf "%s" "$4") | cat` },
    expected: { accepted: true },
  },
  {
    kind: 'a regular file',
    launch: { via: 'shell', script: `exec ${reads('3')} 3<"$6"` },
    expected: { accepted: true },
  },
  {
    kind: 'a duplicate of a regular file',
    launch: { via: 'shell', script: `exec ${reads('4')} 3<"$6" 4<&3` },
    expected: { accepted: true },
  },
  {
    kind: 'a regular file whose permissions change after the command starts',
    launch: { via: 'shell', script: `exec ${harnessArguments('chmod', '3')} 3<"$6"` },
    expected: { accepted: true },
  },
  {
    kind: 'a caller socket',
    launch: {
      via: 'spawn',
      step: 'read',
      target: '3',
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    },
    expected: { accepted: true },
  },
  {
    kind: 'a regular file while standard output is another file',
    launch: { via: 'shell', script: `exec ${reads('3')} 3<"$6" >>"$7"` },
    expected: { accepted: true },
  },
  {
    kind: 'a duplicate of a caller socket',
    launch: { via: 'shell-with-socket', script: `exec ${reads('4')} 4<&3` },
    expected: { accepted: true },
  },
  {
    kind: 'a terminal',
    launch: { via: 'terminal', target: '0', redirect: '' },
    expected: { refused: 'notContent' },
    linuxReason: realTerminalReason,
  },
  {
    kind: 'a duplicate of a terminal',
    launch: { via: 'terminal', target: '3', redirect: '3<&0' },
    expected: { refused: 'notContent' },
    linuxReason: realTerminalReason,
  },
];

interface Run {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly stderr: string;
}

const roots: string[] = [];
let bundled: BundledHarness | undefined;

beforeAll(async () => {
  bundled = await bundleHarness(harnessSource);
}, 60_000);

afterAll(async () => {
  await bundled?.remove();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

const bounded = (command: string, args: readonly string[], stdio: StdioOptions): Promise<Run> =>
  new Promise((resolve) => {
    const child = spawn(command, args, {
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      stdio,
      timeout: childBoundMilliseconds,
      killSignal: 'SIGKILL',
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const caller = child.stdio[3];
    if (caller !== null && caller !== undefined && 'write' in caller) {
      caller.on('error', () => undefined);
      caller.end(secret);
    }
    child.once('exit', (code, signal) => {
      resolve({ code, timedOut: signal === 'SIGKILL' && child.killed, stderr });
    });
  });

const launched = (launch: Launch, report: string, root: string): Promise<Run> => {
  if (bundled === undefined) throw new Error('the descriptor matrix harness was not bundled');
  const harness = bundled.path;
  const fifo = join(root, 'caller.fifo');
  const file = join(root, 'caller.secret');
  const output = join(root, 'output.log');
  const shellArgs = (script: string) => [
    '-c',
    script,
    'descriptor-matrix',
    process.execPath,
    harness,
    report,
    secret,
    fifo,
    file,
    output,
  ];
  switch (launch.via) {
    case 'shell':
      return bounded('bash', shellArgs(`set -o pipefail; ${launch.script}`), [
        'ignore',
        'ignore',
        'pipe',
      ]);
    case 'shell-with-socket':
      return bounded('bash', shellArgs(launch.script), ['ignore', 'pipe', 'pipe', 'pipe']);
    case 'spawn':
      return bounded(process.execPath, [harness, report, launch.step, launch.target], launch.stdio);
    case 'terminal': {
      const command = posixCommand([process.execPath, harness, report, 'read', launch.target]);
      return bounded(
        'script',
        ['-qec', `${command} ${launch.redirect}`, '/dev/null'],
        ['pipe', 'ignore', 'pipe'],
      );
    }
  }
};

interface Outcome {
  readonly fd: number;
  readonly accepted?: string;
  readonly refused?: string;
  readonly open?: boolean;
}

const secretDigest = createHash('sha256').update(secret).digest('hex');

const optional = (value: unknown, type: 'string' | 'boolean'): boolean =>
  value === undefined || typeof value === type;

const isOutcome = (value: unknown): value is Outcome =>
  typeof value === 'object' &&
  value !== null &&
  'fd' in value &&
  typeof value.fd === 'number' &&
  optional('accepted' in value ? value.accepted : undefined, 'string') &&
  optional('refused' in value ? value.refused : undefined, 'string') &&
  optional('open' in value ? value.open : undefined, 'boolean');

const outcomesIn = (text: string): readonly Outcome[] | undefined => {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed) && parsed.every(isOutcome) ? parsed : undefined;
};

const refusalNamed = (message: string | undefined): Refusal | undefined =>
  (Object.keys(refusals) as Refusal[]).find((refusal) => refusals[refusal] === message);

const observed = async (row: Row): Promise<unknown> => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-descriptor-matrix-'));
  roots.push(root);
  execFileSync('mkfifo', ['-m', '600', join(root, 'caller.fifo')]);
  await writeFile(join(root, 'caller.secret'), secret, { mode: 0o600 });
  await writeFile(join(root, 'output.log'), '', { mode: 0o600 });
  const report = join(root, 'report.json');
  const run = await launched(row.launch, report, root);
  if (run.timedOut || run.code !== 0) return run;
  const outcomes = outcomesIn(await readFile(report, 'utf8'));
  if (outcomes === undefined) return { malformedReport: report };
  const closedByRefusal = outcomes.filter(
    (outcome) =>
      outcome.refused !== undefined &&
      outcome.refused !== refusals.notOpen &&
      outcome.open !== true,
  );
  if (closedByRefusal.length > 0) return { closedByRefusal };
  const { expected } = row;
  if ('everyRefused' in expected) {
    const seen = new Set(
      outcomes.map((outcome) => refusalNamed(outcome.refused) ?? JSON.stringify(outcome)),
    );
    return { everyRefused: [...seen].toSorted() };
  }
  const [outcome] = outcomes;
  if (outcome === undefined || outcomes.length !== 1) return { outcomes };
  if (outcome.accepted === secretDigest) return { accepted: true };
  const refusal = refusalNamed(outcome.refused);
  return refusal === undefined ? outcome : { refused: refusal };
};

const refusalLabels: Readonly<Record<Refusal, string>> = {
  notOpen: 'not open',
  openedLater: 'opened after the command started',
  notContent: 'not a file, pipe, or socket',
  pipeWrittenHere: 'a pipe this process writes',
  standardOutput: 'standard output or standard error',
};

const testName = (row: Row): string => {
  const { expected } = row;
  if ('accepted' in expected) return `accepts ${row.kind}`;
  if ('refused' in expected) return `refuses ${row.kind} as ${refusalLabels[expected.refused]}`;
  const labels = expected.everyRefused.map((refusal) => refusalLabels[refusal]).join(' or ');
  return `refuses ${row.kind}, each as ${labels}`;
};

const named = (selected: readonly Row[]) =>
  selected.map((row) => ({ ...row, name: testName(row) }));

describe('the caller descriptor check across descriptor kinds', () => {
  it.for(named(rows.filter((row) => row.linuxReason === undefined)))(
    '$name',
    { timeout: 30_000 },
    async (row) => {
      expect(await observed(row)).toEqual(row.expected);
    },
  );

  it.for(named(rows.filter((row) => row.linuxReason !== undefined)))(
    '$name',
    { timeout: 30_000 },
    async (row, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition:
          process.platform === 'linux' && (row.launch.via !== 'terminal' || scriptAvailable()),
        reason: row.linuxReason ?? '',
      });
      expect(await observed(row)).toEqual(row.expected);
    },
  );
});
