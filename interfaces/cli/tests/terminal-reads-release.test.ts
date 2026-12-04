import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import {
  answerInOrder,
  harnessTestBound,
  naturalExitCode,
  realTerminalReason,
  runHarnessAtTerminal,
  scriptAvailable,
} from './pty-driver.js';
import { terminalReads, type TerminalRead } from './terminal-reads.js';

const harness = fileURLToPath(new URL('./terminal-reads-harness.ts', import.meta.url));
const runBoundMilliseconds = 8_000;
const testBoundMilliseconds = Number(harnessTestBound(runBoundMilliseconds));

const readsAtTerminal: readonly (readonly [string, TerminalRead])[] = Object.entries(terminalReads);

const readAtTerminal = (reader: string, read: TerminalRead) =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => [reader, reportPath],
    boundMilliseconds: runBoundMilliseconds,
    holdsUntilReleased: true,
    ...(read.leavesNothingForTheShell === true
      ? { leftoverAfterExit: true, widensQuietWindow: true }
      : {}),
    onTranscript: answerInOrder(read.typed),
  });

describe('terminal reads on a real terminal', () => {
  for (const [reader, read] of readsAtTerminal) {
    it(
      `ends the ${reader} read as ${read.ends}`,
      async (context) => {
        requireLane(context, {
          lane: 'ubuntu-latest',
          condition: process.platform === 'linux' && scriptAvailable(),
          reason: realTerminalReason,
        });

        const run = await readAtTerminal(reader, read);

        expect(run.report, run.transcript).toEqual({ reader, read: read.ends });
        if (read.leavesNothingForTheShell === true) {
          expect(run.leftoverAfterExit, run.transcript).toBe('');
        }
      },
      testBoundMilliseconds,
    );

    it(
      `lets the process exit by itself once the ${reader} read ends`,
      async (context) => {
        requireLane(context, {
          lane: 'ubuntu-latest',
          condition: process.platform === 'linux' && scriptAvailable(),
          reason: realTerminalReason,
        });

        const run = await readAtTerminal(reader, read);

        expect(run.code, run.transcript).toBe(naturalExitCode);
      },
      testBoundMilliseconds,
    );
  }
});
