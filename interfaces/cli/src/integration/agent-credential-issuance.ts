import { MESSAGING_READ_SCOPE } from '@stendar/control/authority/messaging';
import { FORMATTED_CREDENTIAL_SECRET_PATTERN } from '@stendar/control/contracts';
import { posixWord } from '@stendar/control/contracts/shell-words';
import { holdsCardScope } from '@stendar/control/authority/proposals';
import {
  DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS,
  IDENTITY_CREDENTIALS_LIST_OPERATION,
  IDENTITY_CREDENTIAL_REVOKE_OPERATION,
  IDENTITY_PRINCIPALS_LIST_OPERATION,
} from '@stendar/control/identity';
import type { AgentCredentialFile, AgentCredentialName } from '@stendar/control/lifecycle';
import { exitingOnTermination } from '@stendar/control/resources/termination';
import { Effect } from 'effect';
import {
  changeState,
  createAndAcceptControlChange,
  type CuratedConnection,
  type CuratedOutput,
  durationMilliseconds,
  malformed,
  output,
  record,
  refused,
  reportingLostAnswersFor,
  revealIssuanceSecret,
  succeededOrReported,
  text,
} from './curated-support.js';
import { sameTermsDeclined } from './curated-same-terms.js';
import { readCardSettings, type CardSettings } from './agent-card-approvals.js';
import {
  bindingTo,
  listedCredentials,
  listedPrincipals,
  type AccountBinding,
  type ListedCredential,
} from './listed-credentials.js';
import { integrationExitCodes } from './execute.js';
import { localWork } from './local-work.js';
import {
  advising,
  InvocationOutcomeUnknown,
  lostAnswerOf,
  outcomeUnknownStatement,
  type KnownFacts,
  type LostAnswerAdvice,
} from './outcome-unknown.js';
import {
  setupLockPath,
  type CredentialStore,
  type DirectorySync,
  type PreviousFile,
  type UnreadableReason,
} from './credential-store.js';

export interface AgentIssuanceRuntime extends CuratedOutput {
  readonly connection: CuratedConnection;
  readonly now: () => number;
}

export const approveOnCardScope = 'actions:approve-on-card';

export const agentClientDefaultScopes: readonly string[] = Object.freeze([
  approveOnCardScope,
  'actions:cancel',
  'actions:propose',
  'actions:read',
  'audit:read',
  'audit:verify',
  'books:read',
  'connections:request',
  'exchange:plan',
  'standing-authorizations:read',
]);

export const agentClientScopes: readonly string[] = Object.freeze(
  [...agentClientDefaultScopes, MESSAGING_READ_SCOPE].sort(),
);

const dayMilliseconds = 86_400_000;

export const requestedScopes = (
  value: unknown,
  defaults: readonly string[] = agentClientDefaultScopes,
  allowed: readonly string[] = agentClientDefaultScopes,
): readonly string[] => {
  if (value === undefined) return defaults;
  const requested = new Set(
    Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : [],
  );
  if (requested.size === 0 || [...requested].some((scope) => !allowed.includes(scope))) {
    throw new Error(`--scope must name scopes from this set: ${allowed.join(', ')}.`);
  }
  return allowed.filter((scope) => requested.has(scope));
};

export const requestedLifetime = (value: unknown): number => {
  if (value === undefined) return DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS;
  const milliseconds = durationMilliseconds(text(value) ?? '');
  if (milliseconds === undefined || milliseconds > DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS) {
    throw new Error(
      `--expires-in must be a positive m, h, or d duration of at most ${DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS / dayMilliseconds}d.`,
    );
  }
  return milliseconds;
};

export type RevokeOutcome =
  | { readonly kind: 'revoked' | 'not-found' | 'revoke-failed' }
  | { readonly kind: 'revoke-unknown'; readonly unknown: InvocationOutcomeUnknown };

export const revoke = (
  connection: CuratedConnection,
  credentialId: string,
): Effect.Effect<RevokeOutcome> =>
  changeState(
    connection,
    {
      succeeded: (result: unknown) => {
        const revoked = record(result);
        if (revoked?.kind === 'revoked') return Effect.succeed<RevokeOutcome>({ kind: 'revoked' });
        return Effect.succeed<RevokeOutcome>({
          kind:
            revoked?.kind === 'rejected' && revoked.reason === 'missing'
              ? 'not-found'
              : 'revoke-failed',
        });
      },
      refused: () => Effect.succeed<RevokeOutcome>({ kind: 'revoke-failed' }),
      outcomeUnknown: (unknown) =>
        Effect.succeed<RevokeOutcome>({ kind: 'revoke-unknown', unknown }),
    },
    IDENTITY_CREDENTIAL_REVOKE_OPERATION,
    { credentialId },
  ).pipe(
    Effect.catch((cause) => {
      const unknown = lostAnswerOf(cause);
      return Effect.succeed<RevokeOutcome>(
        unknown === undefined ? { kind: 'revoke-failed' } : { kind: 'revoke-unknown', unknown },
      );
    }),
    advising({ advise: () => revokeAdvice(credentialId) }),
  );

const revokeAdvice = (credentialId: string): LostAnswerAdvice => ({
  kind: 'revoke-if-listed',
  credentialId,
});

export const revokeMayStillComplete = (
  revocation: Extract<RevokeOutcome, { readonly kind: 'revoke-unknown' }>,
  credentialId: string,
): string => outcomeUnknownStatement(revocation.unknown, { advice: revokeAdvice(credentialId) });

export const failure = (
  runtime: CuratedOutput,
  input: { readonly result: unknown; readonly message: string; readonly exitCode: number },
): number => {
  output(runtime, input.result);
  runtime.stderr.write(`${input.message}\n`);
  return input.exitCode;
};

const secretFor = (secret: string | undefined, credentialId: string): string | undefined =>
  secret !== undefined && FORMATTED_CREDENTIAL_SECRET_PATTERN.exec(secret)?.[1] === credentialId
    ? secret
    : undefined;

type PreviousCredential =
  | { readonly kind: 'none' }
  | { readonly kind: 'unreadable'; readonly reason: UnreadableReason }
  | {
      readonly kind: 'not-bound';
      readonly credentialId: string;
      readonly account: string;
      readonly binding: Exclude<AccountBinding, 'bound'>;
    }
  | (RevokeOutcome & { readonly credentialId: string });

export const listAgentCredentials = (
  connection: CuratedConnection,
): Effect.Effect<readonly ListedCredential[] | undefined, unknown> =>
  changeState(connection, succeededOrReported, IDENTITY_CREDENTIALS_LIST_OPERATION, {}).pipe(
    Effect.map(listedCredentials),
  );

export const credentialBoundTo = (
  connection: CuratedConnection,
  credentialId: string,
  osAccount: OsAccountBinding,
): Effect.Effect<AccountBinding> =>
  listAgentCredentials(connection).pipe(
    Effect.map((credentials) => bindingTo(credentials, credentialId, osAccount.uid)),
    Effect.orElseSucceed((): AccountBinding => 'list-unavailable'),
  );

const revokePrevious = (
  connection: CuratedConnection,
  input: {
    readonly fileCredentialId: string | undefined;
    readonly osAccount: OsAccountBinding | undefined;
    readonly credentials: readonly ListedCredential[] | undefined;
  },
): Effect.Effect<PreviousCredential> =>
  Effect.gen(function* () {
    const credentialId = input.fileCredentialId;
    if (credentialId === undefined) return { kind: 'none' } as const;
    if (input.osAccount !== undefined) {
      const binding = bindingTo(input.credentials, credentialId, input.osAccount.uid);
      if (binding !== 'bound') {
        return {
          kind: 'not-bound',
          credentialId,
          account: input.osAccount.name,
          binding,
        } as const;
      }
    }
    const revocation = yield* revoke(connection, credentialId);
    return { ...revocation, credentialId };
  });

export interface ReplacedCredential {
  readonly credentialId: string;
  readonly scopes: readonly string[] | undefined;
}

type ReplacedCredentials =
  | { readonly kind: 'unlisted' }
  | {
      readonly kind: 'listed';
      readonly credentials: readonly ReplacedCredential[];
      readonly cardSettings: CardSettings | undefined;
    };

type Revocation = RevokeOutcome & { readonly credentialId: string };

const agentPrincipalsNamed = (
  connection: CuratedConnection,
  name: string,
): Effect.Effect<ReadonlySet<string> | undefined> =>
  changeState(connection, succeededOrReported, IDENTITY_PRINCIPALS_LIST_OPERATION, {}).pipe(
    Effect.map((result) => {
      const principals = listedPrincipals(result);
      return principals === undefined
        ? undefined
        : new Set(
            principals
              .filter((principal) => principal.kind === 'agent' && principal.displayName === name)
              .map((principal) => principal.id),
          );
    }),
    Effect.orElseSucceed(() => undefined),
  );

const credentialsNamed = (
  connection: CuratedConnection,
  issuance: AgentIssuance,
  input: { readonly issued: string; readonly credentials: readonly ListedCredential[] },
): Effect.Effect<readonly ListedCredential[] | undefined> =>
  Effect.map(agentPrincipalsNamed(connection, issuance.name), (principals) =>
    principals === undefined
      ? undefined
      : input.credentials.filter(
          (credential) =>
            !credential.revoked &&
            credential.id !== input.issued &&
            credential.principalId !== undefined &&
            principals.has(credential.principalId) &&
            credential.osAccountUid === issuance.osAccount?.uid,
        ),
  );

const replacedByFile = (previous: PreviousCredential): previous is Revocation =>
  previous.kind === 'revoked' ||
  previous.kind === 'revoke-failed' ||
  previous.kind === 'revoke-unknown';

const replaceCredentials = (
  connection: CuratedConnection,
  issuance: AgentIssuance,
  input: { readonly previous: PreviousFile; readonly issued: string },
): Effect.Effect<
  Pick<IssuedAgentCredential, 'previousCredential' | 'replacedCredentials' | 'replaced'>
> =>
  Effect.gen(function* () {
    const { previous, issued } = input;
    const fileCredentialId =
      previous.kind === 'held' && previous.credentialId !== issued
        ? previous.credentialId
        : undefined;
    const credentials = yield* listAgentCredentials(connection).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const named =
      credentials === undefined
        ? undefined
        : yield* credentialsNamed(connection, issuance, { issued, credentials });
    const others = (named ?? []).filter((credential) => credential.id !== fileCredentialId);
    const cardSettings =
      holdsCardScope(issuance.scopes) && (fileCredentialId !== undefined || others.length > 0)
        ? yield* readCardSettings(connection, [
            ...(fileCredentialId === undefined ? [] : [fileCredentialId]),
            ...others.map((credential) => credential.id),
          ])
        : undefined;
    const fileRevocation: PreviousCredential =
      previous.kind === 'unreadable'
        ? previous
        : yield* revokePrevious(connection, {
            fileCredentialId,
            osAccount: issuance.osAccount,
            credentials,
          });
    const replacedCredentials = yield* Effect.forEach(others, (credential) =>
      Effect.map(
        revoke(connection, credential.id),
        (revocation): Revocation => ({ ...revocation, credentialId: credential.id }),
      ),
    );
    const scopesOf = (credentialId: string) =>
      credentials?.find((credential) => credential.id === credentialId)?.scopes;
    return {
      previousCredential: fileRevocation,
      replacedCredentials,
      replaced:
        named === undefined
          ? { kind: 'unlisted' }
          : {
              kind: 'listed',
              credentials: [
                ...(replacedByFile(fileRevocation)
                  ? [
                      {
                        credentialId: fileRevocation.credentialId,
                        scopes: scopesOf(fileRevocation.credentialId),
                      },
                    ]
                  : []),
                ...others.map((credential) => ({
                  credentialId: credential.id,
                  scopes: credential.scopes,
                })),
              ],
              cardSettings,
            },
    };
  });

const bindingReasons: Readonly<Record<Exclude<AccountBinding, 'bound'>, string>> = {
  'other-account': 'the daemon binds it to another account or to none',
  unlisted: 'the daemon does not list it',
  'list-unavailable': 'the daemon did not answer the credential list',
};

export const notBoundNotice = (
  path: string,
  credentialId: string,
  account: string,
  binding: Exclude<AccountBinding, 'bound'>,
): string =>
  `${path} named the credential ${credentialId}, which Stendar could not confirm is bound to the account ${account} (${bindingReasons[binding]}), so it did not revoke it. Check it with: stendar credential list, and revoke it with: stendar credential revoke ${posixWord(credentialId)} if no other agent uses it.`;

const previousCredentialNotice = (
  path: string,
  previous: PreviousCredential,
): string | undefined => {
  switch (previous.kind) {
    case 'unreadable':
      return `Stendar could not read a credential from what ${path} held before (${previous.reason}), so it could not revoke that credential. Find a credential you no longer use with: stendar credential list, and revoke it with: stendar credential revoke <credential id>`;
    case 'revoke-failed':
      return `The credential that ${path} held before could not be revoked. Revoke it with: stendar credential revoke ${posixWord(previous.credentialId)}`;
    case 'revoke-unknown':
      return `The credential that ${path} held before may not be revoked yet. ${revokeMayStillComplete(previous, previous.credentialId)}`;
    case 'not-bound':
      return notBoundNotice(path, previous.credentialId, previous.account, previous.binding);
    case 'none':
    case 'revoked':
    case 'not-found':
      return undefined;
  }
};

const replacedCredentialNotice = (name: string, revocation: Revocation): string | undefined => {
  switch (revocation.kind) {
    case 'revoke-failed':
      return `The credential ${revocation.credentialId}, which the daemon lists for ${name}, could not be revoked. Revoke it with: stendar credential revoke ${posixWord(revocation.credentialId)}`;
    case 'revoke-unknown':
      return `The credential ${revocation.credentialId}, which the daemon lists for ${name}, may not be revoked yet. ${revokeMayStillComplete(revocation, revocation.credentialId)}`;
    case 'revoked':
    case 'not-found':
      return undefined;
  }
};

export const issuedExitCode = (
  runtime: CuratedOutput,
  issuance: AgentIssuance,
  input: IssuedAgentCredential,
): number => {
  const notices = [
    previousCredentialNotice(issuance.credentialFile.path, input.previousCredential),
    ...input.replacedCredentials.map((revocation) =>
      replacedCredentialNotice(issuance.name, revocation),
    ),
  ];
  for (const notice of notices) {
    if (notice !== undefined) runtime.stderr.write(`${notice}\n`);
  }
  if (input.directorySync.kind === 'failed') {
    runtime.stderr.write(
      `The new credential file is in place, but its directory could not be synced to disk (${input.directorySync.code}). If the system restarts before the disk catches up, revoke the new credential with: stendar credential revoke ${posixWord(input.credentialId)}, then run ${issuance.rerun} again.\n`,
    );
  }
  const outcomes = [
    input.previousCredential.kind,
    ...input.replacedCredentials.map((revocation) => revocation.kind),
  ];
  if (
    outcomes.includes('revoke-failed') ||
    outcomes.includes('not-bound') ||
    input.directorySync.kind === 'failed'
  ) {
    return integrationExitCodes.protocolError;
  }
  return outcomes.includes('revoke-unknown')
    ? integrationExitCodes.outcomeUnknown
    : integrationExitCodes.success;
};

export const fileUnwritable = (
  runtime: CuratedOutput,
  target: string,
  reason: string,
  consequence: string,
): number =>
  failure(runtime, {
    result: { kind: 'command-failed', code: 'CREDENTIAL_FILE_UNWRITABLE' },
    message: `${target} could not be written (${reason}). ${consequence}`,
    exitCode: integrationExitCodes.protocolError,
  });

export interface CredentialLockSubject {
  readonly name: AgentCredentialName;
  readonly credentialFile: AgentCredentialFile;
  readonly unchanged: string;
}

const inProgress = (runtime: CuratedOutput, subject: CredentialLockSubject): number =>
  failure(runtime, {
    result: { kind: 'command-failed', code: 'MCP_SETUP_IN_PROGRESS' },
    message: `Another stendar mcp command for ${subject.name} is running. ${subject.unchanged} Wait for it to finish, then run this again. If none is running, remove ${setupLockPath(subject.credentialFile)} first.`,
    exitCode: integrationExitCodes.rejection,
  });

const lockUnavailable = (
  runtime: CuratedOutput,
  subject: CredentialLockSubject,
  code: string,
): number =>
  failure(runtime, {
    result: { kind: 'command-failed', code: 'MCP_SETUP_LOCK_UNAVAILABLE' },
    message: `The stendar mcp lock at ${setupLockPath(subject.credentialFile)} could not be taken (${code}). ${subject.unchanged}`,
    exitCode: integrationExitCodes.protocolError,
  });

const lockUnreadable = (
  runtime: CuratedOutput,
  subject: CredentialLockSubject,
  message: string,
): number =>
  failure(runtime, {
    result: { kind: 'command-failed', code: 'MCP_SETUP_LOCK_UNREADABLE' },
    message: `${message}. ${subject.unchanged}`,
    exitCode: integrationExitCodes.protocolError,
  });

const releasingCredentialLock = 'Releasing the credential file lock';

const unreleasedCredentialLockWarning = (subject: CredentialLockSubject, failure: string): string =>
  `${failure}. The lock file may remain at ${setupLockPath(subject.credentialFile)}. A later stendar mcp command takes it over once this process exits, if it can remove the file. If one reports that another is running, remove that file after confirming none is.\n`;

const releasingCredentialStore = (
  subject: CredentialLockSubject,
  runtime: CuratedOutput,
  held: CredentialStore,
): Effect.Effect<void> =>
  localWork(releasingCredentialLock, () => held.close()).pipe(
    Effect.map((released): string | undefined =>
      released.kind === 'released'
        ? undefined
        : `${releasingCredentialLock} failed: ${released.detail}`,
    ),
    Effect.catch((failed) => Effect.succeed<string | undefined>(failed.message)),
    Effect.flatMap((failure) =>
      Effect.sync(() => {
        if (failure === undefined) return;
        runtime.stderr.write(unreleasedCredentialLockWarning(subject, failure));
      }),
    ),
  );

export const withCredentialStore = <Store extends CredentialStore>(
  subject: CredentialLockSubject,
  runtime: CuratedOutput,
  makeStore: () => Store,
  body: (store: Store, previous: PreviousFile) => Effect.Effect<number, unknown>,
): Effect.Effect<number, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = yield* Effect.acquireRelease(Effect.sync(makeStore), (held) =>
        releasingCredentialStore(subject, runtime, held),
      );
      const opened = yield* localWork('Opening the credential file', () => store.open());
      switch (opened.kind) {
        case 'unsafe':
          return fileUnwritable(
            runtime,
            subject.credentialFile.path,
            opened.message,
            subject.unchanged,
          );
        case 'busy':
          return inProgress(runtime, subject);
        case 'lock-unreadable':
          return lockUnreadable(runtime, subject, opened.message);
        case 'lock-failed':
          return lockUnavailable(runtime, subject, opened.code);
        case 'ready':
          return yield* body(store, opened.previous);
        default:
          return opened satisfies never;
      }
    }),
  );

export interface AgentIssuance extends CredentialLockSubject {
  readonly scopes: readonly string[];
  readonly lifetimeMilliseconds: number;
  readonly rerun: string;
  readonly osAccount?: OsAccountBinding;
}

export interface OsAccountBinding {
  readonly uid: number;
  readonly name: string;
}

export interface IssuedAgentCredential {
  readonly credentialId: string;
  readonly expiresAt: string;
  readonly previousCredential: PreviousCredential;
  readonly replacedCredentials: readonly Revocation[];
  readonly replaced: ReplacedCredentials;
  readonly directorySync: DirectorySync;
}

const issueUnderLock = (
  issuance: AgentIssuance,
  runtime: AgentIssuanceRuntime,
  store: CredentialStore,
  previous: PreviousFile,
  finish: (issued: IssuedAgentCredential) => Effect.Effect<number, unknown>,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const { connection } = runtime;
    const expiresAt = new Date(runtime.now() + issuance.lifetimeMilliseconds).toISOString();
    const acceptance = yield* createAndAcceptControlChange(connection, {
      proposal: {
        kind: 'issue_credential',
        principalKind: 'agent',
        displayName: issuance.name,
        scopes: [...issuance.scopes],
        expiresAt,
        ...(issuance.osAccount === undefined ? {} : { osAccount: issuance.osAccount }),
      },
      keyPrefix: 'mcp-setup',
      disclose: runtime.stderr,
    });
    if (acceptance.kind === 'malformed') return malformed(runtime);
    if (acceptance.kind === 'rejected') return refused(runtime, acceptance.result);
    if (acceptance.kind === 'refused-same-terms') {
      const declined = sameTermsDeclined(acceptance.refused, acceptance.outcome);
      return failure(runtime, {
        result: declined.result,
        message: `${declined.message} No file was written.`,
        exitCode: integrationExitCodes.rejection,
      });
    }
    if (acceptance.kind === 'pending') {
      return failure(runtime, {
        result: { kind: 'mcp-setup-pending', requestId: acceptance.requestId },
        message:
          acceptance.reason === 'unassigned'
            ? `Credential issuance is pending and no file was written. Configure a route with: stendar routes set global --primary self, then run ${issuance.rerun} again.`
            : 'Credential issuance is pending for the assigned human and no file was written.',
        exitCode: integrationExitCodes.rejection,
      });
    }
    if (acceptance.kind === 'refused-by-human') return acceptance.exitCode;
    const decided = record(acceptance.decision);
    const credentialId = text(decided?.credentialId);
    if (decided === undefined || decided.kind === 'malformed') return malformed(runtime);
    if (decided.kind !== 'decided' || credentialId === undefined) return refused(runtime, decided);
    const secret = secretFor(yield* revealIssuanceSecret(connection, credentialId), credentialId);
    if (secret === undefined) {
      return failure(runtime, {
        result: { kind: 'credential-reveal-failed', credentialId },
        message: `The credential secret could not be revealed and no file was written. Revoke the credential with: stendar credential revoke ${posixWord(credentialId)}`,
        exitCode: integrationExitCodes.protocolError,
      });
    }
    const written = yield* localWork('Writing the credential file', () => store.write(secret));
    if (written.kind === 'unwritable') {
      const revoked = yield* revoke(connection, credentialId);
      return fileUnwritable(
        runtime,
        issuance.credentialFile.path,
        written.message,
        revoked.kind === 'revoked'
          ? 'The new credential was revoked, and the old file is unchanged.'
          : revoked.kind === 'revoke-unknown'
            ? `The old file is unchanged. ${revokeMayStillComplete(revoked, credentialId)}`
            : `The old file is unchanged. Revoke the new credential with: stendar credential revoke ${posixWord(credentialId)}`,
      );
    }
    const replacement = yield* replaceCredentials(connection, issuance, {
      previous,
      issued: credentialId,
    });
    return yield* finish({
      credentialId,
      expiresAt,
      ...replacement,
      directorySync: written.directorySync,
    });
  });

const lostIssuanceCheck = (issuance: AgentIssuance, facts: KnownFacts): LostAnswerAdvice => {
  const { known } = facts;
  switch (known.kind) {
    case 'issued-credential':
      return { kind: 'issued-credential', credentialId: known.credentialId };
    case 'created-request':
      return {
        kind: 'agent-credential',
        rerun: issuance.rerun,
        stage:
          facts.credentialRequestId !== undefined
            ? { kind: 'accepting', requestId: known.requestId }
            : facts.answerLost
              ? { kind: 'created', requestId: known.requestId }
              : { kind: 'failed-after-create', requestId: known.requestId },
      };
    case 'lost-create':
      return { kind: 'agent-credential', rerun: issuance.rerun, stage: { kind: 'lost-create' } };
    case 'enrollment-request':
    case 'none':
      return { kind: 'unnamed-state' };
    default:
      return known satisfies never;
  }
};

export const runAgentCredentialIssuance = <Store extends CredentialStore>(
  issuance: AgentIssuance,
  runtime: AgentIssuanceRuntime,
  makeStore: () => Store,
  finish: (issued: IssuedAgentCredential, store: Store) => Effect.Effect<number, unknown>,
): Effect.Effect<number, unknown> =>
  withCredentialStore(issuance, runtime, makeStore, (store, previous) =>
    issueUnderLock(issuance, runtime, store, previous, (issued) => finish(issued, store)),
  ).pipe(
    reportingLostAnswersFor(runtime, { advise: (facts) => lostIssuanceCheck(issuance, facts) }),
    exitingOnTermination,
  );
