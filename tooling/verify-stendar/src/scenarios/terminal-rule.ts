import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { commandEvidence } from '../financial-support.js';
import { localRuntimeBindings, terminalEvidence, verdict } from '../scenario-support.js';
import type { CommandOutput } from '../product-command.js';
import type { TerminalResult } from '../terminal-driver.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';
import { builtCliEntry, builtDaemonEntry } from '../types.js';

export const terminalRuleInvariants = [
  'terminal-rule-piped-refused',
  'terminal-rule-descriptor-refused',
  'terminal-rule-automation-admitted',
  'terminal-rule-marker-without-terminal-refused',
  'terminal-rule-mistyped-confirmation-refused',
  'terminal-rule-confirmed-at-terminal',
  'terminal-rule-passphrase-not-echoed',
  'terminal-rule-flagged-confirmed-at-controlling-terminal',
] as const;

const artifacts = {
  piped: '53-terminal-rule-piped.json',
  descriptor: '54-terminal-rule-descriptor.json',
  automation: '55-terminal-rule-automation.json',
  markedWithoutTerminal: '56-terminal-rule-marker-without-terminal.json',
  mistyped: '57-terminal-rule-mistyped-confirmation.json',
  confirmed: '58-terminal-rule-confirmed.json',
  flaggedConfirmed: '59-terminal-rule-flagged-confirmed.json',
} as const;

const refusedStatus = 2;
const marker = { CLAUDECODE: '1' } as const;
const confirmationPhrase = 'confirm';
const confirmationPrompt = `type "${confirmationPhrase}" to continue: `;
const passphrasePrompt = 'Login passphrase: ';
const redactionMark = '[redacted]';
const loginArguments = ['capabilities', '--login'] as const;
const passphraseDescriptor = '4';
const descriptorShell = `file=$1; shift; exec "$@" ${passphraseDescriptor}<"$file"`;

type TerminalOutcome = Pick<TerminalResult, 'status' | 'transcript'>;

export interface TerminalRuleObservation {
  readonly piped: CommandOutput;
  readonly descriptor: CommandOutput;
  readonly automation: CommandOutput;
  readonly markedWithoutTerminal: CommandOutput;
  readonly mistyped: TerminalOutcome;
  readonly confirmed: TerminalOutcome;
  readonly flaggedConfirmed: TerminalOutcome;
}

const statusFailures = (status: number | null, expected: number): string[] =>
  status === expected ? [] : [`exited ${String(status)}, not ${String(expected)}`];

const refusalFailures = (output: CommandOutput, code: string): string[] => [
  ...statusFailures(output.status, refusedStatus),
  ...(output.stderr.includes(`${code}:`) ? [] : [`stderr does not name ${code}`]),
  ...(`${output.stdout}${output.stderr}`.includes('automation')
    ? ['the refusal names the automation flag']
    : []),
];

const mistypedFailures = (outcome: TerminalOutcome): string[] => [
  ...statusFailures(outcome.status, refusedStatus),
  ...(outcome.transcript.includes('confirmation-mismatch:')
    ? []
    : ['the terminal does not show confirmation-mismatch']),
  ...(outcome.transcript.includes(passphrasePrompt)
    ? ['the passphrase prompt appeared after a wrong confirmation']
    : []),
];

const confirmedFailures = (outcome: TerminalOutcome): string[] => {
  const confirmation = outcome.transcript.indexOf(confirmationPrompt);
  const passphrase = outcome.transcript.indexOf(passphrasePrompt);
  return [
    ...statusFailures(outcome.status, 0),
    ...(confirmation < 0 || passphrase < 0 || confirmation > passphrase
      ? ['the terminal did not ask for the confirmation before the passphrase']
      : []),
  ];
};

const echoFailures = (outcome: TerminalOutcome): string[] =>
  outcome.transcript.includes(redactionMark) ? ['the terminal echoed the typed passphrase'] : [];

const flaggedConfirmedFailures = (outcome: TerminalOutcome): string[] => [
  ...statusFailures(outcome.status, 0),
  ...(outcome.transcript.includes(confirmationPrompt)
    ? []
    : ['the controlling terminal did not ask for the confirmation']),
  ...(outcome.transcript.includes(passphrasePrompt)
    ? ['the terminal asked for a passphrase that the descriptor carried']
    : []),
];

export function terminalRuleResults(observation: TerminalRuleObservation): InvariantResult[] {
  return [
    verdict('terminal-rule-piped-refused', refusalFailures(observation.piped, 'terminal-required')),
    verdict(
      'terminal-rule-descriptor-refused',
      refusalFailures(observation.descriptor, 'terminal-required'),
    ),
    verdict('terminal-rule-automation-admitted', statusFailures(observation.automation.status, 0)),
    verdict(
      'terminal-rule-marker-without-terminal-refused',
      refusalFailures(observation.markedWithoutTerminal, 'confirmation-required'),
    ),
    verdict('terminal-rule-mistyped-confirmation-refused', mistypedFailures(observation.mistyped)),
    verdict('terminal-rule-confirmed-at-terminal', confirmedFailures(observation.confirmed)),
    verdict('terminal-rule-passphrase-not-echoed', echoFailures(observation.confirmed)),
    verdict(
      'terminal-rule-flagged-confirmed-at-controlling-terminal',
      flaggedConfirmedFailures(observation.flaggedConfirmed),
    ),
  ];
}

const flaggedAtControllingTerminal = async (
  context: ScenarioContext,
  environment: Readonly<Record<string, string>>,
): Promise<TerminalResult> => {
  const file = join(context.scratchRoot, 'terminal-rule-passphrase');
  writeFileSync(file, `${context.passphrase}\n`, { mode: 0o600 });
  try {
    return await context.runTerminal({
      command: '/bin/sh',
      args: [
        '-c',
        descriptorShell,
        'sh',
        file,
        context.cli.command,
        ...context.cli.args,
        ...loginArguments,
        '--automation',
        '--secret-fd',
        passphraseDescriptor,
      ],
      environment,
      steps: [{ prompt: confirmationPrompt, input: confirmationPhrase, secret: false }],
    });
  } finally {
    rmSync(file, { force: true });
  }
};

const observe = async (context: ScenarioContext): Promise<TerminalRuleObservation> => {
  const piped = `${context.passphrase}\n`;
  const pipedRun = await context.runCliResult(loginArguments, piped);
  context.writeEvidence(artifacts.piped, commandEvidence(pipedRun));
  const descriptorRun = await context.startCli([...loginArguments, '--secret-fd', '3'], {
    inputDescriptor: piped,
  }).result;
  context.writeEvidence(artifacts.descriptor, commandEvidence(descriptorRun));
  const automationRun = await context.runCliResult([...loginArguments, '--automation'], piped);
  context.writeEvidence(artifacts.automation, commandEvidence(automationRun));
  const environment = {
    ...localRuntimeBindings({
      scratchRoot: context.scratchRoot,
      startupNonce: context.startupNonce,
    }),
    ...marker,
  };
  const markedRun = await context.runProductWithInput({
    command: context.cli.command,
    args: [...context.cli.args, ...loginArguments, '--automation'],
    environment,
    input: piped,
  });
  context.writeEvidence(artifacts.markedWithoutTerminal, commandEvidence(markedRun));
  const mistypedRun = await context.runTerminal({
    command: context.cli.command,
    args: [...context.cli.args, ...loginArguments],
    environment,
    steps: [{ prompt: confirmationPrompt, input: 'confirmed', secret: false }],
  });
  context.writeEvidence(artifacts.mistyped, JSON.stringify(terminalEvidence(mistypedRun)));
  const confirmedRun = await context.runTerminal({
    command: context.cli.command,
    args: [...context.cli.args, ...loginArguments],
    environment,
    steps: [
      { prompt: confirmationPrompt, input: confirmationPhrase, secret: false },
      { prompt: passphrasePrompt, input: context.passphrase, secret: true },
    ],
  });
  context.writeEvidence(artifacts.confirmed, JSON.stringify(terminalEvidence(confirmedRun)));
  const flaggedRun = await flaggedAtControllingTerminal(context, environment);
  context.writeEvidence(artifacts.flaggedConfirmed, JSON.stringify(terminalEvidence(flaggedRun)));
  return {
    piped: pipedRun,
    descriptor: descriptorRun,
    automation: automationRun,
    markedWithoutTerminal: markedRun,
    mistyped: mistypedRun,
    confirmed: confirmedRun,
    flaggedConfirmed: flaggedRun,
  };
};

export const terminalRuleScenario: ScenarioModule = {
  name: 'terminal-rule',
  invariantIds: terminalRuleInvariants,
  prerequisites: ['daemon-and-doctor'],
  entrypoints: [builtDaemonEntry, builtCliEntry],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'any',
    platforms: ['linux'],
    terminal: 'pseudo-terminal',
  },
  artifacts: Object.values(artifacts),
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: {
    mutation: async (context) => terminalRuleResults(await observe(context)),
  },
};
