import type { Command } from 'commander';
import { Effect } from 'effect';
import {
  changeState,
  containsSecretField,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedRuntime,
  durableIdentity,
  integer,
  listLimit,
  malformed,
  output,
  record,
  resultExitCode,
  secretFd,
  simple,
  succeededOrReported,
  text,
} from './curated-support.js';
import {
  ACTION_LIST_OPERATION,
  ACTION_READ_OPERATION,
  ACTION_RESTART_HOLD_CLEAR_OPERATION,
  ACTION_RESTART_HOLD_READ_OPERATION,
  ACTION_RESTART_HOLD_SET_OPERATION,
} from '@stendar/control/actions/operations';
import { ACTION_CANCEL_OPERATION } from '@stendar/control/actions';

export type ActionsCommand =
  | {
      readonly kind: 'actions-list';
      readonly states: readonly string[] | undefined;
      readonly limit: number | undefined;
      readonly cursor: string | undefined;
    }
  | { readonly kind: 'actions-show'; readonly actionId: string }
  | { readonly kind: 'actions-cancel'; readonly actionId: string }
  | { readonly kind: 'restart-hold-show' }
  | { readonly kind: 'restart-hold-set'; readonly held: boolean };

const actionsCommandKinds: ReadonlySet<string> = new Set<ActionsCommand['kind']>([
  'actions-list',
  'actions-show',
  'actions-cancel',
  'restart-hold-show',
  'restart-hold-set',
]);

export const isActionsCommand = (command: { readonly kind: string }): command is ActionsCommand =>
  actionsCommandKinds.has(command.kind);

const actionsSuccessKinds: ReadonlySet<string> = new Set([
  'listed',
  'visible',
  'stopped',
  'requested',
  'already_open',
  'hold',
  'set',
  'cleared',
]);

export const registerActionsCommands = (
  program: Command,
  bind: CuratedBinder<ActionsCommand>,
): void => {
  const actions = program.command('actions').description('List, show, and cancel actions');
  bind(
    actions
      .command('list')
      .option('--state <state...>')
      .option('--limit <n>')
      .option('--cursor <cursor>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'actions-list',
          states: Array.isArray(source.state)
            ? source.state.filter((entry): entry is string => typeof entry === 'string')
            : undefined,
          limit: listLimit(source.limit),
          cursor: text(source.cursor),
        },
        secretFd: secretFd(options),
      };
    },
  );
  bind(actions.command('show <actionId>').option('--secret-fd <fd>'), (actionId, options) => ({
    command: { kind: 'actions-show', actionId: text(actionId) ?? '' },
    secretFd: secretFd(options),
  }));
  bind(actions.command('cancel <actionId>').option('--secret-fd <fd>'), (actionId, options) => ({
    command: { kind: 'actions-cancel', actionId: text(actionId) ?? '' },
    secretFd: secretFd(options),
  }));
  const restartHold = program.command('restart-hold').description('Read and set the restart hold');
  bind(restartHold.command('show').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'restart-hold-show' },
    secretFd: secretFd(options),
  }));
  bind(
    restartHold.command('set').option('--on').option('--off').option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      const on = source.on === true;
      const off = source.off === true;
      if (on === off) throw new Error('Choose exactly one of --on or --off.');
      return {
        command: { kind: 'restart-hold-set', held: on },
        secretFd: secretFd(options),
      };
    },
  );
};

const setRestartHold = (
  held: boolean,
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const read = yield* changeState(
      connection,
      succeededOrReported,
      ACTION_RESTART_HOLD_READ_OPERATION,
      {},
    );
    const current = record(read);
    if (current === undefined || containsSecretField(read)) return malformed(runtime);
    if (current.kind !== 'hold') {
      output(runtime, read);
      return resultExitCode(read, actionsSuccessKinds);
    }
    const expectedVersion = integer(current.version);
    if (expectedVersion === undefined) return malformed(runtime);
    return yield* simple(
      runtime,
      connection,
      held ? ACTION_RESTART_HOLD_SET_OPERATION : ACTION_RESTART_HOLD_CLEAR_OPERATION,
      { expectedVersion },
      actionsSuccessKinds,
    );
  });

export const runActionsCommand = (
  command: ActionsCommand,
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'actions-list':
      return simple(
        runtime,
        connection,
        ACTION_LIST_OPERATION,
        {
          ...(command.states === undefined ? {} : { states: command.states }),
          ...(command.limit === undefined ? {} : { limit: command.limit }),
          ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
        },
        actionsSuccessKinds,
      );
    case 'actions-show':
      return simple(
        runtime,
        connection,
        ACTION_READ_OPERATION,
        { actionId: command.actionId },
        actionsSuccessKinds,
      );
    case 'actions-cancel': {
      const identity = durableIdentity('action-cancel');
      return simple(
        runtime,
        connection,
        ACTION_CANCEL_OPERATION,
        { ...identity, actionId: command.actionId },
        actionsSuccessKinds,
        identity,
      );
    }
    case 'restart-hold-show':
      return simple(
        runtime,
        connection,
        ACTION_RESTART_HOLD_READ_OPERATION,
        {},
        actionsSuccessKinds,
      );
    case 'restart-hold-set':
      return setRestartHold(command.held, runtime, connection);
  }
};
