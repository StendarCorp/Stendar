import { describe, expect, it } from 'vitest';

import { requiredEndStates } from '../src/required-end-states.js';
import { scenarioDeclarationFailures } from '../src/runner.js';
import { productionScenarios } from '../src/scenarios/registry.js';
import {
  terminalRuleInvariants,
  terminalRuleResults,
  terminalRuleScenario,
  type TerminalRuleObservation,
} from '../src/scenarios/terminal-rule.js';

const confirmationPrompt =
  'An SI agent may have started this command. If you are running it yourself, type "confirm" to continue: ';
const notice =
  'An SI agent may have started this command. Type your passphrase only if you started it yourself.';

const recoveryPrompts = 'Recovery code: \r\nLogin passphrase: \r\nConfirm login passphrase: \r\n';

const refusal = (code: string) => ({
  status: 2,
  stdout: '',
  stderr: `${code}: Run this command yourself in a terminal you opened.\n`,
});

const passing: TerminalRuleObservation = {
  piped: refusal('terminal-required'),
  descriptor: refusal('terminal-required'),
  automation: { status: 0, stdout: '{"kind":"capabilities"}', stderr: '' },
  markedWithoutTerminal: refusal('confirmation-required'),
  mistyped: {
    status: 2,
    transcript: `${confirmationPrompt}\r\nconfirmation-mismatch: The confirmation did not match.\r\n`,
  },
  noticed: {
    status: 0,
    transcript: `${notice}\r\nLogin passphrase: \r\n`,
  },
  flaggedConfirmed: {
    status: 0,
    transcript: `${confirmationPrompt}\r\n`,
  },
  recovered: { status: 0, transcript: recoveryPrompts },
  recoveredLogin: { status: 0, stdout: '{"kind":"capabilities"}', stderr: '' },
  restored: { status: 0, transcript: recoveryPrompts },
};

const failedIds = (observation: TerminalRuleObservation): string[] =>
  terminalRuleResults(observation)
    .filter((result) => result.status === 'failed')
    .map((result) => result.id);

describe('verify-stendar terminal rule scenario', () => {
  it('is registered and passes the runner declaration rules', () => {
    expect(productionScenarios).toContain(terminalRuleScenario);
    expect(scenarioDeclarationFailures([terminalRuleScenario])).toEqual([]);
  });

  it('reports exactly one result for each declared invariant, in order', () => {
    expect(terminalRuleScenario.invariantIds).toEqual([...terminalRuleInvariants]);
    expect(terminalRuleResults(passing).map((result) => result.id)).toEqual([
      ...terminalRuleInvariants,
    ]);
  });

  it('runs only where a pseudo-terminal can drive it', () => {
    expect(terminalRuleScenario.applicability.terminal).toBe('pseudo-terminal');
  });

  it('is required by the gate on every build and platform the scenario applies to', () => {
    const required = requiredEndStates.filter((entry) => entry.name === terminalRuleScenario.name);
    const { build, platforms } = terminalRuleScenario.applicability;
    expect(required).toHaveLength(1);
    expect([...(required[0]?.builds ?? [])].sort()).toEqual(
      build === 'any' ? ['installed', 'workspace'] : [build],
    );
    expect(required[0]?.platforms).toEqual(platforms);
  });

  it('passes every invariant when the refusals, the flag, the notice, and the typed confirmation behave as the rule says', () => {
    expect(failedIds(passing)).toEqual([]);
  });

  it('fails the piped invariant when a piped login passphrase is admitted without the flag', () => {
    expect(
      failedIds({
        ...passing,
        piped: { status: 0, stdout: '{"kind":"capabilities"}', stderr: '' },
      }),
    ).toEqual(['terminal-rule-piped-refused']);
  });

  it('fails the descriptor invariant when an inherited descriptor is admitted without the flag', () => {
    expect(
      failedIds({
        ...passing,
        descriptor: { status: 0, stdout: '{"kind":"capabilities"}', stderr: '' },
      }),
    ).toEqual(['terminal-rule-descriptor-refused']);
  });

  it('fails a refusal invariant when the refusal names the flag', () => {
    expect(
      failedIds({
        ...passing,
        piped: { ...refusal('terminal-required'), stderr: 'terminal-required: pass --automation' },
      }),
    ).toEqual(['terminal-rule-piped-refused']);
  });

  it('fails the flag invariant when the flag does not admit a piped passphrase without a marker', () => {
    expect(failedIds({ ...passing, automation: refusal('terminal-required') })).toEqual([
      'terminal-rule-automation-admitted',
    ]);
  });

  it('fails the marker invariant when a marked command without a terminal is admitted', () => {
    expect(
      failedIds({ ...passing, markedWithoutTerminal: { status: 0, stdout: '{}', stderr: '' } }),
    ).toEqual(['terminal-rule-marker-without-terminal-refused']);
  });

  it('fails the marker invariant when a marked command without a terminal is refused for another reason', () => {
    expect(failedIds({ ...passing, markedWithoutTerminal: refusal('terminal-required') })).toEqual([
      'terminal-rule-marker-without-terminal-refused',
    ]);
  });

  it('fails the mistyped invariant when a wrong confirmation still lets the command log in', () => {
    expect(
      failedIds({
        ...passing,
        mistyped: { status: 0, transcript: `${confirmationPrompt}\r\n` },
      }),
    ).toEqual(['terminal-rule-mistyped-confirmation-refused']);
  });

  it('fails the notice invariant when the passphrase prompt comes before the notice', () => {
    expect(
      failedIds({
        ...passing,
        noticed: { status: 0, transcript: `Login passphrase: \r\n${notice}\r\n` },
      }),
    ).toEqual(['terminal-rule-notice-at-terminal']);
  });

  it('fails the notice invariant when the terminal still asks for the typed confirmation', () => {
    expect(
      failedIds({
        ...passing,
        noticed: {
          status: 0,
          transcript: `${notice}\r\n${confirmationPrompt}confirm\r\nLogin passphrase: \r\n`,
        },
      }),
    ).toEqual(['terminal-rule-notice-at-terminal']);
  });

  it('fails the notice invariant when the command at the terminal fails', () => {
    expect(failedIds({ ...passing, noticed: { ...passing.noticed, status: 4 } })).toEqual([
      'terminal-rule-notice-at-terminal',
    ]);
  });

  it('fails the echo invariant when the typed passphrase appears in the terminal transcript', () => {
    expect(
      failedIds({
        ...passing,
        noticed: {
          status: 0,
          transcript: `${notice}\r\nLogin passphrase: [redacted]\r\n`,
        },
      }),
    ).toEqual(['terminal-rule-passphrase-not-echoed']);
  });

  it('fails the controlling-terminal invariant when a flagged descriptor login is not confirmed at the controlling terminal', () => {
    expect(
      failedIds({
        ...passing,
        flaggedConfirmed: { status: 2, transcript: 'confirmation-required' },
      }),
    ).toEqual(['terminal-rule-flagged-confirmed-at-controlling-terminal']);
  });

  it('fails the controlling-terminal invariant when a flagged descriptor login also prompts for the passphrase', () => {
    expect(
      failedIds({
        ...passing,
        flaggedConfirmed: {
          status: 0,
          transcript: `${confirmationPrompt}\r\nLogin passphrase: `,
        },
      }),
    ).toEqual(['terminal-rule-flagged-confirmed-at-controlling-terminal']);
  });

  it('fails the recovery invariant when stendar recover refuses without asking for the code', () => {
    expect(
      failedIds({
        ...passing,
        recovered: { status: 2, transcript: 'Recovery requires a valid code descriptor' },
      }),
    ).toEqual(['terminal-rule-recovery-asks-for-code-then-passphrase']);
  });

  it('fails the recovery invariant when the passphrase prompt comes before the code prompt', () => {
    expect(
      failedIds({
        ...passing,
        restored: {
          status: 0,
          transcript: 'Login passphrase: \r\nConfirm login passphrase: \r\nRecovery code: \r\n',
        },
      }),
    ).toEqual(['terminal-rule-recovery-asks-for-code-then-passphrase']);
  });

  it('fails the recovery echo invariant when the typed code appears in the terminal transcript', () => {
    expect(
      failedIds({
        ...passing,
        recovered: { status: 0, transcript: `${recoveryPrompts}[redacted]` },
      }),
    ).toEqual(['terminal-rule-recovery-input-not-echoed']);
  });

  it('fails the recovered login invariant when the new passphrase is refused', () => {
    expect(
      failedIds({ ...passing, recoveredLogin: { ...passing.recoveredLogin, status: 3 } }),
    ).toEqual(['terminal-rule-recovered-passphrase-logs-in']);
  });
});
