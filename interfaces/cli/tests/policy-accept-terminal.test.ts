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
const pagePrompt = /Press Enter to see rules \d+ to \d+ of 64, or type no to stop: /u;
const policyTitle = 'Proposed policy';
const tooSmall = "The terminal is too small to show each rule's result and limits";
const runBoundMilliseconds = 15_000;
const standardTerminal = { rows: 24, columns: 80 };
const testBoundMilliseconds = Number(harnessTestBound(runBoundMilliseconds));

const answerAfterResize = (input: {
  readonly policy: 'policy' | 'policy-paged';
  readonly waitsAt: (transcript: string) => boolean;
  readonly size: { readonly rows: number; readonly columns: number };
  readonly answer: string;
}) =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => [input.policy, reportPath],
    startSize: standardTerminal,
    boundMilliseconds: runBoundMilliseconds,
    onTranscript: typeAfterResize({
      waitsAt: input.waitsAt,
      size: input.size,
      typed: input.answer,
    }),
  });

const shownBefore = (run: PtyRun, prompt: string | RegExp): void => {
  expect(run.code, run.transcript).toBe(0);
  const promptAt =
    typeof prompt === 'string' ? run.transcript.indexOf(prompt) : run.transcript.search(prompt);
  expect(run.transcript.indexOf(policyTitle)).toBeGreaterThan(-1);
  expect(run.transcript.indexOf(policyTitle)).toBeLessThan(promptAt);
};

describe('requests decide --accept of a policy change on a real terminal', () => {
  it(
    'declines a yes typed after the terminal was made shorter than the shown rule summary, with no decision call',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAfterResize({
        policy: 'policy',
        waitsAt: (transcript) => transcript.includes(acceptancePrompt),
        size: { rows: 10, columns: 80 },
        answer: 'yes\r',
      });

      shownBefore(run, acceptancePrompt);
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

      const run = await answerAfterResize({
        policy: 'policy',
        waitsAt: (transcript) => transcript.includes(acceptancePrompt),
        size: { rows: 24, columns: 100 },
        answer: 'yes\r',
      });

      shownBefore(run, acceptancePrompt);
      expect(run.report, run.transcript).toEqual({
        exitCode: 0,
        decisionCalls: ['authority.decision.begin', 'authority.decision.accept'],
      });
    },
    testBoundMilliseconds,
  );

  it(
    'declines with no decision call and shows no acceptance prompt when Enter is pressed after the terminal was made shorter than a shown page',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAfterResize({
        policy: 'policy-paged',
        waitsAt: (transcript) => pagePrompt.test(transcript),
        size: { rows: 12, columns: 80 },
        answer: '\r',
      });

      shownBefore(run, pagePrompt);
      expect(run.report, run.transcript).toEqual({ exitCode: 2, decisionCalls: [] });
      expect(run.transcript).toContain(tooSmall);
      expect(run.transcript).not.toContain(acceptancePrompt);
    },
    testBoundMilliseconds,
  );
});
