import type { Command } from 'commander';
import {
  type ApprovalSettingValue,
  CARD_APPROVAL_CAP_READ_OPERATION,
  CARD_APPROVAL_CAP_SET_OPERATION,
  type CardApprovalCap,
  CardApprovalCapSchema,
  APPROVAL_SETTINGS_READ_OPERATION,
  APPROVAL_SETTINGS_SET_OPERATION,
} from '@stendar/control/authority/approval-settings';
import { Effect } from 'effect';
import {
  approvalValidityFromText,
  changeState,
  containsSecretField,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedRuntime,
  integer,
  malformed,
  output,
  record,
  resultExitCode,
  secretFd,
  simple,
  succeededOrReported,
  text,
} from './curated-support.js';

export type ApprovalSettingsCommand =
  | { readonly kind: 'approval-settings-show' }
  | {
      readonly kind: 'approval-settings-set';
      readonly settingKey: string;
      readonly value: ApprovalSettingValue;
    }
  | { readonly kind: 'card-cap-show' }
  | { readonly kind: 'card-cap-set'; readonly cap: CardApprovalCap };

const approvalSettingsCommandKinds: ReadonlySet<string> = new Set<ApprovalSettingsCommand['kind']>([
  'approval-settings-show',
  'approval-settings-set',
  'card-cap-show',
  'card-cap-set',
]);

export const isApprovalSettingsCommand = (command: {
  readonly kind: string;
}): command is ApprovalSettingsCommand => approvalSettingsCommandKinds.has(command.kind);

const approvalSettingsSuccessKinds: ReadonlySet<string> = new Set(['settings', 'set']);

const cardCapSuccessKinds: ReadonlySet<string> = new Set(['cap', 'set']);

const cardCapFromOptions = (source: Readonly<Record<string, unknown>>): CardApprovalCap => {
  const max = text(source.max);
  if (source.none === true && max === undefined) return { kind: 'unbounded' };
  if (source.none !== true && max !== undefined) {
    const cap = CardApprovalCapSchema.safeParse({ kind: 'bounded', amount: max });
    if (cap.success) return cap.data;
  }
  throw new Error(
    'Give exactly one of --max <amount>, a decimal amount such as 100 or 0.5, or --none.',
  );
};

const settingValueFromText = (value: unknown): ApprovalSettingValue => {
  if (value === 'default') return { kind: 'default' };
  const validity = typeof value === 'string' ? approvalValidityFromText(value) : undefined;
  if (validity !== undefined) return validity;
  throw new Error(
    '--validity must be default, no-expiry, or a positive whole number of m, h, or d.',
  );
};

export const registerApprovalSettingsCommands = (
  program: Command,
  bind: CuratedBinder<ApprovalSettingsCommand>,
): void => {
  const approvalSettings = program
    .command('approval-settings')
    .description('Read and set approval validity');
  bind(approvalSettings.command('show').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'approval-settings-show' },
    secretFd: secretFd(options),
  }));
  bind(
    approvalSettings
      .command('set')
      .requiredOption('--key <key>')
      .requiredOption('--validity <value>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'approval-settings-set',
          settingKey: text(source.key) ?? '',
          value: settingValueFromText(source.validity),
        },
        secretFd: secretFd(options),
      };
    },
  );
  const cardCap = approvalSettings
    .command('card-cap')
    .description("Read and set the largest trade an approval card in the agent's app may approve");
  bind(cardCap.command('show').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'card-cap-show' },
    secretFd: secretFd(options),
  }));
  bind(
    cardCap.command('set').option('--max <amount>').option('--none').option('--secret-fd <fd>'),
    (options) => ({
      command: { kind: 'card-cap-set', cap: cardCapFromOptions(record(options) ?? {}) },
      secretFd: secretFd(options),
    }),
  );
};

const setCardCap = (
  command: Extract<ApprovalSettingsCommand, { readonly kind: 'card-cap-set' }>,
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const read = yield* changeState(
      connection,
      succeededOrReported,
      CARD_APPROVAL_CAP_READ_OPERATION,
      {},
    );
    const current = record(read);
    if (current === undefined || containsSecretField(read)) return malformed(runtime);
    if (current.kind !== 'cap') {
      output(runtime, read);
      return resultExitCode(read, cardCapSuccessKinds);
    }
    const expectedVersion = integer(record(current.setting)?.version);
    if (expectedVersion === undefined) return malformed(runtime);
    return yield* simple(
      runtime,
      connection,
      CARD_APPROVAL_CAP_SET_OPERATION,
      { cap: command.cap, expectedVersion },
      cardCapSuccessKinds,
    );
  });

const setApprovalSetting = (
  command: Extract<ApprovalSettingsCommand, { readonly kind: 'approval-settings-set' }>,
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const read = yield* changeState(
      connection,
      succeededOrReported,
      APPROVAL_SETTINGS_READ_OPERATION,
      {},
    );
    const current = record(read);
    if (current === undefined || containsSecretField(read)) return malformed(runtime);
    if (current.kind !== 'settings') {
      output(runtime, read);
      return resultExitCode(read, approvalSettingsSuccessKinds);
    }
    if (!Array.isArray(current.settings)) return malformed(runtime);
    const stored = current.settings
      .map((entry) => record(entry))
      .find((entry) => entry?.settingKey === command.settingKey);
    const expectedVersion = stored === undefined ? 0 : integer(stored.version);
    if (expectedVersion === undefined) return malformed(runtime);
    return yield* simple(
      runtime,
      connection,
      APPROVAL_SETTINGS_SET_OPERATION,
      { settingKey: command.settingKey, value: command.value, expectedVersion },
      approvalSettingsSuccessKinds,
    );
  });

export const runApprovalSettingsCommand = (
  command: ApprovalSettingsCommand,
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'approval-settings-show':
      return simple(
        runtime,
        connection,
        APPROVAL_SETTINGS_READ_OPERATION,
        {},
        approvalSettingsSuccessKinds,
      );
    case 'approval-settings-set':
      return setApprovalSetting(command, runtime, connection);
    case 'card-cap-show':
      return simple(runtime, connection, CARD_APPROVAL_CAP_READ_OPERATION, {}, cardCapSuccessKinds);
    case 'card-cap-set':
      return setCardCap(command, runtime, connection);
  }
};
