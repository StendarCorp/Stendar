import type { Command } from 'commander';

export type RetiredCommandRestoringUnit =
  | 'M5'
  | 'M6'
  | 'M7'
  | 'M11'
  | 'M12'
  | 'M13'
  | 'M14'
  | 'M15';

export type RetiredCommandReplacement =
  | 'stendar actions'
  | 'stendar audit'
  | 'stendar capabilities'
  | 'stendar connections'
  | 'stendar doctor'
  | 'stendar emergency'
  | 'stendar mcp setup'
  | 'stendar policy'
  | 'stendar standing-authorizations'
  | 'stendar status';

export type RetiredCommandUnavailableResult =
  | {
      readonly kind: 'unavailable';
      readonly restoringUnit: RetiredCommandRestoringUnit;
    }
  | {
      readonly kind: 'replaced';
      readonly replacement: RetiredCommandReplacement;
    }
  | {
      readonly kind: 'retired';
    };

const retiredCommandMessage = (
  commandName: string,
  result: RetiredCommandUnavailableResult,
): string => {
  switch (result.kind) {
    case 'unavailable':
      return `stendar ${commandName} is unavailable until ${result.restoringUnit}.`;
    case 'replaced':
      return `stendar ${commandName} is unavailable on the composed daemon. Use \`${result.replacement}\`.`;
    case 'retired':
      return `stendar ${commandName} was retired.`;
  }
};

export class RetiredCommandUnavailableError extends Error {
  readonly exitCode = 2;
  readonly result: RetiredCommandUnavailableResult;

  constructor(
    commandName: string,
    result: RetiredCommandUnavailableResult,
    options: { readonly message?: string } = {},
  ) {
    super(options.message ?? retiredCommandMessage(commandName, result));
    this.name = 'RetiredCommandUnavailableError';
    this.result = result;
  }
}

const replacedBy = (replacement: RetiredCommandReplacement): RetiredCommandUnavailableResult => ({
  kind: 'replaced',
  replacement,
});

const unavailableUntil = (
  restoringUnit: RetiredCommandRestoringUnit,
): RetiredCommandUnavailableResult => ({ kind: 'unavailable', restoringUnit });

const retired: RetiredCommandUnavailableResult = { kind: 'retired' };

const connectorAuthoringRetirement = unavailableUntil('M14');

const retirementsUntil = (
  restoringUnit: RetiredCommandRestoringUnit,
  commandPaths: readonly string[],
): readonly (readonly [string, RetiredCommandUnavailableResult])[] =>
  commandPaths.map((commandPath) => [commandPath, unavailableUntil(restoringUnit)] as const);

const localRetirements: ReadonlyMap<string, RetiredCommandUnavailableResult> = new Map([
  ['audit', replacedBy('stendar audit')],
  ['capabilities', replacedBy('stendar capabilities')],
  ['health', replacedBy('stendar status')],
  ['readiness', replacedBy('stendar doctor')],
  ['connector', replacedBy('stendar connections')],
  ['setup', replacedBy('stendar connections')],
  ['setup status', replacedBy('stendar status')],
  ['setup secret-store', retired],
  ['action', replacedBy('stendar actions')],
  ['policy', replacedBy('stendar policy')],
  ['standing-authorization', replacedBy('stendar standing-authorizations')],
  ['standing-live', replacedBy('stendar standing-authorizations')],
  ['trust standing-live', replacedBy('stendar standing-authorizations')],
  ['wallet standing-authorization', replacedBy('stendar standing-authorizations')],
  ['trust kill-switch', replacedBy('stendar emergency')],
  ['trust kill-switch-clear', replacedBy('stendar emergency')],
  ['backtests', unavailableUntil('M13')] as const,
  ['broker', unavailableUntil('M5')] as const,
  ['commerce', unavailableUntil('M11')] as const,
  ['config', unavailableUntil('M15')] as const,
  ['financial', unavailableUntil('M12')] as const,
  ['market-data', unavailableUntil('M13')] as const,
  ['policy replay', unavailableUntil('M13')] as const,
  ['policy replay-list', unavailableUntil('M13')] as const,
  ['policy suggestion', unavailableUntil('M13')] as const,
  ['schedule', retired] as const,
  ['trading', unavailableUntil('M5')] as const,
  ['trust disclosure', unavailableUntil('M5')] as const,
  ['trust limits', unavailableUntil('M5')] as const,
  ['trust live-preview', unavailableUntil('M5')] as const,
  ['trust release-gates', unavailableUntil('M5')] as const,
  ['wallet', unavailableUntil('M7')] as const,
  ['workflow', unavailableUntil('M6')] as const,
  ['workspace', unavailableUntil('M15')] as const,
  ['byo', connectorAuthoringRetirement],
  ['mcp', replacedBy('stendar mcp setup')],
  ...retirementsUntil('M14', [
    'agent',
    'agents',
    'module',
    'package',
    'remote-mcp',
    'sandbox',
    'tool',
  ]),
  ...retirementsUntil('M15', ['activity-ledger', 'trust']),
]);

const retirementFor = (commandPath: readonly string[]): RetiredCommandUnavailableResult => {
  for (let length = commandPath.length; length > 0; length -= 1) {
    const retirement = localRetirements.get(commandPath.slice(0, length).join(' '));
    if (retirement !== undefined) return retirement;
  }
  return unavailableUntil('M15');
};

const RETIRED_MONEY_COMMANDS = ['quote', 'balance', 'positions'] as const;

const RETIRED_LEGACY_COMMANDS = ['init', 'migrate-strategy'] as const;

const retiredMoneyCommandMessage = (commandName: string): string =>
  `stendar ${commandName} was removed. Read balances with \`stendar books balances\`, and orders and fills with \`stendar books orders\` and \`stendar books fills\`.`;

const acceptRetiredArguments = (command: Command, failClosed: () => never): Command =>
  command.argument('[args...]').allowUnknownOption().allowExcessArguments().action(failClosed);

const registerHiddenRetiredCommand = ({
  parent,
  name,
  failClosed,
}: {
  readonly parent: Command;
  readonly name: string;
  readonly failClosed: () => never;
}): Command => {
  const command = acceptRetiredArguments(
    parent.command(name, { hidden: true }).helpOption(false),
    failClosed,
  );
  command.on('beforeHelp', failClosed);
  return command;
};

export const retireConnectorScaffold = (connectorCommand: Command): void => {
  registerHiddenRetiredCommand({
    parent: connectorCommand,
    name: 'scaffold',
    failClosed: () => {
      throw new RetiredCommandUnavailableError('connector scaffold', connectorAuthoringRetirement);
    },
  });
};

const retiredLocalFamilies: readonly string[] = [
  ...new Set([...localRetirements.keys()].map((commandPath) => commandPath.replace(/ .*/u, ''))),
];

const commandNamesBeforeFirstOption = (args: readonly string[]): readonly string[] => {
  const optionIndex = args.findIndex((arg) => arg.startsWith('-'));
  return optionIndex === -1 ? args : args.slice(0, optionIndex);
};

const failRetiredLocalCommand = (commandPath: readonly string[]): never => {
  throw new RetiredCommandUnavailableError(
    `local ${commandPath.join(' ')}`,
    retirementFor(commandPath),
  );
};

export const retireUnavailableLocalCommands = (localCommand: Command): void => {
  for (const family of retiredLocalFamilies) {
    registerHiddenRetiredCommand({
      parent: localCommand,
      name: family,
      failClosed: () => failRetiredLocalCommand([family]),
    });
  }
  localCommand.hook('preAction', (_command, actionCommand) => {
    const commandPath = [
      actionCommand.name(),
      ...commandNamesBeforeFirstOption(actionCommand.args),
    ];
    failRetiredLocalCommand(commandPath);
  });
};

export const registerRetiredCommands = (program: Command): void => {
  for (const name of RETIRED_MONEY_COMMANDS) {
    registerHiddenRetiredCommand({
      parent: program,
      name,
      failClosed: () => {
        throw new RetiredCommandUnavailableError(name, retired, {
          message: retiredMoneyCommandMessage(name),
        });
      },
    });
  }
  for (const name of RETIRED_LEGACY_COMMANDS) {
    registerHiddenRetiredCommand({
      parent: program,
      name,
      failClosed: () => {
        throw new RetiredCommandUnavailableError(name, retired);
      },
    });
  }
};
