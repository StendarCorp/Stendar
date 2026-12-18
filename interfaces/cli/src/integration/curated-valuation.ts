import type { Command } from 'commander';
import type {
  ControlChangeCreateProposalV2,
  ControlChangeProposalV2WireSchema,
} from '@stendar/control/authority/control-changes';
import {
  valuationParityDisableContract,
  valuationSettingsReadContract,
} from '@stendar/control/authority/provider-operations';
import { STABLECOIN_PARITY_TURN_OFF_COMMAND } from '@stendar/feature-exchange';
import { Effect } from 'effect';
import {
  type AcceptanceConfirmation,
  changeState,
  contractResponse,
  type ContractResponse,
  createAndAcceptControlChange,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedPresentation,
  type CuratedRuntime,
  durableIdentity,
  output,
  reportControlChangeAcceptance,
  secretFd,
  succeededOrReported,
} from './curated-support.js';
import { integrationExitCodes } from './execute.js';
import { isTerminalOutput, joined, literal } from './terminal-terms.js';
import {
  acceptancePrompt,
  confirmationPhrase,
  confirmRequestAcceptance,
  refuseRequestAcceptance,
  type TermsConfirmationRuntime,
} from './terms-confirmation.js';
import type { ShownRequester } from './request-requester.js';

type ReadOutput = ReturnType<typeof valuationSettingsReadContract.output.parse>;

type ValuationSetting = ReadOutput['setting'];

type DisableOutput = ReturnType<typeof valuationParityDisableContract.output.parse>;

export type ValuationCommand =
  | { readonly kind: 'valuation-show' }
  | { readonly kind: 'valuation-parity-off' }
  | { readonly kind: 'valuation-parity-request-on' };

export type ValuationRuntime = CuratedRuntime & CuratedPresentation;

const valuationCommandKinds: ReadonlySet<string> = new Set<ValuationCommand['kind']>([
  'valuation-show',
  'valuation-parity-off',
  'valuation-parity-request-on',
]);

export const isValuationCommand = (command: {
  readonly kind: string;
}): command is ValuationCommand => valuationCommandKinds.has(command.kind);

const parityWarning = `USDC is valued at one US dollar for this plan. Turn this off with: ${STABLECOIN_PARITY_TURN_OFF_COMMAND}`;

export type ValuationProposal = Extract<
  ReturnType<typeof ControlChangeProposalV2WireSchema.parse>,
  { readonly kind: 'change_valuation_settings' }
>;

export const confirmValuationAcceptance = (
  runtime: TermsConfirmationRuntime,
  input: {
    readonly requestId: string;
    readonly proposal: ValuationProposal;
    readonly requester: ShownRequester;
  },
): Effect.Effect<AcceptanceConfirmation> => {
  if (!isTerminalOutput(runtime.stderr)) {
    return Effect.succeed({
      kind: 'refused',
      exitCode: refuseRequestAcceptance(runtime, {
        requestId: input.requestId,
        confirmation: 'output-not-terminal',
        phrase: confirmationPhrase,
      }),
    });
  }
  const { setting } = input.proposal;
  return confirmRequestAcceptance(runtime, {
    requestId: input.requestId,
    proposal: input.proposal,
    requester: input.requester,
    kind: 'one-screen',
    terms: [
      literal('Proposed valuation setting'),
      joined(literal('Asset: '), literal(setting.asset)),
      joined(literal('Connector: '), literal(setting.connectorId)),
      literal('Parity valuation: on'),
      joined(
        literal('Every plan on this connector then values '),
        literal(setting.asset),
        literal(' at one US dollar, until you turn it off with: '),
        literal(STABLECOIN_PARITY_TURN_OFF_COMMAND),
      ),
    ],
    disclosures: [],
    prompt: acceptancePrompt,
    phrase: confirmationPhrase,
  });
};

export const registerValuationCommands = (
  program: Command,
  bind: CuratedBinder<ValuationCommand>,
): void => {
  const valuation = program
    .command('valuation')
    .description('Read and change how USDC is valued for the Coinbase connector');
  bind(valuation.command('show').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'valuation-show' },
    secretFd: secretFd(options),
  }));
  const parity = valuation.command('parity').description('Turn USDC parity valuation off or on');
  bind(parity.command('off').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'valuation-parity-off' },
    secretFd: secretFd(options),
  }));
  bind(parity.command('request-on').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'valuation-parity-request-on' },
    secretFd: secretFd(options),
  }));
};

const settingLines = (setting: ValuationSetting): string[] => [
  `${setting.asset} parity valuation for ${setting.connectorId}: ${setting.enabled ? 'on' : 'off'}`,
  `Version: ${String(setting.version)}`,
];

const readSetting = (
  runtime: ValuationRuntime,
  connection: CuratedConnection,
): Effect.Effect<ContractResponse<ReadOutput>, unknown> =>
  Effect.gen(function* () {
    const response = yield* changeState(
      connection,
      succeededOrReported,
      valuationSettingsReadContract.operationId,
      {},
    );
    return contractResponse(runtime, response, valuationSettingsReadContract);
  });

const show = (
  runtime: ValuationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const current = yield* readSetting(runtime, connection);
    if (current.kind === 'reported') return current.exitCode;
    output(runtime, current.output);
    for (const line of settingLines(current.output.setting)) runtime.afterOutput(`${line}\n`);
    return 0;
  });

const disableResults: Readonly<
  Record<DisableOutput['kind'], { readonly text: string; readonly exitCode: number }>
> = {
  disabled: { text: 'USDC parity valuation is off.', exitCode: integrationExitCodes.success },
  already_disabled: {
    text: 'USDC parity valuation was already off.',
    exitCode: integrationExitCodes.success,
  },
  version_conflict: {
    text: 'The valuation setting changed after it was read. Nothing changed. Run the command again.',
    exitCode: integrationExitCodes.rejection,
  },
};

const parityOff = (
  runtime: ValuationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const current = yield* readSetting(runtime, connection);
    if (current.kind === 'reported') return current.exitCode;
    const identity = durableIdentity('valuation-parity-off');
    const response = yield* changeState(
      connection,
      succeededOrReported,
      valuationParityDisableContract.operationId,
      { ...identity, expectedVersion: current.output.setting.version },
      identity,
    );
    const answer = contractResponse(runtime, response, valuationParityDisableContract);
    if (answer.kind === 'reported') return answer.exitCode;
    const result = disableResults[answer.output.kind];
    output(runtime, answer.output);
    runtime.afterOutput(`${result.text}\n`);
    return result.exitCode;
  });

const parityRequestOn = (
  runtime: ValuationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const current = yield* readSetting(runtime, connection);
    if (current.kind === 'reported') return current.exitCode;
    const { setting } = current.output;
    if (setting.enabled) {
      output(runtime, { kind: 'valuation-parity-already-on', setting });
      runtime.afterOutput('USDC parity valuation is already on. Nothing changed.\n');
      return 0;
    }
    runtime.stderr.write(`${parityWarning}\n`);
    const proposal = {
      kind: 'change_valuation_settings',
      setting: { asset: setting.asset, connectorId: setting.connectorId, enabled: true },
      expectedVersion: setting.version,
    } satisfies Extract<ControlChangeCreateProposalV2, { kind: 'change_valuation_settings' }>;
    const acceptance = yield* createAndAcceptControlChange(connection, {
      proposal,
      keyPrefix: 'valuation-parity-on',
    });
    return reportControlChangeAcceptance(runtime, acceptance, {
      subject: 'USDC parity valuation',
      pendingKind: 'valuation-parity-pending',
      decided: (requestId) => ({ kind: 'valuation-parity-on', requestId }),
    });
  });

export const runValuationCommand = (
  command: ValuationCommand,
  runtime: ValuationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'valuation-show':
      return show(runtime, connection);
    case 'valuation-parity-off':
      return parityOff(runtime, connection);
    case 'valuation-parity-request-on':
      return parityRequestOn(runtime, connection);
  }
};
