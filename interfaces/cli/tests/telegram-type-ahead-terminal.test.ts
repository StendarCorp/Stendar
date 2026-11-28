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
  type TypedAnswer,
} from './pty-driver.js';
import { matching } from '../../../tests/matchers.js';

const harness = fileURLToPath(new URL('./telegram-decisions-pty-harness.ts', import.meta.url));
const turnOnPrompt = 'Turn on these Telegram decisions? [y/N] ';
const noLimitPrompt = 'Type no per-action limit to allow it: ';
const connectPrompt = 'Connect the Telegram account "Someone Else" (user ID 999001)? [y/N] ';
const rawModeMarker = '[harness] raw mode on';
const weaknessStatementStart = 'Telegram decisions are weaker than the CLI.';
const runBoundMilliseconds = 15_000;
const testBoundMilliseconds = Number(harnessTestBound(runBoundMilliseconds));

type Flow = 'capped' | 'no-limit' | 'no-limit-accepted-weakness' | 'connect';

const answerAtTerminal = (input: {
  readonly flow: Flow;
  readonly typedAhead: string;
  readonly answers: readonly TypedAnswer[];
}): Promise<PtyRun> =>
  runHarnessAtTerminal({
    harness,
    args: (reportPath) => [input.flow, reportPath],
    boundMilliseconds: runBoundMilliseconds,
    typedAhead: input.typedAhead,
    holdsUntilReleased: input.answers.some((answer) => answer.immediately === true),
    onTranscript: answerInOrder(input.answers),
  });

describe('a Telegram decisions confirmation on a real terminal counts only when typed after its prompt', () => {
  it(
    'does not turn on capped Telegram approvals on a y typed before the weakness statement and prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        flow: 'capped',
        typedAhead: 'y\r',
        answers: [{ after: turnOnPrompt, type: 'n\r' }],
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toMatchObject({ exitCode: 2, settingsChanges: [] });
      expect(run.transcript.lastIndexOf(weaknessStatementStart)).toBeLessThan(
        run.transcript.lastIndexOf(turnOnPrompt),
      );
    },
    testBoundMilliseconds,
  );

  it(
    'turns on capped Telegram approvals on a y typed after its prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        flow: 'capped',
        typedAhead: '',
        answers: [{ after: turnOnPrompt, type: 'y\r' }],
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toMatchObject({
        exitCode: 0,
        settingsChanges: [{ kind: 'approve_and_reject', cap: { kind: 'bounded', amount: '100' } }],
      });
    },
    testBoundMilliseconds,
  );

  it(
    'does not allow no per-action limit on the phrase typed before its prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        flow: 'no-limit-accepted-weakness',
        typedAhead: 'no per-action limit\r',
        answers: [{ after: noLimitPrompt, type: 'no\r' }],
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toMatchObject({ exitCode: 2, settingsChanges: [] });
      expect(run.transcript.lastIndexOf(weaknessStatementStart)).toBeLessThan(
        run.transcript.lastIndexOf(noLimitPrompt),
      );
    },
    testBoundMilliseconds,
  );

  it(
    'does not allow no per-action limit on the phrase typed after the y but before its prompt appeared, without --accept-weakness',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        flow: 'no-limit',
        typedAhead: '',
        answers: [
          { after: turnOnPrompt, type: 'y\rno per-action limit\r' },
          { after: noLimitPrompt, type: 'no\r' },
        ],
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toMatchObject({ exitCode: 2, settingsChanges: [] });
    },
    testBoundMilliseconds,
  );

  it(
    'allows no per-action limit after a y and the phrase are typed after their prompts, without --accept-weakness',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        flow: 'no-limit',
        typedAhead: '',
        answers: [
          { after: turnOnPrompt, type: 'y\r' },
          { after: noLimitPrompt, type: 'no per-action limit\r' },
        ],
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toMatchObject({
        exitCode: 0,
        settingsChanges: [{ kind: 'approve_and_reject', cap: { kind: 'unbounded' } }],
      });
    },
    testBoundMilliseconds,
  );

  it(
    'does not connect the Telegram account on a y typed before its prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        flow: 'connect',
        typedAhead: 'y\r',
        answers: [{ after: connectPrompt, type: 'n\r' }],
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toMatchObject({ exitCode: 2, confirmedAccounts: [] });
      expect(run.report).toHaveProperty(
        'operations',
        matching.arrayContaining(['messaging.channel.cancel']),
      );
    },
    testBoundMilliseconds,
  );

  it(
    'connects the Telegram account on a y typed after its prompt appeared',
    async (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        flow: 'connect',
        typedAhead: '',
        answers: [{ after: connectPrompt, type: 'y\r' }],
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toMatchObject({
        exitCode: 0,
        confirmedAccounts: [{ channelId: `mch_${'a'.repeat(32)}`, platformUserId: 999_001 }],
      });
    },
    testBoundMilliseconds,
  );

  it.for(['capped', 'no-limit-accepted-weakness'] as const)(
    'the %s flow shows no prompt, changes nothing, and exits by itself after a Ctrl-C during the type-ahead drain',
    { timeout: testBoundMilliseconds },
    async (flow, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: process.platform === 'linux' && scriptAvailable(),
        reason: realTerminalReason,
      });

      const run = await answerAtTerminal({
        flow,
        typedAhead: '',
        answers: [{ after: rawModeMarker, type: '\u0003', immediately: true }],
      });

      expect(run.code, run.transcript).toBe(0);
      expect(run.report).toMatchObject({ exitCode: 2, settingsChanges: [] });
      expect(run.transcript).not.toContain(turnOnPrompt);
      expect(run.transcript).not.toContain(noLimitPrompt);
    },
  );
});
