import type { Command } from 'commander';
import { Effect } from 'effect';
import {
  changeState,
  containsSecretField,
  createAndAcceptControlChange,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedPresentation,
  type CuratedRuntime,
  type ControlChangeConfirmation,
  documentFromFile,
  integer,
  listLimit,
  malformed,
  output,
  record,
  type RecordValue,
  reportControlChangeAcceptance,
  resultExitCode,
  secretFd,
  simple,
  succeededOrReported,
  text,
} from './curated-support.js';
import {
  confirmedNoLimitFields,
  noLimitConfirmations,
  type NoLimitField,
} from './no-limit-confirmation.js';
import {
  permissionInterruptRefusal,
  requireStandingAuthorizationLimits,
  requireStandingAuthorizationDocument,
  standingAuthorizationPermissionInterrupt,
  withDefaultExpiry,
  type PermissionInterruptRefusal,
  type PermissionInterruptTerminal,
  type StandingDocument,
} from './standing-authorization-interrupt.js';
import { literal, type TermsText } from './terminal-terms.js';

export type StandingAuthorizationsCommand =
  | {
      readonly kind: 'standing-authorizations-list';
      readonly limit: number | undefined;
      readonly cursor: string | undefined;
    }
  | {
      readonly kind: 'standing-authorizations-request';
      readonly document: RecordValue;
      readonly standing: StandingDocument;
      readonly expiryFilled: boolean;
      readonly confirmedNoLimit: ReadonlySet<NoLimitField>;
    }
  | { readonly kind: 'standing-authorizations-revoke'; readonly id: string };

const standingAuthorizationsCommandKinds: ReadonlySet<string> = new Set<
  StandingAuthorizationsCommand['kind']
>([
  'standing-authorizations-list',
  'standing-authorizations-request',
  'standing-authorizations-revoke',
]);

const standingAuthorizationsSuccessKinds: ReadonlySet<string> = new Set([
  'listed',
  'revoked',
  'already_revoked',
]);

export type StandingAuthorizationsRuntime = CuratedRuntime &
  CuratedPresentation & {
    readonly input?: PermissionInterruptTerminal;
  };

export const refusedByInterrupt = (
  runtime: CuratedRuntime,
  outcome: PermissionInterruptRefusal,
): number => {
  const refusal = permissionInterruptRefusal(outcome);
  runtime.stderr.write(`${refusal.message}\n`);
  output(runtime, { kind: 'command-failed', code: refusal.code });
  return 2;
};

export const standingRequestCommand = (
  filled: { readonly document: RecordValue; readonly expiryFilled: boolean },
  confirmedNoLimit: ReadonlySet<NoLimitField>,
): Extract<
  StandingAuthorizationsCommand,
  { readonly kind: 'standing-authorizations-request' }
> => ({
  kind: 'standing-authorizations-request',
  document: filled.document,
  standing: requireStandingAuthorizationDocument(filled.document),
  expiryFilled: filled.expiryFilled,
  confirmedNoLimit,
});

export const isStandingAuthorizationsCommand = (command: {
  readonly kind: string;
}): command is StandingAuthorizationsCommand =>
  standingAuthorizationsCommandKinds.has(command.kind);

export const registerStandingAuthorizationsCommands = (
  program: Command,
  bind: CuratedBinder<StandingAuthorizationsCommand>,
): void => {
  const standingAuthorizations = program
    .command('standing-authorizations')
    .description('Request, list, and revoke standing authorizations');
  bind(
    standingAuthorizations
      .command('list')
      .option('--limit <n>')
      .option('--cursor <cursor>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'standing-authorizations-list',
          limit: listLimit(source.limit),
          cursor: text(source.cursor),
        },
        secretFd: secretFd(options),
      };
    },
  );
  bind(
    standingAuthorizations
      .command('request')
      .requiredOption('--file <path>')
      .option(noLimitConfirmations.perActionNotional.flag)
      .option(noLimitConfirmations.rollingNotional.flag)
      .option(noLimitConfirmations.rollingCount.flag)
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: standingRequestCommand(
          withDefaultExpiry(
            requireStandingAuthorizationLimits(documentFromFile(source.file)),
            Date.now(),
          ),
          confirmedNoLimitFields(source),
        ),
        secretFd: secretFd(options),
      };
    },
  );
  bind(standingAuthorizations.command('revoke <id>').option('--secret-fd <fd>'), (id, options) => ({
    command: { kind: 'standing-authorizations-revoke', id: text(id) ?? '' },
    secretFd: secretFd(options),
  }));
};

const confirmStandingAuthorizationCreation =
  (
    command: Extract<
      StandingAuthorizationsCommand,
      { readonly kind: 'standing-authorizations-request' }
    >,
    runtime: StandingAuthorizationsRuntime,
  ) =>
  (notices: readonly TermsText[]): Effect.Effect<ControlChangeConfirmation, unknown> =>
    Effect.map(
      standingAuthorizationPermissionInterrupt({
        document: command.standing,
        expiryFilled: command.expiryFilled,
        stderr: runtime.stderr,
        terminal: runtime.input,
        confirmedNoLimit: command.confirmedNoLimit,
        question: literal('Create this standing authorization?'),
        notices,
      }),
      (interrupted): ControlChangeConfirmation =>
        interrupted.kind === 'confirmed' || interrupted.kind === 'shown-without-terminal'
          ? { kind: 'confirmed' }
          : { kind: 'refused', exitCode: refusedByInterrupt(runtime, interrupted) },
    );

const requestStandingAuthorization = (
  command: Extract<
    StandingAuthorizationsCommand,
    { readonly kind: 'standing-authorizations-request' }
  >,
  runtime: StandingAuthorizationsRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const acceptance = yield* createAndAcceptControlChange(connection, {
      proposal: { kind: 'create_standing_authorization', document: command.document },
      keyPrefix: 'standing-authorization',
      confirmBeforeCreate: confirmStandingAuthorizationCreation(command, runtime),
    });
    return reportControlChangeAcceptance(runtime, acceptance, {
      subject: 'Standing authorization',
      pendingKind: 'standing-authorization-pending',
      decided: (requestId) => ({ kind: 'standing-authorization-created', requestId }),
    });
  });

const STANDING_AUTHORIZATION_LIST_OPERATION = 'authority.standing-authorization.list';
const revokeListPageLimit = 100;

type ListedGrant =
  | { readonly kind: 'found'; readonly grant: RecordValue }
  | { readonly kind: 'missing' }
  | { readonly kind: 'refused'; readonly result: unknown }
  | { readonly kind: 'malformed' };

const findListedGrant = (
  connection: CuratedConnection,
  id: string,
): Effect.Effect<ListedGrant, unknown> =>
  Effect.gen(function* () {
    const requestedCursors = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const page = yield* changeState(
        connection,
        succeededOrReported,
        STANDING_AUTHORIZATION_LIST_OPERATION,
        {
          limit: revokeListPageLimit,
          ...(cursor === undefined ? {} : { cursor }),
        },
      );
      const listed = record(page);
      if (listed === undefined || containsSecretField(page)) return { kind: 'malformed' };
      if (listed.kind !== 'listed') return { kind: 'refused', result: page };
      if (!Array.isArray(listed.grants)) return { kind: 'malformed' };
      const grant = listed.grants.map((entry) => record(entry)).find((entry) => entry?.id === id);
      if (grant !== undefined) return { kind: 'found', grant };
      if (listed.nextCursor === null) return { kind: 'missing' };
      const nextCursor = text(listed.nextCursor);
      if (nextCursor === undefined || requestedCursors.has(nextCursor)) {
        return { kind: 'malformed' };
      }
      requestedCursors.add(nextCursor);
      cursor = nextCursor;
    }
  });

const revokeStandingAuthorization = (
  command: Extract<
    StandingAuthorizationsCommand,
    { readonly kind: 'standing-authorizations-revoke' }
  >,
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const listed = yield* findListedGrant(connection, command.id);
    switch (listed.kind) {
      case 'malformed':
        return malformed(runtime);
      case 'refused':
        output(runtime, listed.result);
        return resultExitCode(listed.result, standingAuthorizationsSuccessKinds);
      case 'missing':
        output(runtime, { kind: 'unknown', id: command.id });
        return 2;
      case 'found':
        break;
    }
    const expectedVersion = integer(listed.grant.version);
    if (expectedVersion === undefined) return malformed(runtime);
    return yield* simple(
      runtime,
      connection,
      'authority.standing-authorization.revoke',
      { id: command.id, expectedVersion },
      standingAuthorizationsSuccessKinds,
    );
  });

export const runStandingAuthorizationsCommand = (
  command: StandingAuthorizationsCommand,
  runtime: StandingAuthorizationsRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'standing-authorizations-list':
      return simple(
        runtime,
        connection,
        STANDING_AUTHORIZATION_LIST_OPERATION,
        {
          ...(command.limit === undefined ? {} : { limit: command.limit }),
          ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
        },
        standingAuthorizationsSuccessKinds,
      );
    case 'standing-authorizations-request':
      return requestStandingAuthorization(command, runtime, connection);
    case 'standing-authorizations-revoke':
      return revokeStandingAuthorization(command, runtime, connection);
  }
};
