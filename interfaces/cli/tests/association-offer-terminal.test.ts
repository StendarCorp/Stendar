import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import {
  answerInOrder,
  bundleHarness,
  harnessTestBound,
  inCookedMode,
  realTerminalReason,
  runHarnessAtTerminal,
  scriptAvailable,
} from './pty-driver.js';

const source = fileURLToPath(new URL('./consent-pty-harness.ts', import.meta.url));
const prompt = 'Offer this association to the agent? Type yes to continue: ';
const boundMilliseconds = 15_000;
const testBoundMilliseconds = Number(2 * harnessTestBound(boundMilliseconds));

it(
  'distinguishes agents with the same name by ID and issue date and shows the earlier credential expiry before confirmation',
  async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux' && scriptAvailable(),
      reason: realTerminalReason,
    });
    const harness = await bundleHarness(source);
    try {
      for (const [key, digit] of [
        ['first-credential', '1'],
        ['second-credential', '2'],
      ] as const) {
        const run = await runHarnessAtTerminal({
          harness: harness.path,
          args: (reportPath) => ['owner-association-offer', reportPath, key],
          startSize: { rows: 24, columns: 80 },
          terminalModeAfterExit: true,
          boundMilliseconds,
          onTranscript: answerInOrder([{ after: prompt, type: '\u0003', immediately: true }]),
        });
        expect(run.code, run.transcript).toBe(0);
        expect(run.report).toMatchObject({ exitCode: 2, changeCalls: [] });
        expect(inCookedMode(run.terminalModeAfterExit)).toBe(true);
        const at = run.transcript.indexOf(prompt);
        expect(at).toBeGreaterThan(0);
        const shown = run.transcript.slice(0, at);
        expect(shown).toContain(`Agent: agent-${digit}`);
        expect(shown).toContain(String.raw`Agent name: "Reader \"A\"\n\u001b[2J\u202e"`);
        expect(shown).not.toContain('\u001b[2J');
        expect(shown).not.toContain('\u202e');
        expect(shown).toContain(`Credential: ncr_${digit.repeat(32)}`);
        expect(shown).toContain(`Credential issued: 2026-12-0${digit}T00:00:00.000Z`);
        expect(shown).toContain('Credential scopes: actions:read, audit:read');
        expect(shown).toContain('Credential expires: 2027-01-01T00:00:00.000Z');
        const lines = shown.split(/\r?\n/u);
        const start = lines.indexOf('Association ends: 2027-01-20T00:00:00.000Z');
        expect(start).toBeGreaterThan(0);
        const end = lines.indexOf(
          'It cannot change who owns this installation or make owner decisions for you.',
        );
        expect(end).toBeGreaterThan(0);
        expect(
          lines
            .slice(end + 1)
            .join('')
            .trim(),
        ).toBe(
          'You confirm this offer on this computer. The audit records it as a same-computer confirmation, which is weaker than one from a separate device.',
        );
        expect(lines.slice(start + 1, end)).toEqual([
          'The agent could use your owner view in 3 operations:',
          '  action.list',
          '  action.read',
          '  audit.read',
        ]);
      }
    } finally {
      await harness.remove();
    }
  },
  testBoundMilliseconds,
);
