import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import { processWaitingOrGone, releasedByVariable, typingOnceWaiting } from './pty-driver.js';
import { recordProcess, signalProcessGroup } from '@stendar/control/resources/process-signal';

const harness = fileURLToPath(
  new URL('./capability-controls-terminal-harness.ts', import.meta.url),
);
const tsxDirectory = fileURLToPath(new URL('../../../apps/local-runtime/', import.meta.url));
const exitWithinMilliseconds = 5_000;
const rawModeMarker = '[harness] raw mode on';
const confirmationPrompt = 'Type enable to continue: ';
const loginPrompt = 'Login passphrase: ';
const scriptCommandAvailable = spawnSync('script', ['--version'], { stdio: 'ignore' }).status === 0;

type CommandKind = 'decide' | 'enable-live';

interface TerminalRun {
  readonly exitedByItself: boolean;
  readonly exitCode: number | null;
  readonly output: string;
}

const shellQuoted = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

interface TypingStep {
  readonly when: string;
  readonly type: string;
}

const runOnPseudoTerminal = (input: {
  readonly kind: CommandKind;
  readonly loginAtTerminal?: boolean;
  readonly refuseTerminalRestore?: boolean;
  readonly steps: readonly TypingStep[];
}): Promise<TerminalRun> =>
  new Promise((resolve, reject) => {
    const gateDirectory = mkdtempSync(join(tmpdir(), 'stendar-raw-mode-gate-'));
    const releasePath = join(gateDirectory, 'released');
    const command = [process.execPath, '--import', 'tsx', harness, input.kind]
      .map(shellQuoted)
      .join(' ');
    const terminal = spawn('script', ['-qec', command, '/dev/null'], {
      cwd: tsxDirectory,
      env: {
        PATH: process.env.PATH,
        TERM: 'dumb',
        ...(input.steps.some((step) => step.when === rawModeMarker)
          ? { [releasedByVariable]: releasePath }
          : {}),
        ...(input.loginAtTerminal === true ? { STENDAR_HARNESS_LOGIN_AT_TERMINAL: '1' } : {}),
        ...(input.refuseTerminalRestore === true
          ? { STENDAR_HARNESS_REFUSE_TERMINAL_RESTORE: '1' }
          : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const leader = terminal.pid === undefined ? undefined : recordProcess(terminal.pid);
    let terminalClosed = false;
    const type = typingOnceWaiting({
      terminalPid: terminal.pid,
      write: (text) => terminal.stdin.write(text),
      closed: () => terminalClosed,
    });
    const releaseOnceForwarded = (): void => {
      if (terminalClosed) return;
      if (terminal.pid === undefined || processWaitingOrGone(terminal.pid)) {
        writeFileSync(releasePath, '');
        return;
      }
      setTimeout(releaseOnceForwarded, 1);
    };
    let output = '';
    let seen = 0;
    let next = 0;
    let deadline: NodeJS.Timeout | undefined;
    terminal.stdout.setEncoding('utf8');
    terminal.stderr.setEncoding('utf8');
    const observe = (chunk: string) => {
      output += chunk;
      for (let step = input.steps[next]; step !== undefined; step = input.steps[next]) {
        const found = output.indexOf(step.when, seen);
        if (found === -1) return;
        seen = found + step.when.length;
        next += 1;
        type(
          step.type,
          step.when === rawModeMarker ? { now: true, written: releaseOnceForwarded } : undefined,
        );
      }
      deadline ??= setTimeout(() => {
        if (leader !== undefined) signalProcessGroup(leader, 'SIGKILL');
      }, exitWithinMilliseconds);
    };
    terminal.stdout.on('data', observe);
    terminal.stderr.on('data', observe);
    terminal.on('error', reject);
    terminal.on('close', (code, signal) => {
      terminalClosed = true;
      clearTimeout(deadline);
      rmSync(gateDirectory, { recursive: true, force: true });
      resolve({ exitedByItself: signal === null, exitCode: code, output });
    });
  });

const decodeOperations = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const operationsIn = (output: string): readonly string[] => {
  const line = /\[harness\] operations (\[.*\])/u.exec(output)?.[1];
  if (line === undefined) throw new Error(`the harness reported no operations:\n${output}`);
  return decodeOperations(line);
};

const readOperation: Record<CommandKind, string> = {
  decide: 'authority.control-change.read',
  'enable-live': 'authority.capability-controls.read',
};

const declinedWithoutAnyDecision = (run: TerminalRun, kind: CommandKind, reason: string): void => {
  expect(run.exitCode, run.output).toBe(2);
  expect(run.output).toContain(reason);
  expect(run.output).not.toContain(confirmationPrompt);
  expect(new Set(operationsIn(run.output))).toEqual(new Set([readOperation[kind]]));
};

const kinds: readonly CommandKind[] = ['decide', 'enable-live'];
const interruptedReason = 'Run the command again and type enable to continue.';

describe('a capability controls confirmation on a real terminal exits by itself after the type-ahead drain declines', () => {
  it.for(kinds)(
    '%s exits 2 and makes no decision or create call after Ctrl-C during the drain',
    { timeout: 20_000 },
    async (kind, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptCommandAvailable,
        reason: 'the pseudo-terminal comes from the util-linux script command',
      });

      const run = await runOnPseudoTerminal({
        kind,
        steps: [{ when: rawModeMarker, type: '\u0003' }],
      });

      expect(run.exitedByItself, run.output).toBe(true);
      declinedWithoutAnyDecision(run, kind, interruptedReason);
    },
  );

  it.for(kinds)(
    '%s exits 2 and makes no decision or create call after Ctrl-C during the drain that follows a login passphrase typed at the same terminal',
    { timeout: 20_000 },
    async (kind, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptCommandAvailable,
        reason: 'the pseudo-terminal comes from the util-linux script command',
      });

      const run = await runOnPseudoTerminal({
        kind,
        loginAtTerminal: true,
        steps: [
          { when: loginPrompt, type: 'terminal-login-passphrase\r' },
          { when: rawModeMarker, type: '\u0003' },
        ],
      });

      expect(run.output).toContain('[harness] login passphrase read');
      expect(run.exitedByItself, run.output).toBe(true);
      declinedWithoutAnyDecision(run, kind, interruptedReason);
    },
  );

  it.for(kinds)(
    '%s exits 2 and makes no decision or create call when the terminal refuses to leave raw mode after the answer',
    { timeout: 20_000 },
    async (kind, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptCommandAvailable,
        reason: 'the pseudo-terminal comes from the util-linux script command',
      });

      const run = await runOnPseudoTerminal({
        kind,
        refuseTerminalRestore: true,
        steps: [{ when: confirmationPrompt, type: 'enable\r' }],
      });

      expect(run.exitedByItself, run.output).toBe(true);
      expect(run.exitCode, run.output).toBe(2);
      expect(run.output).toContain('The terminal input could not be read.');
      expect(new Set(operationsIn(run.output))).toEqual(new Set([readOperation[kind]]));
    },
  );
});

describe('a capability controls confirmation on a real terminal accepts enable typed after the prompt', () => {
  it.for(kinds)(
    '%s makes the decision and exits 0 by itself',
    { timeout: 20_000 },
    async (kind, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptCommandAvailable,
        reason: 'the pseudo-terminal comes from the util-linux script command',
      });

      const run = await runOnPseudoTerminal({
        kind,
        steps: [{ when: confirmationPrompt, type: 'enable\r' }],
      });

      expect(run.exitedByItself, run.output).toBe(true);
      expect(run.exitCode, run.output).toBe(0);
      expect(operationsIn(run.output)).toContain('authority.decision.accept');
    },
  );
});
