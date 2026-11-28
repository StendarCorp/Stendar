import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import {
  answerInOrder,
  harnessTestBound,
  realTerminalReason,
  runHarnessAtTerminal,
  scriptAvailable,
  type PtyRun,
  type StdinSource,
} from './pty-driver.js';

const harness = fileURLToPath(new URL('./type-ahead-pty-harness.ts', import.meta.url));
const acceptancePrompt = 'Accept this request? Type yes to continue: ';
const valuationTermsTitle = 'Proposed valuation setting';
const notAtTerminal = 'A person must accept it at a terminal.';
const runBoundMilliseconds = 15_000;
const testBoundMilliseconds = Number(harnessTestBound(runBoundMilliseconds));

const acceptValuation = (input: {
  readonly stdinFrom?: StdinSource;
  readonly typedAhead?: string;
  readonly afterPrompt?: string;
}): Promise<PtyRun> =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => ['valuation', reportPath],
    boundMilliseconds: runBoundMilliseconds,
    ...(input.stdinFrom === undefined ? {} : { stdinFrom: input.stdinFrom }),
    ...(input.typedAhead === undefined ? {} : { typedAhead: input.typedAhead }),
    onTranscript: answerInOrder(
      input.afterPrompt === undefined ? [] : [{ after: acceptancePrompt, type: input.afterPrompt }],
    ),
  });

const declinedWithoutDecision = (run: PtyRun): void => {
  expect(run.code, run.transcript).toBe(0);
  expect(run.report, run.transcript).toEqual({ exitCode: 2, decisionCalls: [] });
  expect(run.transcript).toContain('requests-decide-declined');
};

describe('requests decide --accept of a valuation request on a real terminal', () => {
  it.for([
    ['/dev/null', { kind: 'dev-null' }],
    ['a pipe that sends yes', { kind: 'pipe', text: 'yes\n' }],
  ] satisfies readonly (readonly [string, StdinSource])[])(
    'declines with exit 2 and makes no decision call when stdin is %s and stderr is the terminal',
    { timeout: testBoundMilliseconds },
    async ([_name, stdinFrom], context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await acceptValuation({ stdinFrom });

      declinedWithoutDecision(run);
      expect(run.transcript).toContain(notAtTerminal);
      expect(run.transcript).not.toContain(valuationTermsTitle);
      expect(run.transcript).not.toContain(acceptancePrompt);
    },
  );

  it(
    'does not accept on a yes typed before its terms and prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await acceptValuation({ typedAhead: 'yes\r', afterPrompt: 'no\r' });

      declinedWithoutDecision(run);
      expect(run.transcript).toContain(valuationTermsTitle);
    },
    testBoundMilliseconds,
  );

  it(
    'accepts on a yes typed after its terms and prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await acceptValuation({ afterPrompt: 'yes\r' });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report, run.transcript).toEqual({
        exitCode: 0,
        decisionCalls: ['authority.decision.begin', 'authority.decision.accept'],
      });
      expect(run.transcript.indexOf(valuationTermsTitle)).toBeLessThan(
        run.transcript.indexOf(acceptancePrompt),
      );
    },
    testBoundMilliseconds,
  );
});
