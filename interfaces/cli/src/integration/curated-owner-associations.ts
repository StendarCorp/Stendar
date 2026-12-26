import type { Command } from 'commander';
import {
  ownerAssociationCreateContract,
  ownerAssociationOfferCreateContract,
  ownerAssociationOfferPreviewContract,
  ownerAssociationOfferReadContract,
  ownerAssociationOffersListContract,
  ownerAssociationOfferWithdrawContract,
  ownerAssociationRestrictContract,
  ownerAssociationRevokeContract,
  ownerAssociationsListContract,
  ownerConfirmationConfirmContract,
  ownerConfirmationDeclineContract,
  ownerConfirmationsListContract,
  confirmedChangeOutcome,
  type OwnerConfirmationView,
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
import {
  associationOfferTerms,
  noExpiryPhrase,
  offerPrompt,
  noExpiryPrompt,
  sameComputerDisclosure,
} from './association-offer-terms.js';
import { integrationExitCodes } from './execute.js';
import { pagedTerms } from './paged-terms.js';
import {
  confirmationPhrase,
  confirmTerms,
  reportDeclined,
  stopPagingAnswer,
  type ShownTerms,
  type TermsConfirmationRuntime,
} from './terms-confirmation.js';
import { escaped, joined, literal, token, type TermsText } from './terminal-terms.js';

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
  | { readonly kind: 'owner-associations-revoke'; readonly associationId: string }
  | {
      readonly kind: 'owner-associations-offer';
      readonly credentialId: string;
      readonly expiry:
        | { readonly kind: 'at'; readonly expiresAt: string }
        | { readonly kind: 'never' };
    }
  | {
      readonly kind: 'owner-associations-offers-list';
      readonly credentialId: string | undefined;
      readonly after?: { readonly createdAt: string; readonly offerId: string };
    }
  | { readonly kind: 'owner-associations-offer-show'; readonly offerId: string }
  | { readonly kind: 'owner-associations-offer-withdraw'; readonly offerId: string }
  | {
      readonly kind: 'owner-confirmations-list';
      readonly after?: { readonly createdAt: string; readonly confirmationId: string };
    }
  | { readonly kind: 'owner-confirmations-show'; readonly confirmationId: string }
  | { readonly kind: 'owner-confirmations-confirm'; readonly confirmationId: string }
  | { readonly kind: 'owner-confirmations-decline'; readonly confirmationId: string };

const DEFAULT_UNRESTRICTED_ASSOCIATION_DAYS = 30;

const commandKinds: ReadonlySet<string> = new Set<OwnerAssociationsCommand['kind']>([
  'owner-associations-list',
  'owner-associations-add',
  'owner-associations-restrict',
  'owner-associations-revoke',
  'owner-associations-offer',
  'owner-associations-offers-list',
  'owner-associations-offer-show',
  'owner-associations-offer-withdraw',
  'owner-confirmations-list',
  'owner-confirmations-show',
  'owner-confirmations-confirm',
  'owner-confirmations-decline',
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
        `Associate an agent credential with you, the owner. Needs a login from the last two minutes. With --unrestricted, the agent may read your owner view in every operation its own scopes reach: you read each one and type ${confirmationPhrase}, it ends after ${String(DEFAULT_UNRESTRICTED_ASSOCIATION_DAYS)} days unless you give --expires or --no-expiry, and it takes effect only when the agent accepts it within ten minutes.`,
      )
      .requiredOption('--credential <id>')
      .option('--scopes <scopes>')
      .option('--expires <time>')
      .option('--unrestricted')
      .option('--no-expiry')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      const scopes = scopesFrom(source.scopes);
      const expiresAt = expiryFrom(source.expires);
      if (source.unrestricted === true) {
        if (scopes !== undefined) {
          throw new Error(
            '--unrestricted takes no --scopes. Leave out --unrestricted to give scopes.',
          );
        }
        if (source.expiry === false && expiresAt !== undefined) {
          throw new Error('Give --expires or --no-expiry, not both.');
        }
        return {
          command: {
            kind: 'owner-associations-offer',
            credentialId: text(source.credential) ?? '',
            expiry:
              source.expiry === false
                ? { kind: 'never' }
                : {
                    kind: 'at',
                    expiresAt:
                      expiresAt ??
                      new Date(
                        Date.now() + DEFAULT_UNRESTRICTED_ASSOCIATION_DAYS * 86_400_000,
                      ).toISOString(),
                  },
          },
          secretFd: secretFd(options),
        };
      }
      if (source.expiry === false) throw new Error('--no-expiry needs --unrestricted.');
      if (scopes === undefined || expiresAt === undefined) {
        throw new Error('Give --credential, --scopes and --expires, or --unrestricted.');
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
  const offers = associations
    .command('offers')
    .description('Find, read or withdraw an unrestricted association you offered to an agent');
  bind(
    offers
      .command('list')
      .description(
        'List your offers that still wait for the credential to accept them, newest first, a page at a time, optionally for one credential. Pass the nextAfter position a page ends at to read the next page.',
      )
      .option('--credential <id>')
      .option('--after-created-at <time>')
      .option('--after-offer <id>')
      .option('--secret-fd <fd>'),
    (options) => {
      const given = record(options) ?? {};
      const createdAt = text(given.afterCreatedAt);
      const offerId = text(given.afterOffer);
      return {
        command: {
          kind: 'owner-associations-offers-list',
          credentialId: text(given.credential),
          ...(createdAt === undefined && offerId === undefined
            ? {}
            : { after: { createdAt: createdAt ?? '', offerId: offerId ?? '' } }),
        },
        secretFd: secretFd(options),
      };
    },
  );
  bind(
    offers
      .command('show')
      .description('Show an offer, its terms and where it stands')
      .requiredOption('--offer <id>')
      .option('--secret-fd <fd>'),
    (options) => ({
      command: {
        kind: 'owner-associations-offer-show',
        offerId: text((record(options) ?? {}).offer) ?? '',
      },
      secretFd: secretFd(options),
    }),
  );
  bind(
    offers
      .command('withdraw')
      .description('Withdraw an offer before the agent accepts it')
      .requiredOption('--offer <id>')
      .option('--secret-fd <fd>'),
    (options) => ({
      command: {
        kind: 'owner-associations-offer-withdraw',
        offerId: text((record(options) ?? {}).offer) ?? '',
      },
      secretFd: secretFd(options),
    }),
  );
  const confirmations = owner
    .command('confirmations')
    .description(
      'Answer what a linked credential asked you to confirm: a change that would give a credential more authority, or one whose effect cannot be judged, such as lifting an emergency stop',
    );
  bind(
    confirmations
      .command('list')
      .description(
        'List the asks from your linked credentials that wait for your answer, newest first, a page at a time. Pass the nextAfter position a page ends at to read the next page.',
      )
      .option('--after-created-at <time>')
      .option('--after-confirmation <id>')
      .option('--secret-fd <fd>'),
    (options) => {
      const given = record(options) ?? {};
      const createdAt = text(given.afterCreatedAt);
      const confirmationId = text(given.afterConfirmation);
      return {
        command: {
          kind: 'owner-confirmations-list',
          ...(createdAt === undefined && confirmationId === undefined
            ? {}
            : { after: { createdAt: createdAt ?? '', confirmationId: confirmationId ?? '' } }),
        },
        secretFd: secretFd(options),
      };
    },
  );
  bind(
    confirmations
      .command('show')
      .description(
        'Show one ask from a linked credential and its state: pending, confirmed, declined, expired, withdrawn, or outdated when what it was judged on has changed',
      )
      .requiredOption('--confirmation <id>')
      .option('--secret-fd <fd>'),
    (options) => ({
      command: {
        kind: 'owner-confirmations-show',
        confirmationId: text((record(options) ?? {}).confirmation) ?? '',
      },
      secretFd: secretFd(options),
    }),
  );
  bind(
    confirmations
      .command('confirm')
      .description(
        `Read a waiting ask and type ${confirmationPhrase} to run exactly what it asks as your own decision. Needs a terminal.`,
      )
      .requiredOption('--confirmation <id>')
      .option('--secret-fd <fd>'),
    (options) => ({
      command: {
        kind: 'owner-confirmations-confirm',
        confirmationId: text((record(options) ?? {}).confirmation) ?? '',
      },
      secretFd: secretFd(options),
    }),
  );
  bind(
    confirmations
      .command('decline')
      .description('Decline a waiting ask, so that nothing it asked for changes')
      .requiredOption('--confirmation <id>')
      .option('--secret-fd <fd>'),
    (options) => ({
      command: {
        kind: 'owner-confirmations-decline',
        confirmationId: text((record(options) ?? {}).confirmation) ?? '',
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

const offerAssociation = (
  command: Extract<OwnerAssociationsCommand, { readonly kind: 'owner-associations-offer' }>,
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const expiresAt = command.expiry.kind === 'at' ? command.expiry.expiresAt : null;
    const previewed = yield* changeState(
      connection,
      succeededOrReported,
      ownerAssociationOfferPreviewContract.operationId,
      { credentialId: command.credentialId, expiresAt },
    );
    const preview = record(previewed);
    if (preview === undefined || containsSecretField(previewed)) return malformed(runtime);
    if (preview.kind !== 'previewed') {
      output(runtime, previewed);
      return contractExitCode(ownerAssociationOfferPreviewContract, previewed);
    }
    const answer = ownerAssociationOfferPreviewContract.output.safeParse(previewed);
    if (!answer.success || answer.data.kind !== 'previewed') return malformed(runtime);
    const { terms, termsDigest } = answer.data;
    const notDone = 'No association was offered.';
    if (command.expiry.kind === 'never') {
      const neverEnds = yield* confirmTerms(runtime, {
        kind: 'one-screen',
        terms: [],
        disclosures: [],
        prompt: noExpiryPrompt,
        phrase: noExpiryPhrase,
      });
      if (neverEnds !== 'confirmed') {
        return reportDeclined(runtime, {
          result: { kind: 'not-offered', credentialId: command.credentialId },
          notDone,
          confirmation: neverEnds,
          phrase: noExpiryPhrase,
        });
      }
    }
    const confirmed = yield* confirmTerms(runtime, {
      ...associationOfferTerms(terms),
      disclosures: [sameComputerDisclosure],
      prompt: offerPrompt,
      phrase: confirmationPhrase,
    });
    if (confirmed !== 'confirmed') {
      return reportDeclined(runtime, {
        result: { kind: 'not-offered', credentialId: command.credentialId },
        notDone,
        confirmation: confirmed,
        phrase: confirmationPhrase,
      });
    }
    const offered = yield* changeState(
      connection,
      succeededOrReported,
      ownerAssociationOfferCreateContract.operationId,
      {
        credentialId: command.credentialId,
        expiresAt,
        termsDigest,
        confirmation: 'same-computer',
      },
    );
    const created = record(offered);
    if (created === undefined || containsSecretField(offered)) return malformed(runtime);
    output(runtime, offered);
    if (created.kind === 'offered') {
      runtime.afterOutput(
        'The agent has ten minutes to accept this offer with the stendar_owner_association_accept tool, quoting the offerId and termsDigest above. Until then it has no owner access.\n',
      );
    }
    return contractExitCode(ownerAssociationOfferCreateContract, offered);
  });

export const ownerConfirmationPrompt = literal(
  `Run this as your own decision? Type ${confirmationPhrase} to continue: `,
);

const nextAskPagePrompt = literal(
  `Press Enter to see more of the ask, or type ${stopPagingAnswer} to stop: `,
);

const inputRows = (inputJson: string): readonly TermsText[] => {
  const parsed: unknown = JSON.parse(inputJson);
  const fields = record(parsed) ?? {};
  return Object.entries(fields).map(([name, value]) =>
    joined(literal('  '), token(name), literal(': '), escaped(JSON.stringify(value))),
  );
};

const valueRows = (value: unknown): readonly TermsText[] => {
  if (Array.isArray(value)) {
    return value.length === 0
      ? [literal('  (none)')]
      : value.map((item) => joined(literal('  '), escaped(JSON.stringify(item))));
  }
  const fields = record(value);
  return fields === undefined
    ? [joined(literal('  '), escaped(JSON.stringify(value)))]
    : Object.entries(fields).map(([name, item]) =>
        joined(literal('  '), token(name), literal(': '), escaped(JSON.stringify(item))),
      );
};

const factRows = (judgedFactJson: string | null): readonly TermsText[] => {
  if (judgedFactJson === null) {
    return [
      literal(
        '  No state was recorded for this ask, so it cannot run. The linked credential has to ask again.',
      ),
    ];
  }
  const judged = record(JSON.parse(judgedFactJson));
  if (judged?.kind === 'read') return valueRows(judged.value);
  return [literal("  The current value couldn't be read.")];
};

const confirmRejectionText = (reason: string): string | undefined => {
  switch (reason) {
    case 'state-changed':
      return 'Nothing changed: what the ask was judged on has changed since it was made, so the ask ended. The linked credential has to ask again.\n';
    case 'stored-record-unreadable':
      return "Nothing changed and the ask still waits: a stored record the change has to read can't be read. Changing that setting again yourself fails the same way.\n";
    case 'not-answered':
      return 'Nothing changed and the ask still waits for your answer: the change could not run this time.\n';
    default:
      return undefined;
  }
};

const askRows = (ask: OwnerConfirmationView): readonly TermsText[] => [
  literal('A linked credential asks you to confirm'),
  joined(literal('Operation: '), token(ask.operationId)),
  joined(literal('Principal: '), token(ask.agentId)),
  joined(literal('Linked credential: '), token(ask.credentialId)),
  joined(literal('The ask ends at: '), escaped(ask.expiresAt)),
  literal('It runs exactly this input as your own decision:'),
  ...inputRows(ask.inputJson),
  literal('It was judged on this state, and it runs only if the state is still the same:'),
  ...factRows(ask.judgedFactJson),
  literal('Nothing changes unless you confirm.'),
];

export const ownerAskTerms = (ask: OwnerConfirmationView): ShownTerms =>
  pagedTerms(askRows(ask), {
    next: nextAskPagePrompt,
    lastEcho: `${ownerConfirmationPrompt}${confirmationPhrase}`,
  });

const confirmWaitingAsk = (
  command: Extract<OwnerAssociationsCommand, { readonly kind: 'owner-confirmations-confirm' }>,
  runtime: TermsConfirmationRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const listed = yield* changeState(
      connection,
      succeededOrReported,
      ownerConfirmationsListContract.operationId,
      { confirmationId: command.confirmationId },
    );
    const list = record(listed);
    if (list === undefined || containsSecretField(listed)) return malformed(runtime);
    if (list.kind !== 'listed') {
      output(runtime, listed);
      return contractExitCode(ownerConfirmationsListContract, listed);
    }
    const answer = ownerConfirmationsListContract.output.safeParse(listed);
    if (!answer.success || answer.data.kind !== 'listed') return malformed(runtime);
    const ask = answer.data.confirmations.find(
      (found) => found.confirmationId === command.confirmationId,
    );
    if (ask === undefined || ask.state !== 'pending') {
      output(runtime, {
        kind: 'not-waiting',
        confirmationId: command.confirmationId,
        state: ask?.state ?? 'unknown',
      });
      runtime.afterOutput(
        ask === undefined
          ? 'No ask with this ID is yours to answer. See the asks that wait with: stendar owner confirmations list.\n'
          : `This ask is ${ask.state}, so it no longer waits for your answer.\n`,
      );
      return 2;
    }
    const confirmed = yield* confirmTerms(runtime, {
      ...ownerAskTerms(ask),
      disclosures: [],
      prompt: ownerConfirmationPrompt,
      phrase: confirmationPhrase,
    });
    if (confirmed !== 'confirmed') {
      return reportDeclined(runtime, {
        result: { kind: 'not-confirmed', confirmationId: ask.confirmationId },
        notDone: 'Nothing was confirmed, and the ask still waits.',
        confirmation: confirmed,
        phrase: confirmationPhrase,
      });
    }
    const answered = yield* changeState(
      connection,
      succeededOrReported,
      ownerConfirmationConfirmContract.operationId,
      { confirmationId: ask.confirmationId, inputDigest: ask.inputDigest },
    );
    if (record(answered) === undefined || containsSecretField(answered)) return malformed(runtime);
    output(runtime, answered);
    const parsed = ownerConfirmationConfirmContract.output.safeParse(answered);
    if (!parsed.success) return contractExitCode(ownerConfirmationConfirmContract, answered);
    const result = parsed.data;
    if (result.kind === 'not-applied') {
      if (confirmedChangeOutcome(result.invocation) === 'unknown') {
        runtime.afterOutput(
          'The ask closed, but whether the change was made is unknown. Check its current state before asking again.\n',
        );
        return integrationExitCodes.outcomeUnknown;
      }
      runtime.afterOutput(
        'Nothing changed: the change itself was refused. The linked credential has to ask again.\n',
      );
      return integrationExitCodes.rejection;
    }
    if (result.kind === 'rejected') {
      const explained = confirmRejectionText(result.reason);
      if (explained !== undefined) runtime.afterOutput(explained);
    }
    return contractExitCode(ownerConfirmationConfirmContract, answered);
  });

export const runOwnerAssociationsCommand = (
  command: OwnerAssociationsCommand,
  runtime: TermsConfirmationRuntime,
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
    case 'owner-associations-offer':
      return offerAssociation(command, runtime, connection);
    case 'owner-associations-offers-list':
      return simple(runtime, connection, ownerAssociationOffersListContract, {
        ...(command.credentialId === undefined ? {} : { credentialId: command.credentialId }),
        ...(command.after === undefined ? {} : { after: command.after }),
      });
    case 'owner-associations-offer-show':
      return simple(runtime, connection, ownerAssociationOfferReadContract, {
        offerId: command.offerId,
      });
    case 'owner-associations-offer-withdraw':
      return simple(runtime, connection, ownerAssociationOfferWithdrawContract, {
        offerId: command.offerId,
      });
    case 'owner-confirmations-list':
      return simple(
        runtime,
        connection,
        ownerConfirmationsListContract,
        command.after === undefined ? {} : { after: command.after },
      );
    case 'owner-confirmations-show':
      return simple(runtime, connection, ownerConfirmationsListContract, {
        confirmationId: command.confirmationId,
      });
    case 'owner-confirmations-confirm':
      return confirmWaitingAsk(command, runtime, connection);
    case 'owner-confirmations-decline':
      return simple(runtime, connection, ownerConfirmationDeclineContract, {
        confirmationId: command.confirmationId,
      });
  }
};
