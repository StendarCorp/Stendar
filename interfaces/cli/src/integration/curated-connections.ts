import {
  acceptsDeclineOf,
  connectionDisconnectContract,
  connectionListContract,
  connectionObserveContract,
  connectionReadContract,
  enrollmentRequestClaimContract,
  enrollmentRequestCreateContract,
  enrollmentRequestDeclineContract,
  enrollmentRequestFulfillContract,
  enrollmentRequestListContract,
  enrollmentRequestReadContract,
} from '@stendar/connections/assembly';
import type { Command } from 'commander';
import { Effect } from 'effect';
import {
  placeholder,
  type Placeholder,
  posixAdvice,
  posixWord,
} from '@stendar/control/contracts/shell-words';
import {
  cancelledAnswerMessage,
  cancelledSecretMessage,
  discardUnreadTerminalBytes,
  forbiddenSecretMessage,
  inputEndedMessage,
  nothingReadAtTheTerminal,
  nothingReadBeforeThePrompt,
  nothingReadOffTheTerminal,
  readBounded,
  readOwnedProtectedLine,
  refusalAfterProtectedRead,
  refusedWithNothingUnread,
  stillArrivingMessage,
  type NothingRead,
  type ProtectedLineResult,
  type ProtectedTerminalMode,
  withProtectedTerminalPrompt,
  type SecretInputStream,
  type SettledRefusal,
} from './secret-input.js';
import { askProtectedChoice, type PromptRefusals } from './consent-prompt.js';
import {
  changeState,
  containsSecretField,
  contractExitCode,
  contractResponse,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedRuntime,
  type OutcomeContract,
  descriptor,
  durableIdentity,
  listLimit,
  malformed,
  output,
  record,
  refused,
  refusedByContract,
  secretFd,
  simple,
  succeededOrReported,
  text,
} from './curated-support.js';
import { automationRequested, type MarkerGate } from './login-passphrase.js';
import { integrationExitCodes } from './execute.js';
import { knowing, lostAmong } from './outcome-unknown.js';
import { agentComputerBrowserAdvice, onAgentComputer } from './agent-computer.js';

const settlementChoices = ['USD', 'USDC', 'detect'] as const;

type SettlementChoice = (typeof settlementChoices)[number];

interface KeyInputChoice {
  readonly keyName: string | undefined;
  readonly settlement: SettlementChoice | undefined;
  readonly acceptWithdrawalRisk: boolean;
  readonly keyFd: number | undefined;
  readonly loginFromDescriptor: boolean;
  readonly inputArguments: readonly (string | Placeholder)[];
}

export type ConnectionsCommand =
  | {
      readonly kind: 'connections-add';
      readonly label: string | undefined;
      readonly rail: 'live_rail' | 'verification_fixture';
      readonly key: KeyInputChoice;
    }
  | {
      readonly kind: 'connections-fulfill';
      readonly requestId: string;
      readonly key: KeyInputChoice;
    }
  | {
      readonly kind: 'connections-requests';
      readonly limit: number | undefined;
      readonly cursor: string | undefined;
    }
  | { readonly kind: 'connections-decline'; readonly requestId: string }
  | {
      readonly kind: 'connections-list';
      readonly limit: number | undefined;
      readonly cursor: string | undefined;
    }
  | { readonly kind: 'connections-show'; readonly connectionId: string }
  | { readonly kind: 'connections-refresh'; readonly connectionId: string }
  | {
      readonly kind: 'connections-disconnect';
      readonly connectionId: string;
      readonly acknowledgeOutstanding: string | undefined;
    };

export interface ConnectionsInput {
  readonly stdin: SecretInputStream;
  readonly stdinIsTTY: boolean;
  readonly readFileDescriptor: (input: { readonly fd: number; readonly limit: number }) => Buffer;
  readonly env: NodeJS.ProcessEnv;
  readonly markerGate: MarkerGate;
}

export type ConnectionsRuntime = CuratedRuntime & { readonly input?: ConnectionsInput };

export interface ConnectionsOutput {
  readonly afterOutput: (text: string) => void;
}

type CommandRuntime = ConnectionsRuntime & ConnectionsOutput;

const connectionsCommandKinds: ReadonlySet<string> = new Set<ConnectionsCommand['kind']>([
  'connections-add',
  'connections-fulfill',
  'connections-requests',
  'connections-decline',
  'connections-list',
  'connections-show',
  'connections-refresh',
  'connections-disconnect',
]);

export const isConnectionsCommand = <Command extends { readonly kind: string }>(
  command: Command,
): command is Command & { readonly kind: ConnectionsCommand['kind'] } =>
  connectionsCommandKinds.has(command.kind);

const settlementChoice = (value: unknown): SettlementChoice | undefined =>
  settlementChoices.find((choice) => choice === value);

const keyInputChoice = (source: Readonly<Record<string, unknown>>): KeyInputChoice => {
  const settlement = settlementChoice(source.settlementAsset);
  if (source.settlementAsset !== undefined && settlement === undefined) {
    throw new Error('--settlement-asset must be USD, USDC, or detect.');
  }
  const keyFd = descriptor(text(source.keyFd));
  if (source.keyFd !== undefined && keyFd === undefined) {
    throw new Error('--key-fd must be a file descriptor number.');
  }
  const loginFd = secretFd(source);
  if (keyFd !== undefined && keyFd === loginFd) {
    throw new Error('--key-fd and --secret-fd must name different descriptors.');
  }
  return {
    keyName: text(source.keyName),
    settlement,
    acceptWithdrawalRisk: source.acceptWithdrawalRisk === true,
    keyFd,
    loginFromDescriptor: loginFd !== undefined,
    inputArguments: [
      ...(keyFd === undefined ? [] : ['--key-fd', placeholder('key fd')]),
      ...(loginFd === undefined ? [] : ['--secret-fd', placeholder('passphrase fd')]),
      ...(automationRequested(source) ? ['--automation'] : []),
    ],
  };
};

const railChoice = (value: unknown): 'live_rail' | 'verification_fixture' => {
  if (value === undefined || value === 'live_rail') return 'live_rail';
  if (value === 'verification_fixture') return value;
  throw new Error('--rail must be live_rail or verification_fixture.');
};

const operandsOf = (command: unknown): readonly unknown[] => {
  const operands = record(command)?.args;
  return Array.isArray(operands) ? operands : [];
};

const guarded = (command: Command): Command => command.allowUnknownOption().allowExcessArguments();

const refuseExtraOperands = ({
  command,
  declared,
}: {
  readonly command: unknown;
  readonly declared: number;
}): void => {
  if (operandsOf(command).length > declared) throw new Error(forbiddenSecretMessage);
};

export const registerConnectionsCommands = (
  program: Command,
  bind: CuratedBinder<ConnectionsCommand>,
): void => {
  const connections = program
    .command('connections')
    .description('Connect Coinbase, answer enrollment requests, and manage connections');
  bind(
    guarded(
      connections
        .command('add')
        .command('coinbase')
        .option('--accept-withdrawal-risk')
        .option('--label <text>')
        .option('--rail <rail>')
        .option('--key-name <name>')
        .option('--settlement-asset <asset>')
        .option('--key-fd <fd>')
        .option('--secret-fd <fd>'),
    ),
    (options, command) => {
      refuseExtraOperands({ command, declared: 0 });
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'connections-add',
          label: text(source.label),
          rail: railChoice(source.rail),
          key: keyInputChoice(source),
        },
        secretFd: secretFd(source),
      };
    },
  );
  bind(
    guarded(
      connections
        .command('requests')
        .option('--limit <n>')
        .option('--cursor <c>')
        .option('--secret-fd <fd>'),
    ),
    (options, command) => {
      refuseExtraOperands({ command, declared: 0 });
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'connections-requests',
          limit: listLimit(source.limit),
          cursor: text(source.cursor),
        },
        secretFd: secretFd(source),
      };
    },
  );
  bind(
    guarded(
      connections
        .command('fulfill <requestId>')
        .option('--key-name <name>')
        .option('--settlement-asset <asset>')
        .option('--accept-withdrawal-risk')
        .option('--key-fd <fd>')
        .option('--secret-fd <fd>'),
    ),
    (requestId, options, command) => {
      refuseExtraOperands({ command, declared: 1 });
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'connections-fulfill',
          requestId: text(requestId) ?? '',
          key: keyInputChoice(source),
        },
        secretFd: secretFd(source),
      };
    },
  );
  bind(
    guarded(connections.command('decline <requestId>').option('--secret-fd <fd>')),
    (requestId, options, command) => {
      refuseExtraOperands({ command, declared: 1 });
      return {
        command: { kind: 'connections-decline', requestId: text(requestId) ?? '' },
        secretFd: secretFd(options),
      };
    },
  );
  bind(
    guarded(
      connections
        .command('list')
        .option('--limit <n>')
        .option('--cursor <c>')
        .option('--secret-fd <fd>'),
    ),
    (options, command) => {
      refuseExtraOperands({ command, declared: 0 });
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'connections-list',
          limit: listLimit(source.limit),
          cursor: text(source.cursor),
        },
        secretFd: secretFd(source),
      };
    },
  );
  for (const kind of ['show', 'refresh'] as const) {
    bind(
      guarded(connections.command(`${kind} <connectionId>`).option('--secret-fd <fd>')),
      (connectionId, options, command) => {
        refuseExtraOperands({ command, declared: 1 });
        return {
          command: { kind: `connections-${kind}`, connectionId: text(connectionId) ?? '' },
          secretFd: secretFd(options),
        };
      },
    );
  }
  bind(
    guarded(
      connections
        .command('disconnect <connectionId>')
        .option('--acknowledge-outstanding <acknowledgment>')
        .option('--secret-fd <fd>'),
    ),
    (connectionId, options, command) => {
      refuseExtraOperands({ command, declared: 1 });
      return {
        command: {
          kind: 'connections-disconnect',
          connectionId: text(connectionId) ?? '',
          acknowledgeOutstanding: text(record(options)?.acknowledgeOutstanding),
        },
        secretFd: secretFd(options),
      };
    },
  );
};

const connectorId = 'coinbase-advanced-trade';
const keyByteLimit = 8_192;
const operations = {
  create: enrollmentRequestCreateContract,
  read: enrollmentRequestReadContract,
  list: enrollmentRequestListContract,
  claim: enrollmentRequestClaimContract,
  fulfill: enrollmentRequestFulfillContract,
  decline: enrollmentRequestDeclineContract,
  connectionList: connectionListContract,
  connectionRead: connectionReadContract,
  observe: connectionObserveContract,
  disconnect: connectionDisconnectContract,
} as const;

const warningLines: Readonly<Record<string, string>> = {
  shared_key_risk:
    'Another tool or Stendar instance that uses this key can place orders that Stendar cannot see. Use a key created only for Stendar.',
  key_can_transfer:
    'This key can move funds out of Coinbase. Stendar never uses that permission. A view-and-trade key limits exposure.',
  key_transfer_unknown:
    "Coinbase did not report whether this key can move funds out of Coinbase. Check the key's permissions in your Coinbase Developer Platform settings. A view-and-trade key limits exposure.",
};

const riskNoticeLines = [
  'Risk notice: this software places real orders with real money on accounts you connect, when you or your agent tell it to. An order that fills cannot be undone.',
  'Stendar Corp. holds no funds or keys, and does not see or place your orders. Read the Risks section of the README.md that came with this release.',
  'Stendar shows this notice once, for the first live connection of this installation.',
].join('\n');

const printableKeyName =
  /^(?:organizations\/[\w-]{1,64}\/apiKeys\/[\w-]{1,64}|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/u;

interface FulfillmentRetry {
  readonly requestId: string;
  readonly answers: EnrollmentAnswers;
  readonly inputArguments: readonly (string | Placeholder)[];
}

const fulfillCommand = (requestId: string, options: readonly (string | Placeholder)[]): string =>
  posixAdvice(['stendar', 'connections', 'fulfill', requestId, ...options]);

const settlementArguments = ({ settlement }: EnrollmentAnswers): readonly string[] =>
  settlement === 'detect' ? [] : ['--settlement-asset', settlement];

const sameKeyCommand = ({ requestId, answers, inputArguments }: FulfillmentRetry): string =>
  fulfillCommand(requestId, [
    '--key-name',
    printableKeyName.test(answers.keyName) ? answers.keyName : placeholder('key name'),
    ...settlementArguments(answers),
    ...inputArguments,
  ]);

const otherKeyCommand = ({ requestId, answers, inputArguments }: FulfillmentRetry): string =>
  fulfillCommand(requestId, [
    ...(inputArguments.length === 0 ? [] : ['--key-name', placeholder('key name')]),
    ...settlementArguments(answers),
    ...inputArguments,
  ]);

const transferRefusalLine = (retry: FulfillmentRetry): string =>
  `This key can move funds out of Coinbase, so Stendar did not connect it. The request stays pending. Connect a view-and-trade key with: ${otherKeyCommand(retry)}. To connect this key anyway, run: ${sameKeyCommand(retry)} --accept-withdrawal-risk`;

const failureLine = (retry: FulfillmentRetry, reason: unknown): string => {
  switch (reason) {
    case 'settlement_asset_unknown':
      return settlementUnknownLine;
    case 'credential_can_transfer':
      return transferRefusalLine(retry);
    default:
      return `The key was not accepted: ${text(reason) ?? 'unknown'}. The request stays pending. Retry with: ${sameKeyCommand(retry)}`;
  }
};

const revocationLine =
  'Stendar attempts to remove its copy of the key. Cleanup may still be pending. The key still works at Coinbase until you delete it in your Coinbase Developer Platform settings.';

const settlementUnknownLine =
  'Coinbase showed no USD or USDC account in this portfolio. Run the command again with --settlement-asset USD or --settlement-asset USDC.';

const keyPrompt = 'Coinbase EC private key: ';
const keyNamePrompt = 'Coinbase API key name: ';
const settlementNotice = 'Canadian Coinbase accounts settle USD markets in USDC.\n';
const portfolioAdvice = [
  'Use a Coinbase key restricted to a portfolio that holds only what you are willing to lose, with the view and trade permissions and not transfer.',
  'That portfolio and key bound what any agent, or anyone who controls one, can reach through this connection.',
].join('\n');
const settlementPrompt = 'Settlement asset for USD markets (USD, USDC, or detect) [detect]: ';
const settlementConfirmationPrompt =
  'Confirm or correct the settlement asset (type USD, USDC, or detect): ';
const blankAnswerLimit = 3;
const invalidSettlementMessage = 'Answer USD, USDC, or detect.';
const keyNameByteLimit = 1_024;
const settlementByteLimit = 16;

const missingKeySourceMessage =
  'Pass the private key with --key-fd <fd>, on stdin when the passphrase comes from --secret-fd, or at the terminal prompt.';

const missingKeySource = (): SettledRefusal =>
  refusedWithNothingUnread({
    nothingUnread: nothingReadBeforeThePrompt(),
    message: missingKeySourceMessage,
  });

type KeySource =
  | { readonly kind: 'descriptor'; readonly fd: number; readonly nothingUnread: NothingRead }
  | { readonly kind: 'stdin'; readonly nothingUnread: NothingRead }
  | { readonly kind: 'terminal' };

type HeldPrivateKey = { readonly kind: 'key'; readonly pem: string; readonly wipe: () => void };

type InvalidKey = { readonly kind: 'invalid'; readonly message: string };

type KeyRead = HeldPrivateKey | SettledRefusal;

export type { KeyRead };

interface EnrollmentAnswers {
  readonly keyName: string;
  readonly settlement: SettlementChoice;
}

const keySourceFor = (
  choice: KeyInputChoice,
  input: ConnectionsInput | undefined,
): KeySource | undefined => {
  const offTheTerminal = nothingReadOffTheTerminal({
    stdinIsTTY: input?.stdinIsTTY === true,
    descriptor: choice.keyFd,
  });
  if (offTheTerminal === 'at-the-terminal') return { kind: 'terminal' };
  if (choice.keyFd !== undefined) {
    return { kind: 'descriptor', fd: choice.keyFd, nothingUnread: offTheTerminal };
  }
  if (input === undefined) return undefined;
  return choice.loginFromDescriptor ? { kind: 'stdin', nothingUnread: offTheTerminal } : undefined;
};

const wipeAll = (buffers: readonly Buffer[]): void => {
  for (const buffer of buffers) buffer.fill(0);
};

const keyFromBytes = (bytes: Buffer, owned: readonly Buffer[]): HeldPrivateKey | InvalidKey => {
  const wipe = () => wipeAll([bytes, ...owned]);
  if (bytes.byteLength > keyByteLimit) {
    wipe();
    return { kind: 'invalid', message: 'The private key is longer than 8,192 bytes.' };
  }
  const pem = bytes.toString('utf8').replaceAll('\\n', '\n').replaceAll('\r', '').trim();
  if (pem.length === 0) {
    wipe();
    return { kind: 'invalid', message: 'No private key was given.' };
  }
  return { kind: 'key', pem: `${pem}\n`, wipe };
};

const keyOffTheTerminal = (input: {
  readonly read: HeldPrivateKey | InvalidKey;
  readonly nothingUnread: NothingRead;
}): KeyRead =>
  input.read.kind === 'key'
    ? input.read
    : refusedWithNothingUnread({
        nothingUnread: input.nothingUnread,
        message: input.read.message,
      });

const descriptorKey = (
  input: ConnectionsInput,
  fd: number,
  nothingUnread: NothingRead,
): KeyRead => {
  let bytes: Buffer;
  try {
    bytes = input.readFileDescriptor({ fd, limit: keyByteLimit + 1 });
  } catch {
    return refusedWithNothingUnread({
      nothingUnread,
      message: 'The key descriptor could not be read. Pass the private key with --key-fd <fd>.',
    });
  }
  return keyOffTheTerminal({ read: keyFromBytes(bytes, []), nothingUnread });
};

const unreadableKeyMessage =
  'The private key could not be read. Pass the private key with --key-fd <fd>.';

const pipedKey = (stdin: SecretInputStream, nothingUnread: NothingRead): Effect.Effect<KeyRead> =>
  Effect.callback<KeyRead>((resume) => {
    const controller = new AbortController();
    const read = readBounded(stdin, keyByteLimit + 1, controller.signal).then(
      (bytes) => keyOffTheTerminal({ read: keyFromBytes(bytes, []), nothingUnread }),
      (): KeyRead => refusedWithNothingUnread({ nothingUnread, message: unreadableKeyMessage }),
    );
    void read.then((key) => resume(Effect.succeed(key)));
    return Effect.callback<void>((settled) => {
      controller.abort();
      void read.then((key) => {
        if (key.kind === 'key') key.wipe();
        settled(Effect.void);
      });
    });
  });

const unreadableAnswer = {
  message: 'The terminal input could not be read. Pass the private key with --key-fd <fd>.',
} as const;

type OwnedLine = ProtectedLineResult | { readonly kind: 'unreadable' };

const wipeOwnedLine = (line: OwnedLine): void => {
  if (line.kind === 'line') line.bytes.fill(0);
};

const protectedLine = (stdin: SecretInputStream, limit: number): Effect.Effect<OwnedLine> =>
  Effect.callback<OwnedLine>((resume) => {
    const controller = new AbortController();
    const read: Promise<OwnedLine> = readOwnedProtectedLine({
      stream: stdin,
      limit,
      signal: controller.signal,
    }).catch(() => ({ kind: 'unreadable' as const }));
    void read.then((line) => resume(Effect.succeed(line)));
    return Effect.callback<void>((settled) => {
      controller.abort();
      void read.then((line) => {
        wipeOwnedLine(line);
        settled(Effect.void);
      });
    });
  });

interface UnfinishedLine {
  readonly message: string;
  readonly nothingUnread: NothingRead | 'the-terminal-is-unsettled';
}

const unfinishedLine = (
  line: Exclude<ProtectedLineResult, { readonly kind: 'line' }> | { readonly kind: 'unreadable' },
  refusals: { readonly tooLong: string; readonly cancelled: string },
): UnfinishedLine => {
  switch (line.kind) {
    case 'ended':
      return { message: inputEndedMessage, nothingUnread: line.nothingUnread };
    case 'limit':
      return { message: refusals.tooLong, nothingUnread: line.nothingUnread };
    case 'still-arriving':
      return { message: stillArrivingMessage, nothingUnread: line.nothingUnread };
    case 'cancelled':
      return { message: refusals.cancelled, nothingUnread: 'the-terminal-is-unsettled' };
    case 'unreadable':
      return {
        message: unreadableAnswer.message,
        nothingUnread: 'the-terminal-is-unsettled',
      };
  }
};

const newline = Buffer.from('\n');

const pemEndMarkers = [Buffer.from('-----END'), Buffer.from(['PRIVATE', 'KEY-----'].join(' '))];

const pemBeginMarker = Buffer.from('-----BEGIN');

const startsPem = (line: Buffer): boolean => {
  let index = 0;
  while (index < line.byteLength && (line[index] === 0x20 || line[index] === 0x09)) index += 1;
  return line.subarray(index, index + pemBeginMarker.byteLength).equals(pemBeginMarker);
};

const endsPem = (line: Buffer): boolean => pemEndMarkers.every((marker) => line.includes(marker));

const keyTooLongMessage = 'The private key is longer than 8,192 bytes.';

type HeldKey = Extract<KeyRead, { readonly kind: 'key' }>;

type RefusedKey = UnfinishedLine;

const refusedKey = (message: string): RefusedKey => ({
  message,
  nothingUnread: 'the-terminal-is-unsettled',
});

const readPemLines = (
  stdin: SecretInputStream,
  lines: Buffer[],
): Effect.Effect<HeldKey, RefusedKey> =>
  Effect.gen(function* () {
    let used = 0;
    let begun = false;
    for (;;) {
      const read = yield* protectedLine(stdin, keyByteLimit - used + 1);
      if (read.kind !== 'line') {
        return yield* Effect.fail(
          unfinishedLine(read, {
            tooLong: keyTooLongMessage,
            cancelled: cancelledSecretMessage,
          }),
        );
      }
      const line = read.bytes;
      lines.push(line);
      used += line.byteLength + 1;
      if (used > keyByteLimit) return yield* Effect.fail(refusedKey(keyTooLongMessage));
      if (!begun && line.byteLength > 0) {
        if (!startsPem(line)) {
          return yield* Effect.fail(refusedKey('The private key must start with its BEGIN line.'));
        }
        begun = true;
      }
      if (endsPem(line)) break;
    }
    const kept = lines.filter((line) => line.byteLength > 0);
    const separated = kept.flatMap((line, index) => (index === 0 ? [line] : [newline, line]));
    const key = keyFromBytes(Buffer.concat(separated), lines);
    if (key.kind !== 'key') return yield* Effect.fail(refusedKey(key.message));
    return key;
  });

const terminalPemLines = (
  stdin: SecretInputStream,
  held: ProtectedTerminalMode,
): Effect.Effect<KeyRead> => {
  const lines: Buffer[] = [];
  return readPemLines(stdin, lines).pipe(
    Effect.catch((refused: RefusedKey) =>
      Effect.gen(function* () {
        wipeAll(lines);
        const { nothingUnread } = refused;
        if (nothingUnread !== 'the-terminal-is-unsettled') {
          return refusedWithNothingUnread({ nothingUnread, message: refused.message });
        }
        return yield* held.refused({
          refused: refused.message,
          cancelled: cancelledSecretMessage,
        });
      }),
    ),
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (exit._tag === 'Failure') wipeAll(lines);
      }),
    ),
  );
};

const terminalKey = (runtime: CuratedRuntime, input: ConnectionsInput): Effect.Effect<KeyRead> =>
  Effect.flatMap(
    input.markerGate.terminalSecret({
      source: {
        stdin: input.stdin,
        stderr: runtime.stderr,
        stdinIsTTY: input.stdinIsTTY,
        env: input.env,
      },
      descriptor: undefined,
    }),
    (clearance) =>
      clearance.kind === 'rejected'
        ? Effect.succeed(clearance)
        : withProtectedTerminalPrompt({
            stream: input.stdin,
            output: runtime.stderr,
            prompt: keyPrompt,
            refusal: refusedWithNothingUnread({
              nothingUnread: nothingReadBeforeThePrompt(),
              message: 'A protected terminal is required. Pass the private key with --key-fd <fd>.',
            }),
            typedAhead: clearance.typedAhead,
            read: (held) => terminalPemLines(input.stdin, held),
            discard: (key) => {
              if (key.kind === 'key') key.wipe();
            },
          }),
  );

const readKey = (runtime: ConnectionsRuntime, source: KeySource): Effect.Effect<KeyRead> => {
  const input = runtime.input;
  if (input === undefined) {
    return Effect.succeed(missingKeySource());
  }
  switch (source.kind) {
    case 'descriptor':
      return Effect.sync(() => descriptorKey(input, source.fd, source.nothingUnread));
    case 'stdin':
      return pipedKey(input.stdin, source.nothingUnread);
    case 'terminal':
      return terminalKey(runtime, input);
  }
};

const terminalAnswer = (
  runtime: CuratedRuntime,
  stdin: SecretInputStream,
  prompt: string,
  limit: number,
): Effect.Effect<string | SettledRefusal> =>
  Effect.gen(function* () {
    runtime.stderr.write(prompt);
    const read = yield* protectedLine(stdin, limit + 1);
    if (read.kind !== 'line') {
      const refused = unfinishedLine(read, {
        tooLong: 'The answer is too long.',
        cancelled: cancelledAnswerMessage,
      });
      const { nothingUnread } = refused;
      return nothingUnread === 'the-terminal-is-unsettled'
        ? yield* refusalAfterProtectedRead({
            stream: stdin,
            text: { refused: refused.message, cancelled: cancelledAnswerMessage },
          })
        : refusedWithNothingUnread({ nothingUnread, message: refused.message });
    }
    const answer = read.bytes.toString('utf8').trim();
    read.bytes.fill(0);
    return answer;
  });

const promptedKeyName = (
  runtime: CuratedRuntime,
  stdin: SecretInputStream,
): Effect.Effect<string | SettledRefusal> =>
  Effect.gen(function* () {
    for (let blanks = 0; blanks < blankAnswerLimit; blanks += 1) {
      const answer = yield* terminalAnswer(runtime, stdin, keyNamePrompt, keyNameByteLimit);
      if (answer !== '') return answer;
    }
    return yield* refusalAfterProtectedRead({
      stream: stdin,
      text: { refused: 'A key name is required.', cancelled: cancelledAnswerMessage },
    });
  });

const settlementRefusals: PromptRefusals = {
  unavailable: 'A protected terminal is required. Pass --settlement-asset USD, USDC, or detect.',
  unreadable: 'The terminal input could not be read. Pass --settlement-asset USD, USDC, or detect.',
  outputNotTerminal:
    'The settlement asset prompt is shown only on a terminal. Keep stderr on the terminal, not piped or redirected, or pass --settlement-asset USD, USDC, or detect.',
  tooSmall:
    'The terminal is too small to show the settlement asset prompt with its longest answer, or its window changed while the prompt was open. The prompt took no answer. Make the terminal larger, or pass --settlement-asset USD, USDC, or detect.',
};

const settlementAnswer = (
  runtime: CuratedRuntime,
  stdin: SecretInputStream,
  prompt: string,
): Effect.Effect<string | SettledRefusal> =>
  askProtectedChoice({
    stream: stdin,
    output: runtime.stderr,
    prompt,
    choices: settlementChoices,
    limit: settlementByteLimit,
    wait: undefined,
    refusals: settlementRefusals,
  });

const refusedSettlement = (stdin: SecretInputStream): Effect.Effect<SettledRefusal> =>
  refusalAfterProtectedRead({
    stream: stdin,
    text: { refused: invalidSettlementMessage, cancelled: cancelledAnswerMessage },
  });

const promptedSettlement = (
  runtime: CuratedRuntime,
  stdin: SecretInputStream,
): Effect.Effect<SettlementChoice | SettledRefusal> =>
  Effect.gen(function* () {
    runtime.stderr.write(settlementNotice);
    const answer = yield* settlementAnswer(runtime, stdin, settlementPrompt);
    if (typeof answer !== 'string') return answer;
    if (answer !== '') {
      return settlementChoice(answer) ?? (yield* refusedSettlement(stdin));
    }
    for (let blanks = 0; blanks < blankAnswerLimit; ) {
      const confirmation = yield* settlementAnswer(runtime, stdin, settlementConfirmationPrompt);
      if (typeof confirmation !== 'string') return confirmation;
      if (confirmation !== '') {
        return settlementChoice(confirmation) ?? (yield* refusedSettlement(stdin));
      }
      blanks += 1;
    }
    return yield* refusalAfterProtectedRead({
      stream: stdin,
      text: {
        refused:
          'The settlement asset was not confirmed. Run the command again and type USD, USDC, or detect.',
        cancelled: cancelledAnswerMessage,
      },
    });
  });

const answersFor = (
  runtime: ConnectionsRuntime,
  choice: KeyInputChoice,
): Effect.Effect<EnrollmentAnswers | SettledRefusal> =>
  Effect.gen(function* () {
    const input = runtime.input;
    const readable = nothingReadAtTheTerminal({ stdinIsTTY: input?.stdinIsTTY === true });
    if (readable !== 'can-read' || input === undefined) {
      const nothingUnread = readable === 'can-read' ? nothingReadBeforeThePrompt() : readable;
      const keyName =
        choice.keyName ??
        refusedWithNothingUnread({
          nothingUnread,
          message: 'Pass --key-name when stdin is not a terminal.',
        });
      if (typeof keyName !== 'string') return keyName;
      return { keyName, settlement: choice.settlement ?? 'detect' };
    }
    const terminal = input.stdin;
    runtime.stderr.write(
      onAgentComputer(runtime)
        ? `${portfolioAdvice}\n${agentComputerBrowserAdvice}\n`
        : `${portfolioAdvice}\n`,
    );
    const keyName = choice.keyName ?? (yield* promptedKeyName(runtime, terminal));
    if (typeof keyName !== 'string') return keyName;
    const settlement = choice.settlement ?? (yield* promptedSettlement(runtime, terminal));
    if (typeof settlement !== 'string') return settlement;
    return { keyName, settlement };
  });

const rejectCommand = (
  runtime: CuratedRuntime,
  rejection: { readonly code: string; readonly message: string },
): number => {
  output(runtime, { kind: 'command-failed', code: rejection.code });
  runtime.stderr.write(`${rejection.message}\n`);
  return 2;
};

interface DurableCall {
  readonly contract: OutcomeContract;
  readonly prefix: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

const durableCall = (
  connection: CuratedConnection,
  { contract, prefix, fields }: DurableCall,
): Effect.Effect<unknown, unknown> => {
  const identity = durableIdentity(prefix);
  const input = { ...identity, ...fields };
  const attempt = changeState(
    connection,
    succeededOrReported,
    contract.operationId,
    input,
    identity,
  );
  return attempt.pipe(
    Effect.catch((first) =>
      attempt.pipe(Effect.catch((second) => Effect.fail(lostAmong([second, first]) ?? second))),
    ),
  );
};

const printUnaccepted = (
  runtime: CuratedRuntime,
  contract: OutcomeContract,
  value: unknown,
): number => {
  const exitCode = contractExitCode(contract, value);
  if (
    record(value) === undefined ||
    containsSecretField(value) ||
    record(value)?.accepted === true ||
    exitCode === integrationExitCodes.success
  ) {
    return malformed(runtime);
  }
  output(runtime, value);
  return exitCode;
};

const reportFulfillment = (
  runtime: CommandRuntime,
  { value, ...retry }: FulfillmentRetry & { readonly value: unknown },
): number => {
  const result = record(value);
  if (result === undefined || containsSecretField(result)) return malformed(runtime);
  if (result.kind === 'accepted') {
    const connection = record(result.connection);
    if (connection === undefined || !Array.isArray(connection.warnings)) return malformed(runtime);
    output(runtime, result);
    if (result.riskNotice === true) runtime.afterOutput(`${riskNoticeLines}\n`);
    for (const warning of connection.warnings) {
      const code = text(warning);
      if (code !== undefined) runtime.afterOutput(`${warningLines[code] ?? code}\n`);
    }
    return contractExitCode(operations.fulfill, result);
  }
  output(runtime, result);
  if (result.kind === 'failed') {
    runtime.stderr.write(`${failureLine(retry, result.reason)}\n`);
  }
  return contractExitCode(operations.fulfill, result);
};

const claimAndFulfill = (
  runtime: CommandRuntime,
  connection: CuratedConnection,
  input: {
    readonly requestId: string;
    readonly answers: EnrollmentAnswers;
    readonly source: KeySource;
    readonly acceptWithdrawalRisk: boolean;
    readonly inputArguments: readonly (string | Placeholder)[];
  },
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const claimed = yield* durableCall(connection, {
      contract: operations.claim,
      prefix: 'connections-claim',
      fields: {
        requestId: input.requestId,
      },
    });
    const claimId = text(record(record(claimed)?.claim)?.claimId);
    if (record(claimed)?.kind !== 'accepted' || claimId === undefined) {
      return printUnaccepted(runtime, operations.claim, claimed);
    }
    return yield* fulfillClaim(runtime, connection, { ...input, claimId }).pipe(
      knowing({ known: { kind: 'enrollment-request', requestId: input.requestId } }),
    );
  });

const fulfillClaim = (
  runtime: CommandRuntime,
  connection: CuratedConnection,
  input: Parameters<typeof claimAndFulfill>[2] & { readonly claimId: string },
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const key = yield* readKey(runtime, input.source);
    if (key.kind === 'rejected')
      return rejectCommand(runtime, { code: 'KEY_INPUT_REJECTED', message: key.message });
    const settlement = input.answers.settlement;
    const result = yield* durableCall(connection, {
      contract: operations.fulfill,
      prefix: 'connections-fulfill',
      fields: {
        requestId: input.requestId,
        claimId: input.claimId,
        keyName: input.answers.keyName,
        privateKeyPem: key.pem,
        ...(settlement === 'detect' ? {} : { confirmedSettlementAsset: settlement }),
        ...(input.acceptWithdrawalRisk ? { acceptWithdrawalRisk: true } : {}),
      },
    }).pipe(Effect.ensuring(Effect.sync(key.wipe)));
    return reportFulfillment(runtime, {
      requestId: input.requestId,
      answers: input.answers,
      inputArguments: input.inputArguments,
      value: result,
    });
  });

const addCoinbase = (
  command: Extract<ConnectionsCommand, { readonly kind: 'connections-add' }>,
  runtime: CommandRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const source = keySourceFor(command.key, runtime.input);
    if (source === undefined) {
      return rejectCommand(runtime, {
        code: 'KEY_INPUT_REJECTED',
        message: missingKeySourceMessage,
      });
    }
    const answers = yield* answersFor(runtime, command.key);
    if ('message' in answers)
      return rejectCommand(runtime, { code: 'KEY_INPUT_REJECTED', message: answers.message });
    const createdResult = yield* durableCall(connection, {
      contract: operations.create,
      prefix: 'connections-create',
      fields: {
        kind: 'new_connection',
        connectorId,
        rail: command.rail,
        ...(command.label === undefined ? {} : { label: command.label }),
      },
    }).pipe(knowing({ known: { kind: 'lost-create', create: 'enrollment' } }));
    const createdRecord = record(createdResult);
    const requestId = text(record(createdRecord?.request)?.requestId);
    if (createdRecord?.kind !== 'accepted' || requestId === undefined) {
      if (createdRecord?.kind === 'rejected' && Array.isArray(createdRecord.fieldIssues)) {
        return refused(runtime, createdRecord);
      }
      return printUnaccepted(runtime, operations.create, createdResult);
    }
    return yield* claimAndFulfill(runtime, connection, {
      requestId,
      answers,
      source,
      acceptWithdrawalRisk: command.key.acceptWithdrawalRisk,
      inputArguments: command.key.inputArguments,
    }).pipe(knowing({ known: { kind: 'enrollment-request', requestId } }));
  });

const fulfillRequest = (
  command: Extract<ConnectionsCommand, { readonly kind: 'connections-fulfill' }>,
  runtime: CommandRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const source = keySourceFor(command.key, runtime.input);
    if (source === undefined) {
      return rejectCommand(runtime, {
        code: 'KEY_INPUT_REJECTED',
        message: missingKeySourceMessage,
      });
    }
    const read = yield* changeState(connection, succeededOrReported, operations.read.operationId, {
      requestId: command.requestId,
    });
    const request = record(record(read)?.request);
    if (record(read)?.kind !== 'visible' || request === undefined) {
      return printUnaccepted(runtime, operations.read, read);
    }
    if (request.kind === 'credential_replacement') {
      return rejectCommand(runtime, {
        code: 'CREDENTIAL_REPLACEMENT_UNAVAILABLE',
        message: `Credential replacement is unavailable in this beta. Decline the request with: stendar connections decline ${posixWord(command.requestId)}`,
      });
    }
    const answers = yield* answersFor(runtime, command.key);
    if ('message' in answers)
      return rejectCommand(runtime, { code: 'KEY_INPUT_REJECTED', message: answers.message });
    return yield* claimAndFulfill(runtime, connection, {
      requestId: command.requestId,
      answers,
      source,
      acceptWithdrawalRisk: command.key.acceptWithdrawalRisk,
      inputArguments: command.key.inputArguments,
    });
  });

const reportDecline = (runtime: CommandRuntime, requestId: string, answer: unknown): number => {
  const response = contractResponse(runtime, answer, enrollmentRequestDeclineContract);
  if (response.kind === 'reported') return response.exitCode;
  const result = response.output;
  if (result.kind === 'rejected') return refusedByContract(runtime, operations.decline, result);
  if (!acceptsDeclineOf(requestId, result)) return malformed(runtime);
  const { record: reference, version, request, replayed } = result;
  output(runtime, { kind: 'declined', record: reference, version, request, replayed });
  return contractExitCode(operations.decline, result);
};

const reportRefresh = (runtime: CommandRuntime, connectionId: string, answer: unknown): number => {
  const response = contractResponse(runtime, answer, connectionObserveContract);
  if (response.kind === 'reported') return response.exitCode;
  const result = response.output;
  if (result.kind === 'rejected') return refusedByContract(runtime, operations.observe, result);
  if (result.record.recordId !== connectionId) return malformed(runtime);
  output(runtime, result);
  return contractExitCode(operations.observe, result);
};

const unlistedActionsLines = (unlisted: number): ReadonlyArray<string> =>
  unlisted > 0
    ? [`  and ${String(unlisted)} more open ${unlisted === 1 ? 'action' : 'actions'} not shown`]
    : [];

const outstandingObligationsLines = (
  connectionId: string,
  rejection: {
    readonly actions: ReadonlyArray<{ readonly actionId: string; readonly state: string }>;
    readonly openActionCount: number;
    readonly acknowledgment: string;
  },
): string =>
  [
    'This connection has open actions. Disconnecting stops automatic reconciliation for them:',
    ...rejection.actions.map((action) => `  ${action.actionId} (${action.state})`),
    ...unlistedActionsLines(rejection.openActionCount - rejection.actions.length),
    `To disconnect anyway, run: stendar connections disconnect ${posixWord(connectionId)} --acknowledge-outstanding ${posixWord(rejection.acknowledgment)}`,
    '--acknowledge-outstanding gives up automatic recovery for these actions. Their exposure stays reserved until provider evidence or an uncertainty allowance restores it.',
    'The acknowledgment covers the open actions listed and counted above. If any of them change before you run it, Stendar refuses and lists them again.',
    '',
  ].join('\n');

const reportDisconnection = (
  runtime: CommandRuntime,
  connectionId: string,
  answer: unknown,
): number => {
  const parsed = operations.disconnect.output.safeParse(answer);
  if (
    !parsed.success ||
    containsSecretField(answer) ||
    ('actions' in parsed.data && parsed.data.openActionCount < parsed.data.actions.length)
  ) {
    return printUnaccepted(runtime, operations.disconnect, answer);
  }
  const result = parsed.data;
  if (
    result.kind === 'accepted' &&
    (result.record.recordId !== connectionId || result.connection.connectionId !== connectionId)
  ) {
    return malformed(runtime);
  }
  output(runtime, answer);
  if (result.kind === 'accepted') {
    runtime.afterOutput(`${revocationLine}\n`);
  } else if ('actions' in result) {
    runtime.stderr.write(outstandingObligationsLines(connectionId, result));
  }
  return contractExitCode(operations.disconnect, result);
};

const pageInput = (page: {
  readonly limit: number | undefined;
  readonly cursor: string | undefined;
}) => ({
  ...(page.limit === undefined ? {} : { limit: page.limit }),
  ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
});

const connectionsCommandProgram = (
  command: ConnectionsCommand,
  runtime: CommandRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'connections-add':
      return addCoinbase(command, runtime, connection);
    case 'connections-fulfill':
      return fulfillRequest(command, runtime, connection);
    case 'connections-requests':
      return simple(runtime, connection, operations.list, {
        states: ['pending'],
        ...pageInput(command),
      });
    case 'connections-decline':
      return durableCall(connection, {
        contract: operations.decline,
        prefix: 'connections-decline',
        fields: { requestId: command.requestId },
      }).pipe(Effect.map((answer) => reportDecline(runtime, command.requestId, answer)));
    case 'connections-list':
      return simple(runtime, connection, operations.connectionList, pageInput(command));
    case 'connections-show':
      return simple(runtime, connection, operations.connectionRead, {
        connectionId: command.connectionId,
      });
    case 'connections-refresh':
      return durableCall(connection, {
        contract: operations.observe,
        prefix: 'connections-refresh',
        fields: { connectionId: command.connectionId },
      }).pipe(Effect.map((answer) => reportRefresh(runtime, command.connectionId, answer)));
    case 'connections-disconnect':
      return durableCall(connection, {
        contract: operations.disconnect,
        prefix: 'connections-disconnect',
        fields: {
          connectionId: command.connectionId,
          ...(command.acknowledgeOutstanding === undefined
            ? {}
            : { acknowledgeOutstanding: command.acknowledgeOutstanding }),
        },
      }).pipe(Effect.map((answer) => reportDisconnection(runtime, command.connectionId, answer)));
  }
};

export const releaseConnectionsInput = (
  stdin: SecretInputStream | undefined,
): Effect.Effect<void> =>
  Effect.sync(() => {
    if (stdin !== undefined) discardUnreadTerminalBytes(stdin);
  });

export const runConnectionsCommand = (
  command: ConnectionsCommand,
  runtime: CommandRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  return connectionsCommandProgram(command, runtime, connection).pipe(
    Effect.ensuring(releaseConnectionsInput(runtime.input?.stdin)),
  );
};
