import type { Command } from 'commander';
import {
  ownerAssociationCreateContract,
  ownerAssociationRestrictContract,
  ownerAssociationRevokeContract,
  ownerAssociationsListContract,
} from '@stendar/control/identity/owner/operations';
import { Effect } from 'effect';
import {
  changeState,
  containsSecretField,
  contractExitCode,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedRuntime,
  integer,
  malformed,
  output,
  record,
  secretFd,
  simple,
  succeededOrReported,
  text,
} from './curated-support.js';

export type OwnerAssociationsCommand =
  | { readonly kind: 'owner-associations-list'; readonly cursor: string | undefined }
  | {
      readonly kind: 'owner-associations-add';
      readonly credentialId: string;
      readonly scopes: readonly string[];
      readonly expiresAt: string;
    }
  | {
      readonly kind: 'owner-associations-restrict';
      readonly associationId: string;
      readonly scopes?: readonly string[];
      readonly expiresAt?: string;
    }
  | { readonly kind: 'owner-associations-revoke'; readonly associationId: string };

const commandKinds: ReadonlySet<string> = new Set<OwnerAssociationsCommand['kind']>([
  'owner-associations-list',
  'owner-associations-add',
  'owner-associations-restrict',
  'owner-associations-revoke',
]);

export const isOwnerAssociationsCommand = (command: {
  readonly kind: string;
}): command is OwnerAssociationsCommand => commandKinds.has(command.kind);

const scopesFrom = (value: unknown): readonly string[] | undefined => {
  const listed = text(value);
  if (listed === undefined) return undefined;
  const scopes = listed
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
  if (scopes.length === 0)
    throw new Error('--scopes lists one or more scopes, separated by commas.');
  return scopes;
};

const expiryFrom = (value: unknown): string | undefined => {
  const given = text(value);
  if (given === undefined) return undefined;
  if (Number.isNaN(Date.parse(given)) || !/(?:Z|[+-]\d{2}:\d{2})$/u.test(given)) {
    throw new Error('--expires is a date and time with its offset, such as 2027-01-31T17:00:00Z.');
  }
  return given;
};

export const registerOwnerAssociationsCommands = (
  owner: Command,
  bind: CuratedBinder<OwnerAssociationsCommand>,
): void => {
  const associations = owner
    .command('associations')
    .description(
      "Let an agent credential read the owner's view of audit records and actions, within scopes and until an expiry",
    );
  bind(
    associations
      .command('list')
      .description(
        'List your associations, oldest first, a page at a time. Pass the nextCursor that a page shows to --cursor for the next page.',
      )
      .option('--cursor <cursor>')
      .option('--secret-fd <fd>'),
    (options) => ({
      command: {
        kind: 'owner-associations-list',
        cursor: text((record(options) ?? {}).cursor),
      },
      secretFd: secretFd(options),
    }),
  );
  bind(
    associations
      .command('add')
      .description(
        'Associate an agent credential with you, the owner. Needs a login from the last two minutes.',
      )
      .requiredOption('--credential <id>')
      .requiredOption('--scopes <scopes>')
      .requiredOption('--expires <time>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      const scopes = scopesFrom(source.scopes);
      const expiresAt = expiryFrom(source.expires);
      if (scopes === undefined || expiresAt === undefined) {
        throw new Error('Give --credential, --scopes and --expires.');
      }
      return {
        command: {
          kind: 'owner-associations-add',
          credentialId: text(source.credential) ?? '',
          scopes,
          expiresAt,
        },
        secretFd: secretFd(options),
      };
    },
  );
  bind(
    associations
      .command('restrict')
      .description('Narrow an association to fewer scopes or an earlier expiry')
      .requiredOption('--association <id>')
      .option('--scopes <scopes>')
      .option('--expires <time>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      const scopes = scopesFrom(source.scopes);
      const expiresAt = expiryFrom(source.expires);
      if (scopes === undefined && expiresAt === undefined) {
        throw new Error('Give --scopes, --expires or both.');
      }
      return {
        command: {
          kind: 'owner-associations-restrict',
          associationId: text(source.association) ?? '',
          ...(scopes === undefined ? {} : { scopes }),
          ...(expiresAt === undefined ? {} : { expiresAt }),
        },
        secretFd: secretFd(options),
      };
    },
  );
  bind(
    associations
      .command('revoke')
      .description('Revoke an association for good')
      .requiredOption('--association <id>')
      .option('--secret-fd <fd>'),
    (options) => ({
      command: {
        kind: 'owner-associations-revoke',
        associationId: text((record(options) ?? {}).association) ?? '',
      },
      secretFd: secretFd(options),
    }),
  );
};

const changeListed = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
  associationId: string,
  change: (expectedVersion: number) => Effect.Effect<number, unknown>,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const listed = yield* changeState(
      connection,
      succeededOrReported,
      ownerAssociationsListContract.operationId,
      { associationId },
    );
    const current = record(listed);
    if (current === undefined || containsSecretField(listed)) return malformed(runtime);
    if (current.kind !== 'listed') {
      output(runtime, listed);
      return contractExitCode(ownerAssociationsListContract, listed);
    }
    if (!Array.isArray(current.associations)) return malformed(runtime);
    const association = current.associations
      .map((entry) => record(entry))
      .find((entry) => entry?.associationId === associationId);
    if (association === undefined) {
      output(runtime, { kind: 'rejected', reason: 'unknown' });
      return contractExitCode(ownerAssociationRevokeContract, {
        kind: 'rejected',
        reason: 'unknown',
      });
    }
    const expectedVersion = integer(association.version);
    if (expectedVersion === undefined) return malformed(runtime);
    return yield* change(expectedVersion);
  });

export const runOwnerAssociationsCommand = (
  command: OwnerAssociationsCommand,
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'owner-associations-list':
      return simple(
        runtime,
        connection,
        ownerAssociationsListContract,
        command.cursor === undefined ? {} : { cursor: command.cursor },
      );
    case 'owner-associations-add':
      return simple(runtime, connection, ownerAssociationCreateContract, {
        credentialId: command.credentialId,
        scopes: command.scopes,
        expiresAt: command.expiresAt,
      });
    case 'owner-associations-restrict':
      return changeListed(runtime, connection, command.associationId, (expectedVersion) =>
        simple(runtime, connection, ownerAssociationRestrictContract, {
          associationId: command.associationId,
          expectedVersion,
          ...(command.scopes === undefined ? {} : { scopes: command.scopes }),
          ...(command.expiresAt === undefined ? {} : { expiresAt: command.expiresAt }),
        }),
      );
    case 'owner-associations-revoke':
      return changeListed(runtime, connection, command.associationId, (expectedVersion) =>
        simple(runtime, connection, ownerAssociationRevokeContract, {
          associationId: command.associationId,
          expectedVersion,
        }),
      );
  }
};
