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

type HarnessMode = 'finishes' | 'hangs' | 'exits-before-loading';

const runBounded = (
  mode: HarnessMode,
  loadStallMilliseconds: number,
  loadBound: { readonly loadBoundMilliseconds?: number } = {},
) =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => [mode, String(loadStallMilliseconds), reportPath],
    boundMilliseconds: runBoundMilliseconds,
    ...loadBound,
    onTranscript: answerInOrder([]),
  });

const stoppedAt = (transcript: string) => ({
  run: transcript.includes('<<BOUND REACHED: '),
  load: transcript.includes('<<LOAD BOUND REACHED: '),
});

describe('the bounds on a harness at a real terminal', () => {
  it(
    'start the run bound once the harness has loaded, so a harness that loads slower than its run bound still finishes',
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
    'stop a harness at the run bound when it is still running after it loaded',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await runBounded('hangs', 0);

      expect({ code: run.code, stopped: stoppedAt(run.transcript) }).toEqual({
        code: null,
        stopped: { run: true, load: false },
      });
    },
    testBoundMilliseconds,
  );

  it(
    'stop a harness at the load bound when it has not loaded by then',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await runBounded('finishes', 3 * runBoundMilliseconds, {
        loadBoundMilliseconds: runBoundMilliseconds,
      });

      expect({ code: run.code, stopped: stoppedAt(run.transcript) }).toEqual({
        code: null,
        stopped: { run: false, load: true },
      });
    },
    testBoundMilliseconds,
  );

  it(
    'refuse a harness that exits before it says it has loaded, since its run would have had no run bound',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      await expect(runBounded('exits-before-loading', 0)).rejects.toThrow(
        'The harness exited before it called harnessLoaded.',
      );
    },
    testBoundMilliseconds,
  );
});
