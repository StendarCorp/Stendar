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

const harness = fileURLToPath(new URL('./run-bound-harness.ts', import.meta.url));
const runBoundMilliseconds = 1_000;
const testBoundMilliseconds = Number(harnessTestBound(runBoundMilliseconds));

const runBounded = (mode: 'finishes' | 'hangs', loadStallMilliseconds: number) =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => [mode, String(loadStallMilliseconds), reportPath],
    boundMilliseconds: runBoundMilliseconds,
    onTranscript: answerInOrder([]),
  });

describe('the run bound of a harness at a real terminal', () => {
  it(
    'starts once the harness has loaded, so a harness that loads slower than its run bound still finishes',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await runBounded('finishes', 3 * runBoundMilliseconds);

      expect({ code: run.code, report: run.report }, run.transcript).toEqual({
        code: naturalExitCode,
        report: { mode: 'finishes' },
      });
    },
    testBoundMilliseconds,
  );

  it(
    'stops a harness that is still running when the run bound ends after it loaded',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await runBounded('hangs', 0);

      expect({ code: run.code, bounded: run.transcript.includes('<<BOUND REACHED: ') }).toEqual({
        code: null,
        bounded: true,
      });
    },
    testBoundMilliseconds,
  );
});
