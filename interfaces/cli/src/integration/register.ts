import { recordingChanges } from './outcome-unknown.js';
import { Command, CommanderError } from 'commander';
import { recordedInstallationProfiles } from '@stendar/control/lifecycle';
import { exitingOnTermination } from '@stendar/control/resources/termination';
import { Effect } from 'effect';
import { executeCeremonyCommand } from './ceremony.js';
import { registerCuratedCommands } from './curated.js';
import { registerReleaseCommands } from './release-install.js';
import { installSystem, uninstallSystem } from './system-install.js';
import {
  executeIntegrationCommand,
  integrationExitCodes,
  reportCommandFailure,
  type IntegrationCommand,
  type IntegrationRuntime,
  type PreparedCommand,
  unlockSources,
} from './execute.js';
import { withProcessSessionKey, type ProcessSessionKey } from './session-key.js';
import { invalidUnlockDescriptorMessage } from './unlock-passphrase.js';
import { automationOption } from './login-passphrase.js';
import { jsonFlag, requestsJson, resultOutput } from './result-view.js';
import { claimCallerDescriptors } from '@stendar/control/resources/caller-descriptors';
import {
  commandTokens,
  forbiddenSecretMessage,
  integrationCommandOptions,
  integrationCommands,
  integrationOptionDefinitions,
  discardUnreadTerminalBytes,
  processSecretInput,
  processStdinIsTerminal,
  rejectsSecretChannel,
} from './secret-input.js';

interface DiagnosticCommand extends Command {
  _allowUnknownOption?: boolean;
  _allowExcessArguments?: boolean;
  unknownOption(flag: string): void;
  unknownCommand(): void;
  _excessArguments(received: readonly string[]): void;
  _callParseArg(
    target: {
      readonly flags?: string;
      name?: () => string;
      parseArg?: (value: string, previous: unknown) => unknown;
    },
    value: string,
    previous: unknown,
    invalidArgumentMessage: string,
  ): unknown;
}

const registeredLabel = (target: {
  readonly flags?: string;
  name?: () => string;
}): string | undefined => {
  if (typeof target.flags === 'string' && target.flags.length > 0) return target.flags;
  if (typeof target.name !== 'function') return undefined;
  const name = target.name();
  return name.length > 0 ? name : undefined;
};

const suggestionDistanceLimit = 2;

const editDistance = (typed: string, known: string): number => {
  if (Math.abs(typed.length - known.length) > suggestionDistanceLimit) {
    return suggestionDistanceLimit + 1;
  }
  const rows = Array.from({ length: typed.length + 1 }, (_, row) =>
    Array.from({ length: known.length + 1 }, (_, column) => (row === 0 ? column : row)),
  );
  for (let row = 1; row <= typed.length; row += 1) {
    for (let column = 1; column <= known.length; column += 1) {
      const substitution = typed[row - 1] === known[column - 1] ? 0 : 1;
      let distance = Math.min(
        rows[row - 1]![column]! + 1,
        rows[row]![column - 1]! + 1,
        rows[row - 1]![column - 1]! + substitution,
      );
      if (
        row > 1 &&
        column > 1 &&
        typed[row - 1] === known[column - 2] &&
        typed[row - 2] === known[column - 1]
      ) {
        distance = Math.min(distance, rows[row - 2]![column - 2]! + 1);
      }
      rows[row]![column] = distance;
    }
  }
  return rows[typed.length]![known.length]!;
};

const closestNames = (typed: string, known: readonly string[]): readonly string[] => {
  let best = suggestionDistanceLimit + 1;
  let closest: string[] = [];
  for (const name of new Set(known)) {
    if (name.length <= 1) continue;
    const distance = editDistance(typed, name);
    const longer = Math.max(typed.length, name.length);
    if (distance > suggestionDistanceLimit || (longer - distance) / longer <= 0.4) continue;
    if (distance < best) {
      best = distance;
      closest = [name];
    } else if (distance === best) {
      closest.push(name);
    }
  }
  return closest.toSorted();
};

const commandPath = (command: Command): string => {
  const names: string[] = [];
  for (let current: Command | null = command; current !== null; current = current.parent) {
    names.unshift(current.name());
  }
  return names.join(' ');
};

const parseGuidance = (
  command: Command,
  headline: string,
  matches: readonly string[],
  listed: 'options' | 'commands',
): string => {
  const suggestion =
    matches.length === 0 ? '' : ` Did you mean ${matches.map((name) => `'${name}'`).join(' or ')}?`;
  return `${headline}${suggestion}\nRun '${commandPath(command)} --help' to see its ${listed}.`;
};

const visibleLongOptions = (command: Command): readonly string[] => {
  const names: string[] = [];
  for (let current: Command | null = command; current !== null; current = current.parent) {
    for (const option of current.createHelp().visibleOptions(current)) {
      if (option.long !== undefined) names.push(option.long.slice(2));
    }
  }
  return names;
};

const diagnosticOverrides: Pick<
  DiagnosticCommand,
  'unknownOption' | 'unknownCommand' | '_excessArguments' | '_callParseArg'
> = {
  unknownOption: function (this: DiagnosticCommand, flag: string): void {
    if (this._allowUnknownOption === true) return;
    const matches = flag.startsWith('--')
      ? closestNames(flag.slice(2).split('=')[0] ?? '', visibleLongOptions(this)).map(
          (name) => `--${name}`,
        )
      : [];
    this.error(parseGuidance(this, 'error: unknown option.', matches, 'options'), {
      code: 'commander.unknownOption',
    });
  },
  unknownCommand: function (this: DiagnosticCommand): void {
    const known = this.createHelp()
      .visibleCommands(this)
      .map((command) => command.name());
    this.error(
      parseGuidance(
        this,
        'error: unknown command.',
        closestNames(this.args[0] ?? '', known),
        'commands',
      ),
      { code: 'commander.unknownCommand' },
    );
  },
  _excessArguments: function (this: DiagnosticCommand): void {
    if (this._allowExcessArguments === true) return;
    const name = this.name();
    const message =
      name.length > 0 ? `error: too many arguments for '${name}'.` : 'error: too many arguments.';
    this.error(message, { code: 'commander.excessArguments' });
  },
  _callParseArg: function (this: DiagnosticCommand, target, value, previous): unknown {
    if (typeof target.parseArg !== 'function') return value;
    try {
      return target.parseArg(value, previous);
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'commander.invalidArgument'
      ) {
        const label = registeredLabel(target);
        const exitCode =
          'exitCode' in error && typeof error.exitCode === 'number' ? error.exitCode : 1;
        this.error(
          label === undefined ? 'error: invalid value.' : `error: invalid value for '${label}'.`,
          { exitCode, code: 'commander.invalidArgument' },
        );
      }
      throw error;
    }
  },
};

Object.assign(Command.prototype, diagnosticOverrides);

export interface IntegrationCommandDependencies {
  readonly runtime?: Partial<IntegrationRuntime>;
}

const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

const optionalBoolean = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;

const commandOptions = (
  value: unknown,
): {
  readonly login?: boolean | undefined;
  readonly secretFd?: string | undefined;
  readonly requestId?: string | undefined;
  readonly input?: string | undefined;
  readonly contractVersion?: string | undefined;
  readonly inputDigest?: string | undefined;
  readonly outputDigest?: string | undefined;
  readonly contractDigest?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly arguments?: string | undefined;
  readonly after?: string | undefined;
  readonly for?: string | undefined;
  readonly route?: string | undefined;
  readonly recoveryCodes?: string | undefined;
  readonly unlockSecretFd?: string | undefined;
  readonly receipt?: boolean | undefined;
  readonly attempt?: string | undefined;
  readonly human?: string | undefined;
  readonly system?: boolean | undefined;
  readonly unlockSource?: string | undefined;
  readonly profile?: string | undefined;
  readonly automation?: boolean | undefined;
} => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return {
    login: optionalBoolean(Reflect.get(value, 'login')),
    secretFd: optionalString(Reflect.get(value, 'secretFd')),
    requestId: optionalString(Reflect.get(value, 'requestId')),
    input: optionalString(Reflect.get(value, 'input')),
    contractVersion: optionalString(Reflect.get(value, 'contractVersion')),
    inputDigest: optionalString(Reflect.get(value, 'inputDigest')),
    outputDigest: optionalString(Reflect.get(value, 'outputDigest')),
    contractDigest: optionalString(Reflect.get(value, 'contractDigest')),
    idempotencyKey: optionalString(Reflect.get(value, 'idempotencyKey')),
    arguments: optionalString(Reflect.get(value, 'arguments')),
    after: optionalString(Reflect.get(value, 'after')),
    for: optionalString(Reflect.get(value, 'for')),
    route: optionalString(Reflect.get(value, 'route')),
    recoveryCodes: optionalString(Reflect.get(value, 'recoveryCodes')),
    unlockSecretFd: optionalString(Reflect.get(value, 'unlockSecretFd')),
    receipt: optionalBoolean(Reflect.get(value, 'receipt')),
    attempt: optionalString(Reflect.get(value, 'attempt')),
    human: optionalString(Reflect.get(value, 'human')),
    system: optionalBoolean(Reflect.get(value, 'system')),
    unlockSource: optionalString(Reflect.get(value, 'unlockSource')),
    profile: optionalString(Reflect.get(value, 'profile')),
    automation: optionalBoolean(Reflect.get(value, 'automation')),
  };
};

const setupChoice = <T extends string>(
  value: string | undefined,
  allowed: readonly T[],
): T | undefined | 'invalid' => {
  if (value === undefined) return undefined;
  for (const option of allowed) {
    if (value === option) return option;
  }
  return 'invalid';
};

const routeChoices = ['global', 'decline'] as const;
const recoveryChoices = ['create', 'decline'] as const;

const textArgument = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

export const resolveIntegrationRuntime = (
  input: Partial<IntegrationRuntime> | undefined,
): IntegrationRuntime => {
  let code: number = integrationExitCodes.success;
  return {
    stdin: input?.stdin ?? processSecretInput(),
    stdout: input?.stdout ?? process.stdout,
    stderr: input?.stderr ?? process.stderr,
    env: input?.env ?? process.env,
    platform: input?.platform ?? process.platform,
    stdinIsTTY: input?.stdinIsTTY ?? processStdinIsTerminal(),
    readFileDescriptor: input?.readFileDescriptor ?? claimCallerDescriptors(),
    setExitCode: (next) => {
      code = next;
      if (input?.setExitCode !== undefined) input.setExitCode(next);
      else process.exitCode = next;
    },
    exitCode: () => code,
    ...(input?.sessionKey === undefined ? {} : { sessionKey: input.sessionKey }),
    ...(input?.host === undefined ? {} : { host: input.host }),
    ...(input?.controllingTerminal === undefined
      ? {}
      : { controllingTerminal: input.controllingTerminal }),
    ...(input?.nodeEngineRange === undefined ? {} : { nodeEngineRange: input.nodeEngineRange }),
    ...(input?.ceremony === undefined ? {} : { ceremony: input.ceremony }),
    ...(input?.spawnSetupDaemon === undefined ? {} : { spawnSetupDaemon: input.spawnSetupDaemon }),
    ...(input?.spawnRelockedDaemon === undefined
      ? {}
      : { spawnRelockedDaemon: input.spawnRelockedDaemon }),
    ...(input?.setupDaemonExitWaitMs === undefined
      ? {}
      : { setupDaemonExitWaitMs: input.setupDaemonExitWaitMs }),
    ...(input?.release === undefined ? {} : { release: input.release }),
    ...(input?.expectedPhonePage === undefined
      ? {}
      : { expectedPhonePage: input.expectedPhonePage }),
    ...(input?.fetchPageFile === undefined ? {} : { fetchPageFile: input.fetchPageFile }),
    ...(input?.systemHost === undefined ? {} : { systemHost: input.systemHost }),
  };
};

const fileDescriptor = (value: string | undefined): number | undefined | 'invalid' => {
  if (value === undefined) return undefined;
  if (!/^[0-9]+$/u.test(value)) return 'invalid';
  const fd = Number(value);
  return Number.isSafeInteger(fd) ? fd : 'invalid';
};

const prepare = (
  command: IntegrationCommand,
  options: {
    readonly login?: boolean | undefined;
    readonly secretFd?: string | undefined;
    readonly requestId?: string | undefined;
    readonly automation?: boolean | undefined;
  },
): PreparedCommand | { readonly message: string } => {
  const fd = fileDescriptor(options.secretFd);
  if (fd === 'invalid')
    return {
      message: 'The secret descriptor is invalid. Pass the secret on stdin or with --secret-fd.',
    };
  return {
    command,
    login: options.login === true,
    secretFd: fd,
    requestId: options.requestId,
    automation: options.automation === true,
  };
};

const bind = (
  runtime: IntegrationRuntime,
  command: Command,
  read: (args: readonly unknown[]) => PreparedCommand | { readonly message: string },
): void => {
  command.action(async (...args: unknown[]) => {
    const prepared = read(args);
    if ('message' in prepared) {
      reportCommandFailure(runtime, integrationExitCodes.rejection, prepared.message);
      return;
    }
    await Effect.runPromise(exitingOnTermination(executeIntegrationCommand(runtime, prepared)));
  });
};

const bindCeremony = (
  runtime: IntegrationRuntime,
  command: Command,
  read: (args: readonly unknown[]) => PreparedCommand | { readonly message: string },
): void => {
  command.action(async (...args: unknown[]) => {
    const prepared = read(args);
    if ('message' in prepared) {
      reportCommandFailure(runtime, integrationExitCodes.rejection, prepared.message);
      return;
    }
    const run = (key: ProcessSessionKey | undefined) =>
      executeCeremonyCommand(runtime, prepared, key);
    const executed =
      runtime.sessionKey === undefined ? withProcessSessionKey(run) : run(runtime.sessionKey);
    await Effect.runPromise(exitingOnTermination(executed));
  });
};

const withCommandOptions = (
  command: Command,
  name: keyof typeof integrationCommandOptions,
): Command => {
  for (const entry of integrationCommandOptions[name]) {
    const definition = integrationOptionDefinitions[entry.key];
    command.option(definition.syntax, entry.description ?? definition.description);
  }
  return command.addOption(automationOption());
};

export const registerIntegrationCommands = (
  program: Command,
  dependencies: IntegrationCommandDependencies = {},
): IntegrationRuntime => {
  program.option(jsonFlag, 'Print each result as one JSON line, also at a terminal');
  let json = false;
  const resolved = resolveIntegrationRuntime(dependencies.runtime);
  const runtime: IntegrationRuntime = {
    ...resolved,
    stdout: resultOutput(resolved.stdout, () => json),
  };
  const parseAsync = program.parseAsync.bind(program);
  const parseIntegration: Command['parseAsync'] = async (argv, options) => {
    const tokens = commandTokens(argv, options);
    json = requestsJson(tokens);
    if (rejectsSecretChannel(tokens, runtime.env)) {
      reportCommandFailure(runtime, integrationExitCodes.rejection, forbiddenSecretMessage);
      return program;
    }
    try {
      return await recordingChanges(() =>
        options?.from === undefined ? parseAsync(argv) : parseAsync(argv, { from: options.from }),
      );
    } finally {
      discardUnreadTerminalBytes(runtime.stdin);
    }
  };
  program.parseAsync = parseIntegration;
  registerCuratedCommands(program, runtime);
  registerReleaseCommands(program, runtime, {
    install: installSystem,
    uninstall: uninstallSystem,
  });

  bind(
    runtime,
    withCommandOptions(
      program
        .command(integrationCommands.capabilities)
        .description('Read negotiated client-protocol capabilities'),
      integrationCommands.capabilities,
    ),
    (args) => prepare({ kind: 'capabilities' }, commandOptions(args[0])),
  );

  bind(
    runtime,
    withCommandOptions(
      program
        .command(integrationCommands.describe)
        .description('Describe one operation')
        .argument('[operation]', 'Operation identifier'),
      integrationCommands.describe,
    ),
    (args) => {
      const operation = textArgument(args[0]);
      if (operation === undefined) return { message: 'An operation identifier is required.' };
      return prepare({ kind: 'describe', operationId: operation }, commandOptions(args[1]));
    },
  );

  bind(
    runtime,
    withCommandOptions(
      program
        .command(integrationCommands.invoke)
        .description('Invoke one operation')
        .argument('[operation]', 'Operation identifier'),
      integrationCommands.invoke,
    ),
    (args) => {
      const operation = textArgument(args[0]);
      const options = commandOptions(args[1]);
      if (
        operation === undefined ||
        options.input === undefined ||
        options.contractVersion === undefined ||
        options.inputDigest === undefined ||
        options.outputDigest === undefined ||
        options.contractDigest === undefined
      ) {
        return {
          message: 'Invoke requires an operation, input, contract version, and the three digests.',
        };
      }
      return prepare(
        {
          kind: 'invoke',
          operationId: operation,
          inputText: options.input,
          contractVersion: options.contractVersion,
          inputDigest: options.inputDigest,
          outputDigest: options.outputDigest,
          contractDigest: options.contractDigest,
          idempotencyKey: options.idempotencyKey,
        },
        options,
      );
    },
  );

  bind(
    runtime,
    withCommandOptions(
      program
        .command(integrationCommands.query)
        .description('Query one kind')
        .argument('[kind]', 'Query kind'),
      integrationCommands.query,
    ),
    (args) => {
      const kind = textArgument(args[0]);
      const options = commandOptions(args[1]);
      if (
        kind === undefined ||
        options.contractVersion === undefined ||
        options.contractDigest === undefined
      ) {
        return { message: 'Query requires a kind, contract version, and contract digest.' };
      }
      return prepare(
        {
          kind: 'query',
          queryKind: kind,
          contractVersion: options.contractVersion,
          contractDigest: options.contractDigest,
          argumentsText: options.arguments,
        },
        options,
      );
    },
  );

  bind(
    runtime,
    withCommandOptions(
      program
        .command(integrationCommands.recover)
        .description('Recover one idempotent invocation')
        .argument('[operation]', 'Operation identifier')
        .argument('[idempotencyKey]', 'Idempotency key'),
      integrationCommands.recover,
    ),
    (args) => {
      const operation = textArgument(args[0]);
      const idempotencyKey = textArgument(args[1]);
      if (operation === undefined || idempotencyKey === undefined) {
        return { message: 'Recover requires an operation and an idempotency key.' };
      }
      return prepare(
        { kind: 'recover', operationId: operation, idempotencyKey },
        commandOptions(args[2]),
      );
    },
  );

  bind(
    runtime,
    withCommandOptions(
      program
        .command(integrationCommands.wait)
        .description('Wait for a record version')
        .argument('[recordRef]', 'recordType:recordId'),
      integrationCommands.wait,
    ),
    (args) => {
      const recordRef = textArgument(args[0]);
      const options = commandOptions(args[1]);
      if (recordRef === undefined || options.after === undefined || options.for === undefined) {
        return { message: 'Wait requires a record reference, --after, and --for.' };
      }
      return prepare(
        { kind: 'wait', recordRef, after: options.after, duration: options.for },
        options,
      );
    },
  );

  bindCeremony(
    runtime,
    withCommandOptions(
      program.command(integrationCommands.setup).description('Enroll the first human'),
      integrationCommands.setup,
    ),
    (args) => {
      const options = commandOptions(args[0]);
      const route = setupChoice(options.route, routeChoices);
      const recoveryCodes = setupChoice(options.recoveryCodes, recoveryChoices);
      const unlockSource = setupChoice(options.unlockSource, unlockSources);
      const profile = setupChoice(options.profile, recordedInstallationProfiles);
      if (
        route === 'invalid' ||
        recoveryCodes === 'invalid' ||
        unlockSource === 'invalid' ||
        profile === 'invalid'
      ) {
        return { message: 'Setup choices are invalid.' };
      }
      const unlockSecretFd = fileDescriptor(options.unlockSecretFd);
      if (unlockSecretFd === 'invalid') {
        return { message: invalidUnlockDescriptorMessage };
      }
      return prepare(
        {
          kind: 'setup',
          route,
          recoveryCodes,
          receipt: options.receipt === true,
          attemptId: options.attempt,
          unlockSecretFd,
          system: options.system === true,
          unlockSource,
          profile,
        },
        options,
      );
    },
  );

  bindCeremony(
    runtime,
    withCommandOptions(
      program
        .command(integrationCommands.status)
        .description('Report enrollment, clock, and daemon reachability'),
      integrationCommands.status,
    ),
    (args) => {
      const options = commandOptions(args[0]);
      return prepare({ kind: 'status', humanId: options.human }, options);
    },
  );
  return runtime;
};

export const runIntegrationArgv = async (
  argv: readonly string[],
  runtimeInput?: Partial<IntegrationRuntime>,
): Promise<number> => {
  const runtime = resolveIntegrationRuntime(runtimeInput);
  const program = new Command();
  program.exitOverride();
  program.name('stendar');
  program.configureOutput({
    writeOut: (text) => {
      runtime.stdout.write(text);
    },
    writeErr: (text) => {
      runtime.stderr.write(text);
    },
  });
  const commandRuntime = registerIntegrationCommands(program, { runtime });
  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0 || error.code === 'commander.helpDisplayed') {
        runtime.setExitCode(integrationExitCodes.success);
        return integrationExitCodes.success;
      }
      reportCommandFailure(commandRuntime, integrationExitCodes.rejection, error.message);
      return integrationExitCodes.rejection;
    }
    throw error;
  }
  return runtime.exitCode();
};
