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
import { terminalReads, type TerminalReader } from './terminal-reads.js';

const harness = fileURLToPath(new URL('./terminal-reads-harness.ts', import.meta.url));
const runBoundMilliseconds = 8_000;
const testBoundMilliseconds = Number(harnessTestBound(runBoundMilliseconds));

const readAtTerminal = (reader: string, typed: (typeof terminalReads)[TerminalReader]['typed']) =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => [reader, reportPath],
    boundMilliseconds: runBoundMilliseconds,
    holdsUntilReleased: true,
    onTranscript: answerInOrder(typed),
  });

describe('terminal reads on a real terminal', () => {
  for (const [reader, read] of Object.entries(terminalReads)) {
    it(
      `ends the ${reader} read as ${read.ends}`,
      async (context) => {
        requireLane(context, {
          lane: 'ubuntu-latest',
          condition: process.platform === 'linux' && scriptAvailable(),
          reason: realTerminalReason,
        });

        const run = await readAtTerminal(reader, read.typed);

        expect(run.report, run.transcript).toEqual({ reader, read: read.ends });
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

        const run = await readAtTerminal(reader, read.typed);

        expect(run.code, run.transcript).toBe(naturalExitCode);
      },
      testBoundMilliseconds,
    );
  }
});
