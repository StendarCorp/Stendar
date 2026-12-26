import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { commandEvidence } from '../financial-support.js';
import {
  definedEnvironment,
  localRuntimeBindings,
  shownRecoveryCodes,
  terminalEvidence,
  verdict,
} from '../scenario-support.js';
import type { CommandOutput } from '../product-command.js';
import type { TerminalResult } from '../terminal-driver.js';
import type { InvariantResult, ScenarioContext, ScenarioModule } from '../types.js';

export const terminalRuleInvariants = [
  'terminal-rule-piped-refused',
  'terminal-rule-descriptor-refused',
  'terminal-rule-automation-admitted',
  'terminal-rule-marker-without-terminal-refused',
  'terminal-rule-mistyped-confirmation-refused',
  'terminal-rule-notice-at-terminal',
  'terminal-rule-passphrase-not-echoed',
  'terminal-rule-flagged-confirmed-at-controlling-terminal',
  'terminal-rule-recovery-asks-for-code-then-passphrase',
  'terminal-rule-recovery-input-not-echoed',
  'terminal-rule-recovered-passphrase-logs-in',
] as const;

const artifacts = {
  piped: '53-terminal-rule-piped.json',
  descriptor: '54-terminal-rule-descriptor.json',
  automation: '55-terminal-rule-automation.json',
  markedWithoutTerminal: '56-terminal-rule-marker-without-terminal.json',
  mistyped: '57-terminal-rule-mistyped-confirmation.json',
  noticed: '58-terminal-rule-notice.json',
  flaggedConfirmed: '59-terminal-rule-flagged-confirmed.json',
  recovered: '60-terminal-rule-recovered.json',
  recoveredLogin: '61-terminal-rule-recovered-login.json',
  restored: '62-terminal-rule-passphrase-restored.json',
} as const;

const refusedStatus = 2;
const marker = { CLAUDECODE: '1' } as const;
const confirmationPhrase = 'confirm';
const confirmationPrompt = `type "${confirmationPhrase}" to continue: `;
const markerNotice = 'Type your passphrase only if you started it yourself.';
const passphrasePrompt = 'Login passphrase: ';
const confirmPassphrasePrompt = 'Confirm login passphrase: ';
const recoveryCodePrompt = 'Recovery code: ';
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
  readonly noticed: TerminalOutcome;
  readonly flaggedConfirmed: TerminalOutcome;
  readonly recovered: TerminalOutcome;
  readonly recoveredLogin: CommandOutput;
  readonly restored: TerminalOutcome;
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
];

const noticedFailures = (outcome: TerminalOutcome): string[] => {
  const notice = outcome.transcript.indexOf(markerNotice);
  const passphrase = outcome.transcript.indexOf(passphrasePrompt);
  return [
    ...statusFailures(outcome.status, 0),
    ...(notice < 0 || passphrase < 0 || notice > passphrase
      ? ['the terminal did not show the notice before the passphrase prompt']
      : []),
    ...(outcome.transcript.includes(confirmationPrompt)
      ? ['the terminal asked for the typed confirmation before a passphrase typed at it']
      : []),
  ];
};

const echoFailures = (outcome: TerminalOutcome, typed: string): string[] =>
  outcome.transcript.includes(redactionMark) ? [`the terminal echoed the typed ${typed}`] : [];

const recoveryFailures = (outcome: TerminalOutcome): string[] => {
  const shown = [recoveryCodePrompt, passphrasePrompt, confirmPassphrasePrompt].map((prompt) =>
    outcome.transcript.indexOf(prompt),
  );
  const inOrder = shown.every((at, index) => at > (shown[index - 1] ?? -1));
  return [
    ...statusFailures(outcome.status, 0),
    ...(inOrder
      ? []
      : ['the terminal did not ask for the recovery code and then the new passphrase twice']),
  ];
};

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
    verdict('terminal-rule-notice-at-terminal', noticedFailures(observation.noticed)),
    verdict('terminal-rule-passphrase-not-echoed', echoFailures(observation.noticed, 'passphrase')),
    verdict(
      'terminal-rule-flagged-confirmed-at-controlling-terminal',
      flaggedConfirmedFailures(observation.flaggedConfirmed),
    ),
    verdict('terminal-rule-recovery-asks-for-code-then-passphrase', [
      ...recoveryFailures(observation.recovered),
      ...recoveryFailures(observation.restored),
    ]),
    verdict('terminal-rule-recovery-input-not-echoed', [
      ...echoFailures(observation.recovered, 'recovery input'),
      ...echoFailures(observation.restored, 'recovery input'),
    ]),
    verdict(
      'terminal-rule-recovered-passphrase-logs-in',
      statusFailures(observation.recoveredLogin.status, 0),
    ),
  ];
}

const flaggedAtControllingTerminal = async (
  context: ScenarioContext,
  environment: Readonly<Record<string, string>>,
  typed: string,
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
      steps: [{ prompt: confirmationPrompt, input: typed, secret: false }],
    });
  } finally {
    rmSync(file, { force: true });
  }
};

const recoverAtTerminal = (
  context: ScenarioContext,
  code: string,
  passphrase: string,
): Promise<TerminalResult> =>
  context.runTerminal({
    command: context.cli.command,
    args: [...context.cli.args, 'recover'],
    environment: definedEnvironment(
      localRuntimeBindings({
        scratchRoot: context.scratchRoot,
        startupNonce: context.startupNonce,
      }),
    ),
    steps: [
      { prompt: recoveryCodePrompt, input: code, secret: true },
      { prompt: passphrasePrompt, input: passphrase, secret: true },
      { prompt: confirmPassphrasePrompt, input: passphrase, secret: true },
    ],
  });

const observeRecovery = async (
  context: ScenarioContext,
): Promise<Pick<TerminalRuleObservation, 'recovered' | 'recoveredLogin' | 'restored'>> => {
  const replaced = await context.runCliResult(
    ['recovery-codes', 'replace', '--automation'],
    `${context.passphrase}\n`,
  );
  const codes = shownRecoveryCodes(replaced.stderr);
  for (const code of codes) context.rememberSecret(code);
  const [code, restoringCode] = codes;
  if (replaced.status !== 0 || code === undefined || restoringCode === undefined) {
    throw new Error('recovery-codes replace showed no codes');
  }
  const replacement = `recovered-${randomBytes(16).toString('hex')}`;
  context.rememberSecret(replacement);
  const recovered = await recoverAtTerminal(context, code, replacement);
  context.writeEvidence(artifacts.recovered, JSON.stringify(terminalEvidence(recovered)));
  const recoveredLogin = await context.runCliResult(
    [...loginArguments, '--automation'],
    `${replacement}\n`,
  );
  context.writeEvidence(artifacts.recoveredLogin, commandEvidence(recoveredLogin));
  const restored = await recoverAtTerminal(context, restoringCode, context.passphrase);
  context.writeEvidence(artifacts.restored, JSON.stringify(terminalEvidence(restored)));
  return { recovered, recoveredLogin, restored };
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
  const mistypedRun = await flaggedAtControllingTerminal(context, environment, 'confirn');
  context.writeEvidence(artifacts.mistyped, JSON.stringify(terminalEvidence(mistypedRun)));
  const noticedRun = await context.runTerminal({
    command: context.cli.command,
    args: [...context.cli.args, ...loginArguments],
    environment,
    steps: [{ prompt: passphrasePrompt, input: context.passphrase, secret: true }],
  });
  context.writeEvidence(artifacts.noticed, JSON.stringify(terminalEvidence(noticedRun)));
  const flaggedRun = await flaggedAtControllingTerminal(context, environment, confirmationPhrase);
  context.writeEvidence(artifacts.flaggedConfirmed, JSON.stringify(terminalEvidence(flaggedRun)));
  return {
    piped: pipedRun,
    descriptor: descriptorRun,
    automation: automationRun,
    markedWithoutTerminal: markedRun,
    mistyped: mistypedRun,
    noticed: noticedRun,
    flaggedConfirmed: flaggedRun,
    ...(await observeRecovery(context)),
  };
};

export const terminalRuleScenario: ScenarioModule = {
  name: 'terminal-rule',
  invariantIds: terminalRuleInvariants,
  prerequisites: ['daemon-and-doctor'],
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
