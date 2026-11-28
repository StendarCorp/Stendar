import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import {
  harnessTestBound,
  realTerminalReason,
  runHarnessAtTerminal,
  scriptAvailable,
  typeAfterResize,
  type PtyRun,
} from './pty-driver.js';

const harness = fileURLToPath(new URL('./type-ahead-pty-harness.ts', import.meta.url));
const acceptancePrompt = 'Accept this request? Type yes to continue: ';
const emergencyTermsTitle = 'Proposed emergency authority';
const tooSmall = 'The terminal is too small to show the complete emergency authority terms';
const runBoundMilliseconds = 15_000;
const standardTerminal = { rows: 24, columns: 80 };
const testBoundMilliseconds = Number(harnessTestBound(runBoundMilliseconds));

const acceptAfterResize = (size: { readonly rows: number; readonly columns: number }) =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => ['emergency', reportPath],
    startSize: standardTerminal,
    boundMilliseconds: runBoundMilliseconds,
    onTranscript: typeAfterResize({
      waitsAt: (transcript) => transcript.includes(acceptancePrompt),
      size,
      typed: 'yes\r',
    }),
  });

const shownBeforePrompt = (run: PtyRun): void => {
  expect(run.code, run.transcript).toBe(0);
  expect(run.transcript.indexOf(emergencyTermsTitle)).toBeGreaterThan(-1);
  expect(run.transcript.indexOf(emergencyTermsTitle)).toBeLessThan(
    run.transcript.indexOf(acceptancePrompt),
  );
};

describe('requests decide --accept of an emergency authority grant on a real terminal', () => {
  it(
    'declines a yes typed after the terminal was made narrower than a shown row, with no decision call',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await acceptAfterResize({ rows: 24, columns: 40 });

      shownBeforePrompt(run);
      expect(run.report, run.transcript).toEqual({ exitCode: 2, decisionCalls: [] });
      expect(run.transcript).toContain(tooSmall);
    },
    testBoundMilliseconds,
  );

  it(
    'accepts a yes typed after the terminal was resized to a size that still shows every row',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await acceptAfterResize({ rows: 24, columns: 100 });

      shownBeforePrompt(run);
      expect(run.report, run.transcript).toEqual({
        exitCode: 0,
        decisionCalls: ['authority.decision.begin', 'authority.decision.accept'],
      });
    },
    testBoundMilliseconds,
  );
});
