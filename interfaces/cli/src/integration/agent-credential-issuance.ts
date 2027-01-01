import { MESSAGING_READ_SCOPE } from '@stendar/control/authority/messaging';
import { FORMATTED_CREDENTIAL_SECRET_PATTERN } from '@stendar/control/contracts';
import { posixWord } from '@stendar/control/contracts/shell-words';
import { holdsCardScope } from '@stendar/control/authority/proposals';
import {
  DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS,
  IDENTITY_CREDENTIALS_LIST_OPERATION,
  IDENTITY_CREDENTIAL_REVOKE_OPERATION,
  type ListedCredentialsOnly,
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
  issuedCredentialDecision,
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
import { readCardSettings, type CardSettingsRead } from './agent-card-approvals.js';
import {
  bindingTo,
  credentialsUnderName,
  listedCredentials,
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
  'connections:read',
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
  | { readonly kind: 'revoked'; readonly replacedBy: string | null }
  | { readonly kind: 'not-found' | 'revoke-failed' }
  | { readonly kind: 'revoke-unknown'; readonly unknown: InvocationOutcomeUnknown };

interface CredentialReplacement {
  readonly by: string;
  readonly rerun: string;
}

const revokeRequest = (
  connection: CuratedConnection,
  input: { readonly credentialId: string; readonly replacedBy?: string },
  advice: LostAnswerAdvice,
): Effect.Effect<RevokeOutcome> =>
  changeState(
    connection,
    {
      succeeded: (result: unknown) => {
        const revoked = record(result);
        if (revoked?.kind === 'revoked') {
          return Effect.succeed<RevokeOutcome>({
            kind: 'revoked',
            replacedBy: text(revoked.replacedBy) ?? null,
          });
        }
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
    input,
  ).pipe(
    Effect.catch((cause) => {
      const unknown = lostAnswerOf(cause);
      return Effect.succeed<RevokeOutcome>(
        unknown === undefined ? { kind: 'revoke-failed' } : { kind: 'revoke-unknown', unknown },
      );
    }),
    advising({ advise: () => advice }),
  );

export const revoke = (
  connection: CuratedConnection,
  credentialId: string,
): Effect.Effect<RevokeOutcome> =>
  revokeRequest(connection, { credentialId }, revokeAdvice(credentialId));

const revokeReplaced = (
  connection: CuratedConnection,
  credentialId: string,
  replacement: CredentialReplacement,
): Effect.Effect<RevokeOutcome> =>
  revokeRequest(
    connection,
    { credentialId, replacedBy: replacement.by },
    replaceAdvice(credentialId, replacement.rerun),
  );

const revokeAdvice = (credentialId: string): LostAnswerAdvice => ({
  kind: 'revoke-if-listed',
  credentialId,
});

const replaceAdvice = (credentialId: string, rerun: string): LostAnswerAdvice => ({
  kind: 'replace-if-listed',
  credentialId,
  rerun,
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

export const listAgentCredentials = (
  connection: CuratedConnection,
  only?: Extract<ListedCredentialsOnly, { readonly kind: 'credential-ids' }>,
): Effect.Effect<readonly ListedCredential[] | undefined, unknown> =>
  changeState(
    connection,
    succeededOrReported,
    IDENTITY_CREDENTIALS_LIST_OPERATION,
    only === undefined ? {} : { only },
  ).pipe(Effect.map(listedCredentials));

const listCredentialsWithId = (
  connection: CuratedConnection,
  credentialId: string,
): Effect.Effect<readonly ListedCredential[] | undefined, unknown> =>
  listAgentCredentials(connection, { kind: 'credential-ids', credentialIds: [credentialId] });

export const credentialBoundTo = (
  connection: CuratedConnection,
  credentialId: string,
  osAccount: OsAccountBinding,
): Effect.Effect<AccountBinding> =>
  listCredentialsWithId(connection, credentialId).pipe(
    Effect.map((credentials) => bindingTo(credentials, credentialId, osAccount.uid)),
    Effect.orElseSucceed((): AccountBinding => 'list-unavailable'),
  );

const listedUnderName = Symbol('listed by the daemon under the name');

export interface ReplacedCredential {
  readonly [listedUnderName]: true;
  readonly credentialId: string;
  readonly scopes: readonly string[];
}

export type ReplacedLookup =
  | { readonly kind: 'lookup-failed' | 'never-issued' | 'all-revoked' }
  | {
      readonly kind: 'unrevoked';
      readonly credentials: readonly [ReplacedCredential, ...ReplacedCredential[]];
      readonly cardSettings: CardSettingsRead | undefined;
    };

type FileBinding = 'other-agent' | 'unlisted' | 'unread' | 'lookup-failed';

type FileCredential =
  | { readonly kind: 'none' }
  | { readonly kind: 'unreadable'; readonly reason: UnreadableReason }
  | { readonly kind: 'replaced' | 'already-revoked'; readonly credentialId: string }
  | { readonly kind: 'not-bound'; readonly credentialId: string; readonly binding: FileBinding };

type Revocation = RevokeOutcome & { readonly credentialId: string };

type DaemonListing =
  | { readonly kind: 'failed' }
  | {
      readonly kind: 'listed';
      readonly unrevokedUnderName: readonly ListedCredential[];
      readonly revokedUnderNameExist: boolean;
    };

const daemonListing = (
  connection: CuratedConnection,
  issuance: AgentIssuance,
  issued: string,
): Effect.Effect<DaemonListing> =>
  changeState(connection, succeededOrReported, IDENTITY_CREDENTIALS_LIST_OPERATION, {
    only: {
      kind: 'agent-name',
      displayName: issuance.name,
      osAccount: issuance.osAccount ?? null,
    } satisfies ListedCredentialsOnly,
  }).pipe(
    Effect.map(credentialsUnderName),
    Effect.map(
      (listing): DaemonListing =>
        listing === undefined
          ? { kind: 'failed' }
          : {
              kind: 'listed',
              unrevokedUnderName: listing.credentials.filter(
                (credential) => credential.id !== issued,
              ),
              revokedUnderNameExist: listing.revokedExist,
            },
    ),
    Effect.orElseSucceed((): DaemonListing => ({ kind: 'failed' })),
  );

const replacedCredentialOf = (credential: ListedCredential): ReplacedCredential => ({
  [listedUnderName]: true,
  credentialId: credential.id,
  scopes: credential.scopes,
});

const fileCredentialOf = (
  connection: CuratedConnection,
  previous: PreviousFile,
  issued: string,
  listing: DaemonListing,
): Effect.Effect<FileCredential> =>
  Effect.gen(function* () {
    if (previous.kind === 'absent') return { kind: 'none' };
    if (previous.kind === 'unreadable') return previous;
    const { credentialId } = previous;
    if (credentialId === issued) return { kind: 'none' };
    if (listing.kind === 'failed') {
      return { kind: 'not-bound', credentialId, binding: 'lookup-failed' };
    }
    if (listing.unrevokedUnderName.some((credential) => credential.id === credentialId)) {
      return { kind: 'replaced', credentialId };
    }
    const elsewhere = yield* listCredentialsWithId(connection, credentialId).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (elsewhere === undefined) {
      return { kind: 'not-bound', credentialId, binding: 'unread' };
    }
    const listed = elsewhere.find((credential) => credential.id === credentialId);
    if (listed === undefined) return { kind: 'not-bound', credentialId, binding: 'unlisted' };
    return listed.revoked
      ? { kind: 'already-revoked', credentialId }
      : { kind: 'not-bound', credentialId, binding: 'other-agent' };
  });

const replacedLookupOf = (
  connection: CuratedConnection,
  issuance: AgentIssuance,
  listing: DaemonListing,
): Effect.Effect<ReplacedLookup> =>
  Effect.gen(function* () {
    if (listing.kind === 'failed') return { kind: 'lookup-failed' };
    const [first, ...rest] = listing.unrevokedUnderName.map(replacedCredentialOf);
    if (first === undefined) {
      return { kind: listing.revokedUnderNameExist ? 'all-revoked' : 'never-issued' };
    }
    const credentials = [first, ...rest] as const;
    return {
      kind: 'unrevoked',
      credentials,
      cardSettings: holdsCardScope(issuance.scopes)
        ? yield* readCardSettings(
            connection,
            credentials.map((credential) => credential.credentialId),
          )
        : undefined,
    };
  });

const replacedCredentials = (lookup: ReplacedLookup): readonly ReplacedCredential[] =>
  lookup.kind === 'unrevoked' ? lookup.credentials : [];

const replaceCredentials = (
  connection: CuratedConnection,
  issuance: AgentIssuance,
  input: { readonly previous: PreviousFile; readonly issued: string },
): Effect.Effect<
  Pick<IssuedAgentCredential, 'fileCredential' | 'replacedLookup' | 'revocations'>
> =>
  Effect.gen(function* () {
    const listing = yield* daemonListing(connection, issuance, input.issued);
    const replacedLookup = yield* replacedLookupOf(connection, issuance, listing);
    const revocations = yield* Effect.forEach(replacedCredentials(replacedLookup), (credential) =>
      Effect.map(
        revokeReplaced(connection, credential.credentialId, {
          by: input.issued,
          rerun: issuance.rerun,
        }),
        (revocation): Revocation => ({ ...revocation, credentialId: credential.credentialId }),
      ),
    );
    return {
      fileCredential: yield* fileCredentialOf(connection, input.previous, input.issued, listing),
      replacedLookup,
      revocations,
    };
  });

const heldByFile = (file: FileCredential, revocation: Revocation): boolean =>
  file.kind === 'replaced' && file.credentialId === revocation.credentialId;

export const replacementReport = (issued: IssuedAgentCredential) => {
  const { fileCredential } = issued;
  const fileRevocation = issued.revocations.find((revocation) =>
    heldByFile(fileCredential, revocation),
  );
  return {
    previousCredential: fileRevocation ?? fileCredential,
    replacedCredentials: issued.revocations.filter(
      (revocation) => !heldByFile(fileCredential, revocation),
    ),
  };
};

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

const fileBindingReasons: Readonly<Record<Exclude<FileBinding, 'lookup-failed'>, string>> = {
  'other-agent': 'the daemon lists for another agent name or account',
  unlisted: 'the daemon does not list',
  unread: 'the daemon did not answer about',
};

const nameText = (issuance: AgentIssuance): string =>
  issuance.osAccount === undefined
    ? `the name ${issuance.name}`
    : `the name ${issuance.name} and the account ${issuance.osAccount.name}`;

const unreadableFileNotice = (
  issuance: AgentIssuance,
  issued: IssuedAgentCredential,
  reason: UnreadableReason,
): string => {
  const { path } = issuance.credentialFile;
  const lead = `Stendar could not read a credential from what ${path} held before (${reason})`;
  const elsewhere = `If ${path} held a credential that the daemon does not list under ${nameText(issuance)}, find it with: stendar credential list, and revoke it with: stendar credential revoke <credential id>`;
  const lookup = issued.replacedLookup;
  switch (lookup.kind) {
    case 'lookup-failed':
      return `${lead}.`;
    case 'never-issued':
    case 'all-revoked':
      return `${lead}, and the daemon lists no unrevoked credential under ${nameText(issuance)}, so it revoked none. ${elsewhere}`;
    case 'unrevoked': {
      const revoked = issued.revocations
        .filter((revocation) => revocation.kind === 'revoked')
        .map((revocation) => revocation.credentialId);
      return `${lead}. ${
        revoked.length === 0
          ? `It revoked none of the credentials the daemon lists under ${nameText(issuance)}.`
          : `It revoked ${revoked.join(', ')}, which the daemon lists under ${nameText(issuance)}.`
      } ${elsewhere}`;
    }
  }
};

const fileCredentialNotice = (
  issuance: AgentIssuance,
  issued: IssuedAgentCredential,
): string | undefined => {
  const { path } = issuance.credentialFile;
  const file = issued.fileCredential;
  switch (file.kind) {
    case 'unreadable':
      return unreadableFileNotice(issuance, issued, file.reason);
    case 'not-bound':
      return file.binding === 'lookup-failed'
        ? undefined
        : `${path} named the credential ${file.credentialId}, which ${fileBindingReasons[file.binding]}, so Stendar neither revoked it nor carried its card setting over. Check it with: stendar credential list, and revoke it with: stendar credential revoke ${posixWord(file.credentialId)} if no other agent uses it.`;
    case 'none':
    case 'replaced':
    case 'already-revoked':
      return undefined;
  }
};

const revocationNotice = (
  subject: string,
  revocation: Revocation,
  replacement: CredentialReplacement,
): string | undefined => {
  switch (revocation.kind) {
    case 'revoke-failed':
      return `${subject} could not be revoked. To replace it, run ${replacement.rerun} again.`;
    case 'revoke-unknown':
      return `${subject} may not be revoked yet. ${outcomeUnknownStatement(revocation.unknown, { advice: replaceAdvice(revocation.credentialId, replacement.rerun) })}`;
    case 'revoked':
      return revocation.replacedBy === null
        ? `${subject} is revoked, but Stendar did not record ${replacement.by} as its replacement, because one of the two was revoked before. Check the new credential with: stendar credential list. If it is revoked, run ${replacement.rerun} again.`
        : undefined;
    case 'not-found':
      return undefined;
  }
};

const lookupFailedNotice = (issuance: AgentIssuance, issued: IssuedAgentCredential): string => {
  const file = issued.fileCredential;
  const fileLeft =
    file.kind === 'not-bound'
      ? `, and it did not revoke ${file.credentialId}, which ${issuance.credentialFile.path} held`
      : '';
  return `Stendar could not list the credentials under ${nameText(issuance)}, so it may have left some of them unrevoked${fileLeft}. Check them with: stendar credential list. If it lists one that this credential replaces, run ${issuance.rerun} again.`;
};

type LookupOutcome =
  | { readonly kind: 'listed' }
  | { readonly kind: 'failed'; readonly notice: string };

const lookupOutcome = (issuance: AgentIssuance, issued: IssuedAgentCredential): LookupOutcome => {
  switch (issued.replacedLookup.kind) {
    case 'lookup-failed':
      return { kind: 'failed', notice: lookupFailedNotice(issuance, issued) };
    case 'never-issued':
    case 'all-revoked':
    case 'unrevoked':
      return { kind: 'listed' };
  }
};

export const issuedExitCode = (
  runtime: CuratedOutput,
  issuance: AgentIssuance,
  input: IssuedAgentCredential,
): number => {
  const lookup = lookupOutcome(issuance, input);
  const notices = [
    fileCredentialNotice(issuance, input),
    ...(lookup.kind === 'failed' ? [lookup.notice] : []),
    ...input.revocations.map((revocation) =>
      revocationNotice(
        heldByFile(input.fileCredential, revocation)
          ? `The credential that ${issuance.credentialFile.path} held before`
          : `The credential ${revocation.credentialId}, which the daemon lists for ${issuance.name},`,
        revocation,
        { by: input.credentialId, rerun: issuance.rerun },
      ),
    ),
  ];
  for (const notice of notices) {
    if (notice !== undefined) runtime.stderr.write(`${notice}\n`);
  }
  if (input.directorySync.kind === 'failed') {
    runtime.stderr.write(
      `The new credential file is in place, but its directory could not be synced to disk (${input.directorySync.code}). If the system restarts before the disk catches up, run ${issuance.rerun} again.\n`,
    );
  }
  const outcomes = input.revocations.map((revocation) => revocation.kind);
  const cutOff = input.revocations.some(
    (revocation) => revocation.kind === 'revoked' && revocation.replacedBy === null,
  );
  if (
    lookup.kind === 'failed' ||
    input.fileCredential.kind === 'not-bound' ||
    outcomes.includes('revoke-failed') ||
    cutOff ||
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
  readonly fileCredential: FileCredential;
  readonly replacedLookup: ReplacedLookup;
  readonly revocations: readonly Revocation[];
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
    const issued = issuedCredentialDecision(acceptance);
    if (issued.kind === 'malformed') return malformed(runtime);
    if (issued.kind === 'refused') return refused(runtime, issued.result);
    const { credentialId } = issued;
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
