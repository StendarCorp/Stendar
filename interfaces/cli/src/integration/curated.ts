import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Command } from 'commander';
import { WaitRequestSchema } from '@stendar/client-protocol';
import { daemonLogPath } from '@stendar/client-protocol/installation';
import {
  encodePassphrase,
  IDENTITY_SELF_READ_OPERATION,
  AUTHENTICATOR_RECOVERY_BEGIN_METHOD,
  AUTHENTICATOR_RECOVERY_OPERATION,
  AUTHENTICATOR_RECOVERY_RECEIPT_METHOD,
  DECISION_CHALLENGE_BEGIN_METHOD,
  OWNER_SELECT_METHOD,
  type OwnerSelectionSecret,
} from '@stendar/control/identity';
import {
  ROUTE_REPLACE_OPERATION,
  routeMutationMaterial,
  ROUTES_LIST_OPERATION,
} from '@stendar/control/authority';
import { Secret } from '@stendar/control/resources';
import {
  nodeStateFileSystem,
  replaceStateFileSync,
  writeAllSync,
} from '@stendar/control/resources/state-file';
import {
  exitingOnTermination,
  reportOnCutOff,
  TerminationReceived,
} from '@stendar/control/resources/termination';
import {
  ControlChangeProposalV2WireSchema,
  type ControlChangeKindV2,
  type ControlChangeRequestState,
} from '@stendar/control/authority/control-changes';
import { decisionChallengeBytes } from '@stendar/control/authority/decisions';
import { holdsCardScope } from '@stendar/control/authority/proposals';
import {
  RECOVERY_CODE_SET_INVALIDATE_OPERATION,
  RECOVERY_CODE_SET_REPLACE_OPERATION,
  authenticatorRecoveryCommitment,
  authenticatorRecoveryCompletionSigningBytes,
  authenticatorRecoverySigningBytes,
  canonicalRecoveryCode,
  isRecoveryCodeSetId,
  recoveryCodeSetInvalidationMaterial,
  recoveryReceiptSigningBytes,
} from '@stendar/control/identity/recovery/assembly';
import {
  CHALLENGE_BEGIN_METHOD,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
} from '@stendar/control/identity/sessions/assembly';
import {
  DURABLE_RECORD_REFERENCE_ENVELOPE_REVISION,
  OperationIdSchema,
  RECORD_VERSION_ENVELOPE_REVISION,
} from '@stendar/control/contracts/domain-envelopes';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import { posixWord } from '@stendar/control/contracts/shell-words';
import { openOperationClient } from '@stendar/operation-client';
import { Cause, Effect, type Exit, type Scope } from 'effect';
import { TurnedAway } from './checked-answers.js';
import { phonePageSettings } from './phone-page-check.js';
import {
  beginHumanAuthentication,
  changedOperation,
  recoveryOfferedFor,
  completeHumanAuthentication,
  generatedRequestId,
  integrationExitCodes,
  openInstallationClient,
  reportCommandFailure,
  reportOutcomeUnknownFailure,
  reportTransportError,
  readFailure,
  stoppedText,
  type IntegrationRuntime,
} from './execute.js';
import {
  advising,
  checkState,
  InvocationOutcomeUnknown,
  UnacceptedAnswer,
  type ChangedOperation,
  beginChange,
  type ChangeInFlight,
  lookingUp,
  lostAnswerReport,
  type KnownFacts,
  type LostAnswerAdvice,
  type LostCreate,
} from './outcome-unknown.js';
import { readValidatedStoredHumanId, rememberSelectedOwner } from './enrolled-human.js';
import { installationPathsDetail, locateInstallationEndpoint } from './endpoints.js';
import { unreadableProfileRecordText, type AgentCredentialName } from '@stendar/control/lifecycle';
import {
  installationLayoutOf,
  installationProfileOf,
  reportSystemDaemonStatus,
  systemHostOf,
  runSystemDaemonStop,
  startSystemDaemon,
  unlockSystemDaemon,
  refusedSystemCommand,
} from './system-install.js';
import { acquireOwnedHumanSession, humanSessionCredential } from './human-session.js';
import { readOwnerSelectionProof, selectOwner } from './owner-select.js';
import {
  answersLiveness,
  reportRecordedDaemonRun,
  startFailedMessage,
  notSetUpMessage,
  startLockReleaseFailedCode,
  startLockUnavailableCode,
  startRecordedDaemon,
  stopRecordedDaemon,
  unlockRecordedDaemon,
  type StartLockReleaseFailed,
  type StartLockUnavailable,
} from './daemon-launch.js';
import { unlockFailedStopped } from './unlock-failure.js';
import { invalidUnlockDescriptorMessage, readUnlockPassphrase } from './unlock-passphrase.js';
import { registerDiagnosticsCommands } from './diagnostics.js';
import { describeMountRefusal, hostFactsOf, windowsMountedLocations } from './host-platform.js';
import { registerMcpCommands, runMcpSetupCommand, type McpSetupCommand } from './mcp-setup.js';
import { nodeMcpClientHost } from './mcp-client-host.js';
import {
  registerMcpRemoteCommands,
  runMcpRemoteCommand,
  type McpRemoteCommand,
} from './mcp-remote.js';
import { localCredentialStore, localRemoteStore } from './credential-store.js';
import {
  accountCredentialStore,
  accountRemoteStore,
  systemAgentAccounts,
} from './agent-account.js';
import {
  daemonAnswersLiveness,
  doctorLoginTerminalRequired,
  registerDoctorCommand,
  type DoctorLogin,
} from './doctor.js';
import { registerSupportBundleCommand } from './support-bundle.js';
import {
  registerMessagingCommands,
  runMessagingCommand,
  runMessagingReadCommand,
  type MessagingCommand,
  type MessagingReadCommand,
  type MessagingConnection,
  type MessagingConsentStep,
  type MessagingRuntime,
} from './curated-messaging.js';
import {
  registerRelayCommands,
  runRelayCommand,
  runRelayReadCommand,
  type RelayCommand,
  type RelayReadCommand,
  type RelayRuntime,
} from './curated-relay.js';
import {
  AgentReadRefused,
  agentCredentialOf,
  agentCredentialOption,
  connectAgentReader,
} from './agent-read.js';
import {
  cancelledAnswerMessage,
  nothingReadOffTheTerminal,
  refusalAfterProtectedRead,
  refusedWithNothingUnread,
  unreadableSecretDescriptorMessage,
  type InputRefusals,
  type SettledRefusal,
  type TerminalRefusals,
} from './secret-input.js';
import {
  loginPassphraseReadLimit,
  loginPassphraseRefusals,
  automationOption,
  automationRequested,
  markerGate,
  readLoginPassphrase,
  readNewLoginPassphrase,
  readRuledCommandSecret,
  type MarkerGate,
} from './login-passphrase.js';
import type { ProcessSessionKey } from './session-key.js';
import {
  generateProcessSessionKeyPkcs8,
  withProcessSessionKey,
  withProcessSessionKeyPkcs8,
} from './session-key.js';
import {
  type AcceptanceConfirmation,
  assignment,
  type ChallengeSignatureInput,
  changeState,
  containsSecretField,
  contractExitCode,
  type CuratedOutput,
  validatedRefusal,
  createAndAcceptControlChange,
  type CuratedBinder,
  type ReadConnection,
  type CuratedConnection,
  type CuratedPresentation,
  type CuratedRuntime,
  decide,
  declinedForActiveSameTerms,
  descriptor,
  givenDescriptor,
  durationMilliseconds,
  integer,
  issuedCredentialDecision,
  malformed,
  output,
  record,
  type RecordValue,
  refused,
  reportOutcomeUnknown,
  reportInvalidInstallationPaths,
  reportResult,
  type RequestDecision,
  revealIssuanceSecret,
  secretOutputFor,
  deliverSecret,
  type SecretOutput,
  type ShownSecret,
  simple,
  succeededOrReported,
  text,
  unavailableDiscoveryResult,
  reportOutcomeUnknownEnvelope,
  reportTurnedAway,
  writeCommandResults,
} from './curated-support.js';
import {
  isActionsCommand,
  registerActionsCommands,
  runActionsCommand,
  type ActionsCommand,
} from './curated-actions.js';
import {
  isProposalsCommand,
  registerProposalsCommands,
  runProposalsCommand,
  type ProposalsCommand,
} from './curated-proposals.js';
import {
  isEmergencyCommand,
  registerEmergencyCommands,
  runEmergencyCommand,
  type EmergencyCommand,
} from './curated-emergency.js';
import {
  isApprovalSettingsCommand,
  registerApprovalSettingsCommands,
  runApprovalSettingsCommand,
  type ApprovalSettingsCommand,
} from './curated-approval-settings.js';
import {
  isOwnerAssociationsCommand,
  registerOwnerAssociationsCommands,
  runOwnerAssociationsCommand,
  type OwnerAssociationsCommand,
} from './curated-owner-associations.js';
import {
  cardApprovalsOnCommand,
  cardApprovalsViewOf,
  isAgentCardApprovalsCommand,
  readAgentCardApprovals,
  registerAgentCardApprovalsCommands,
  runAgentCardApprovalsCommand,
  type AgentCardApprovalsCommand,
} from './agent-card-approvals.js';
import {
  isStandingAuthorizationsCommand,
  registerStandingAuthorizationsCommands,
  refusedByInterrupt,
  runStandingAuthorizationsCommand,
  type StandingAuthorizationsCommand,
  type StandingAuthorizationsRuntime,
} from './curated-standing-authorizations.js';
import {
  confirmedNoLimitFields,
  noLimitConfirmations,
  type NoLimitField,
} from './no-limit-confirmation.js';
import { standingAuthorizationDocument } from './standing-authorization-interrupt.js';
import { requesterOf } from './request-requester.js';
import {
  askConsent,
  consentOutcomeOf,
  oneScreen,
  phraseStep,
  type ConsentOutcome,
  type ConsentStep,
} from './consent-prompt.js';
import { confirmRequestTermsAcceptance } from './curated-request-terms.js';
import {
  activeSameTerms,
  sameTermsDisclosures,
  sameTermsRead,
  type SameTerms,
} from './curated-same-terms.js';
import {
  confirmStandingAuthorizationAcceptance,
  refuseRequestAcceptance,
  unavailableTerminal,
} from './terms-confirmation.js';
import { isTerminalOutput, joined, literal, screenOf, token } from './terminal-terms.js';
import {
  isPolicyCommand,
  registerPolicyCommands,
  runPolicyCommand,
  type PolicyCommand,
} from './curated-policy.js';
import {
  isBooksCommand,
  registerBooksCommands,
  runBooksCommand,
  type BooksCommand,
} from './curated-books.js';
import {
  isExchangeCommand,
  registerExchangeCommands,
  runExchangeCommand,
  type ExchangeCommand,
} from './curated-exchange.js';
import {
  confirmCapabilityControlsAcceptance,
  isCapabilityControlsCommand,
  registerCapabilityControlsCommands,
  runCapabilityControlsCommand,
  type CapabilityControlsCommand,
  type CapabilityControlsRuntime,
} from './curated-capability-controls.js';
import {
  confirmValuationAcceptance,
  isValuationCommand,
  registerValuationCommands,
  runValuationCommand,
  type ValuationCommand,
} from './curated-valuation.js';
import {
  isConnectionsCommand,
  registerConnectionsCommands,
  runConnectionsCommand,
  releaseConnectionsInput,
  type ConnectionsCommand,
  type ConnectionsOutput,
  type ConnectionsRuntime,
} from './curated-connections.js';
import {
  agentComputerApproveWarning,
  agentComputerCardScopeWarning,
  onAgentComputer,
} from './agent-computer.js';
import { AUDIT_EXPORT_DIRECTORY_NAME } from '@stendar/control/audit';
import {
  auditExportContract,
  auditReadContract,
  auditVerifyContract,
} from '@stendar/control/audit/operations';
import {
  controlChangeCredentialReceiptContract,
  controlChangeRequestContracts,
  routesHistoryContract,
  routesListContract,
  routesReplaceContract,
} from '@stendar/control/authority/operations';
import {
  identityCredentialRevokeContract,
  identityCredentialsListContract,
  identityRecoveryCodesInvalidateContract,
  identityRecoveryCodesReplaceContract,
} from '@stendar/control/identity/operations';

export type { CuratedConnection, CuratedRuntime } from './curated-support.js';

export type CuratedCommand =
  | {
      readonly kind: 'credential-issue';
      readonly principalKind: 'agent' | 'automation';
      readonly name: string;
      readonly scopes: readonly string[];
      readonly expiresIn: string | undefined;
      readonly secretOutput: SecretOutput;
    }
  | { readonly kind: 'credential-list' }
  | { readonly kind: 'credential-revoke'; readonly credentialId: string }
  | { readonly kind: 'requests-list' }
  | { readonly kind: 'requests-show'; readonly requestId: string }
  | { readonly kind: 'requests-receipt'; readonly requestId: string }
  | {
      readonly kind: 'requests-decide';
      readonly requestId: string;
      readonly outcome: 'accepted' | 'rejected';
      readonly secretOutput: SecretOutput;
      readonly confirmedNoLimit: ReadonlySet<NoLimitField>;
    }
  | { readonly kind: 'routes-list' }
  | { readonly kind: 'routes-set-global-self' }
  | { readonly kind: 'routes-history'; readonly selector: string }
  | { readonly kind: 'recovery-codes-show' }
  | { readonly kind: 'recovery-codes-replace' }
  | { readonly kind: 'recovery-codes-invalidate'; readonly setId: string | undefined }
  | {
      readonly kind: 'audit-read';
      readonly limit: number | undefined;
      readonly cursor: string | undefined;
    }
  | { readonly kind: 'audit-verify' }
  | { readonly kind: 'audit-export'; readonly exportDirectory: string | undefined }
  | { readonly kind: 'daemon-start' }
  | { readonly kind: 'daemon-stop' }
  | { readonly kind: 'daemon-status' }
  | ActionsCommand
  | ProposalsCommand
  | EmergencyCommand
  | ApprovalSettingsCommand
  | OwnerAssociationsCommand
  | AgentCardApprovalsCommand
  | StandingAuthorizationsCommand
  | PolicyCommand
  | BooksCommand
  | ExchangeCommand
  | CapabilityControlsCommand
  | ValuationCommand
  | ConnectionsCommand;

const clientKeyMaterial = (clientKey: Secret): Uint8Array => {
  try {
    return clientKey.reveal((text) => {
      const decoded = Buffer.from(text.trim(), 'base64url');
      const material = Uint8Array.from(decoded);
      decoded.fill(0);
      return material;
    });
  } finally {
    clientKey.wipe();
  }
};

export const withRecoverySecretCleanup = <A, E>(
  input: {
    readonly wipeReplacement: () => void;
    readonly encodedBytes: Uint8Array;
    readonly keyMaterial: Uint8Array;
  },
  use: () => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  use().pipe(
    Effect.ensuring(
      Effect.sync(() => {
        input.encodedBytes.fill(0);
        input.wipeReplacement();
        input.keyMaterial.fill(0);
      }),
    ),
  );

const recoveryCodeReadLimit = 256;

const malformedRecoveryCodeMessage =
  'The recovery code is not in the form `stendar recovery-codes` shows.';

const readRecoveryCode = (
  runtime: IntegrationRuntime,
  input: { readonly codeFd: number | undefined; readonly gate: MarkerGate },
): Effect.Effect<{ readonly kind: 'code'; readonly code: string } | SettledRefusal> =>
  Effect.gen(function* () {
    const offTheTerminal = nothingReadOffTheTerminal({
      stdinIsTTY: runtime.stdinIsTTY,
      descriptor: input.codeFd,
    });
    const refusedAsMalformed =
      offTheTerminal === 'at-the-terminal'
        ? refusalAfterProtectedRead({
            stream: runtime.stdin,
            text: { refused: malformedRecoveryCodeMessage, cancelled: cancelledAnswerMessage },
          })
        : Effect.succeed(
            refusedWithNothingUnread({
              nothingUnread: offTheTerminal,
              message: malformedRecoveryCodeMessage,
            }),
          );
    const read = yield* readRuledCommandSecret({
      stdin: runtime.stdin,
      env: runtime.env,
      markerGate: input.gate,
      stderr: runtime.stderr,
      stdinIsTTY: runtime.stdinIsTTY,
      secretFd: input.codeFd,
      login: false,
      prompt: 'Recovery code: ',
      readFileDescriptor: runtime.readFileDescriptor,
      readLimit: recoveryCodeReadLimit,
      terminalRefusals: {
        unavailable:
          'A protected terminal is required to type the recovery code. Pass it with --code-fd.',
        unreadable: 'The terminal could not be read. Pass the recovery code with --code-fd.',
      },
      inputRefusals: {
        descriptorUnreadable: 'The recovery code descriptor could not be read.',
        stdinUnreadable: 'The recovery code could not be read.',
      },
    });
    if (read.kind === 'rejected') return read;
    const code = read.reveal((typed) => canonicalRecoveryCode(typed.trim()));
    read.wipe();
    return code === undefined ? yield* refusedAsMalformed : { kind: 'code', code };
  });

class CuratedLoginRejected extends Error {
  override readonly name = 'CuratedLoginRejected';
}

export const connectCuratedRuntime = (
  runtime: IntegrationRuntime,
  key: ProcessSessionKey,
  secretFd: number | undefined,
  automation: boolean,
  gate: MarkerGate,
  namedMember?: string,
): Effect.Effect<MessagingConnection, unknown, Scope.Scope> =>
  Effect.gen(function* () {
    const endpoint = locateInstallationEndpoint({ platform: runtime.platform, env: runtime.env });
    if (endpoint.kind !== 'located') {
      return yield* Effect.fail(new Error(installationPathsDetail(endpoint)));
    }
    const stored = readValidatedStoredHumanId(endpoint);
    const humanId = namedMember ?? (stored.kind === 'present' ? stored.record.humanId : undefined);
    if (humanId === undefined) {
      return yield* Effect.fail(new CuratedLoginRejected('enrolled human unavailable'));
    }
    const challenge = yield* beginHumanAuthentication({
      endpoint,
      key,
      humanId,
    });
    const secret = yield* readLoginPassphrase({
      source: runtime,
      purpose: 'login',
      secretFd,
      readLimit: loginPassphraseReadLimit,
      automation,
      markerGate: gate,
    });
    if (secret.kind === 'rejected') {
      return yield* Effect.fail(new CuratedLoginRejected(secret.message));
    }
    const session = yield* Effect.ensuring(
      acquireOwnedHumanSession({
        endpoint,
        key,
        stderr: runtime.stderr,
        authenticate: secret.reveal((passphrase) =>
          completeHumanAuthentication({ endpoint, key, passphrase, challenge }),
        ),
      }),
      Effect.sync(() => secret.wipe()),
    );
    let lastRequestId: string | undefined;
    let latestChange: ChangeInFlight | undefined;
    const beginReportedChange = (changed: ChangedOperation, requestId: string): ChangeInFlight => {
      const sent = beginChange(changed, (stopped) => {
        if (sent !== latestChange) return;
        reportOutcomeUnknownEnvelope(
          runtime,
          { lastRequestId: () => requestId },
          stopped.unknown,
          stopped,
        );
      });
      latestChange = sent;
      return sent;
    };
    const client = openOperationClient({
      socketPath: endpoint.socketPath,
      trustRecordPath: endpoint.trustRecordPath,
      credentialFor: ({ method, body, requestId }) => {
        lastRequestId = requestId;
        return humanSessionCredential({
          key,
          runtimeInstanceId: session.runtimeInstanceId,
          sessionId: session.sessionId,
          method,
          body,
          requestId,
        });
      },
      sending: ({ requestId, ...change }, outcome) => {
        const sent = beginReportedChange(change, requestId);
        void outcome.then(sent.settled);
      },
    });
    const capabilities = () =>
      openInstallationClient(
        endpoint,
        humanSessionCredential({
          key,
          runtimeInstanceId: session.runtimeInstanceId,
          sessionId: session.sessionId,
          method: 'client.capabilities.read',
          body: {},
          requestId: `capabilities-${randomBytes(12).toString('hex')}`,
        }),
      ).capabilities();
    const reply: CuratedConnection['reply'] = async (operationId, input = {}, identity) => {
      const recoveryOffered = await recoveryOfferedFor(
        { operationId, idempotencyKey: identity?.idempotencyKey },
        capabilities,
      );
      const describeRequestId = `describe-${randomBytes(12).toString('hex')}`;
      lastRequestId = describeRequestId;
      const described = await lookingUp(() =>
        openInstallationClient(
          endpoint,
          humanSessionCredential({
            key,
            runtimeInstanceId: session.runtimeInstanceId,
            sessionId: session.sessionId,
            method: 'client.operation.describe',
            body: {},
            requestId: describeRequestId,
          }),
        ).describe(OperationIdSchema.parse(operationId)),
      );
      if (described.kind === 'operation-unavailable') return { kind: described.kind, operationId };
      const unavailable = unavailableDiscoveryResult(operationId, described);
      if (unavailable !== undefined) return unavailable;
      const requestId = identity?.callerRequestId ?? `invoke-${randomBytes(12).toString('hex')}`;
      lastRequestId = requestId;
      const invocation = {
        operation: described.contract,
        input,
        requestId,
        ...(identity === undefined
          ? {}
          : {
              idempotencyKey: identity.idempotencyKey,
            }),
      };
      const changed = changedOperation(
        operationId,
        described,
        identity?.idempotencyKey,
        recoveryOffered,
      );
      const sent = changed === undefined ? undefined : beginReportedChange(changed, requestId);
      return openInstallationClient(
        endpoint,
        humanSessionCredential({
          key,
          runtimeInstanceId: session.runtimeInstanceId,
          sessionId: session.sessionId,
          method: operationId,
          body: invocation,
          requestId,
        }),
      )
        .invoke(invocation)
        .catch((cause: unknown) => {
          throw sent?.lostAfter(cause) ?? cause;
        })
        .finally(() => sent?.answered());
    };
    const invoke: CuratedConnection['invoke'] = async (...request) => {
      const replied = await reply(...request);
      return replied.kind === 'normalized-result' ? replied.output : replied;
    };
    const sign = (input: ChallengeSignatureInput): string =>
      Buffer.from(
        key.sign(
          decisionChallengeSigningBytes({
            challengeId: input.challengeId,
            challenge: decisionChallengeBytes(input.challenge),
            operation: input.operation,
            materialVersions: input.materialVersions,
            humanId,
            admissionEpoch: challenge.admissionEpoch,
            runtimeInstanceId: session.runtimeInstanceId,
          }),
        ),
      ).toString('base64url');
    const beginFreshChallenge = async (
      operation: string,
      materialVersions: Readonly<Record<string, number>>,
    ): Promise<unknown> => {
      const payload = canonicalJsonBytes({ operation, materialVersions });
      const requestId = `challenge-${randomBytes(12).toString('hex')}`;
      lastRequestId = requestId;
      const { use, ...proof } = sessionProof(
        CHALLENGE_BEGIN_METHOD,
        payload,
        `challenge-proof-${randomBytes(12).toString('hex')}`,
      );
      const ceremony = {
        method: DECISION_CHALLENGE_BEGIN_METHOD,
        payload: {
          operation,
          materialVersions,
          payload: Buffer.from(payload).toString('base64url'),
          proof: { ...proof, methodId: use.methodId },
        },
      };
      const result = await openInstallationClient(
        endpoint,
        humanSessionCredential({
          key,
          runtimeInstanceId: session.runtimeInstanceId,
          sessionId: session.sessionId,
          method: ceremony.method,
          body: ceremony,
          requestId,
        }),
      ).ceremony(ceremony);
      return result.payload;
    };
    const sessionProof = (methodId: string, payload: Uint8Array, requestId: string) => {
      const clientTimestamp = new Date().toISOString();
      const fields = {
        runtimeInstanceId: session.runtimeInstanceId,
        sessionId: session.sessionId,
        use: { kind: 'method' as const, methodId },
        payloadDigest: createHash('sha256').update(payload).digest('hex'),
        requestId,
        clientTimestamp,
      };
      return {
        ...fields,
        signature: Buffer.from(key.sign(sessionProofSigningBytes(fields))).toString('base64url'),
      };
    };
    return {
      session: {
        humanId,
        sessionId: session.sessionId,
        runtimeInstanceId: session.runtimeInstanceId,
      },
      lastRequestId: () => lastRequestId,
      client,
      capabilities,
      invoke,
      reply,
      wait: async ({ recordType, recordId, lastObservedVersion, durationMs }) => {
        const requestId = `wait-${randomBytes(12).toString('hex')}`;
        lastRequestId = requestId;
        const request = WaitRequestSchema.parse({
          record: {
            revision: DURABLE_RECORD_REFERENCE_ENVELOPE_REVISION,
            kind: 'durable-record-reference',
            recordType,
            recordId,
          },
          lastObservedVersion: {
            revision: RECORD_VERSION_ENVELOPE_REVISION,
            kind: 'record-version',
            value: lastObservedVersion,
          },
          durationMs,
          requestId,
        });
        return openInstallationClient(
          endpoint,
          humanSessionCredential({
            key,
            runtimeInstanceId: session.runtimeInstanceId,
            sessionId: session.sessionId,
            method: 'client.record.wait',
            body: request,
            requestId,
          }),
        ).wait(request);
      },
      beginFreshChallenge,
      decisionSignature: sign,
      sessionProof,
    };
  });

const botTokenReadLimit = 512;

const botTokenAdvice = 'Pass the bot token with --bot-token-fd.';

const botTokenTerminalRefusals = {
  unavailable: `A protected terminal is required to type the bot token. ${botTokenAdvice}`,
  unreadable: `The terminal could not be read. ${botTokenAdvice}`,
} as const satisfies TerminalRefusals;

const botTokenInputRefusals = {
  descriptorUnreadable: 'The --bot-token-fd descriptor could not be read.',
  stdinUnreadable: `The bot token could not be read. ${botTokenAdvice}`,
} as const satisfies InputRefusals;

const confirmedAtTerminal = (
  runtime: IntegrationRuntime,
  steps: readonly ConsentStep[],
): Effect.Effect<ConsentOutcome> =>
  Effect.map(
    askConsent(
      {
        stderr: runtime.stderr,
        input: { stdin: runtime.stdin, stdinIsTTY: runtime.stdinIsTTY },
      },
      () => oneScreen(steps),
    ),
    consentOutcomeOf,
  );

const consentSteps = (steps: readonly MessagingConsentStep[]): readonly ConsentStep[] =>
  steps.map((step) =>
    step.kind === 'yes-no'
      ? { shown: step.prompt, accepts: (answer) => /^y(?:es)?$/iu.test(answer), echo: 'yes' }
      : phraseStep({ shown: step.prompt, phrase: step.phrase }),
  );

export const messagingRuntime = (
  runtime: IntegrationRuntime,
  connection: MessagingConnection,
  gate: MarkerGate,
): MessagingRuntime => ({
  stdout: runtime.stdout,
  stderr: runtime.stderr,
  connection,
  interactive: runtime.stdinIsTTY,
  now: () => Date.now(),
  readBotToken: (fd) =>
    readRuledCommandSecret({
      stdin: runtime.stdin,
      env: runtime.env,
      markerGate: gate,
      stderr: runtime.stderr,
      stdinIsTTY: runtime.stdinIsTTY,
      secretFd: fd,
      login: false,
      prompt: 'Telegram bot token: ',
      readFileDescriptor: runtime.readFileDescriptor,
      readLimit: botTokenReadLimit,
      terminalRefusals: botTokenTerminalRefusals,
      inputRefusals: botTokenInputRefusals,
    }),
  confirmSteps: (steps) => confirmedAtTerminal(runtime, consentSteps(steps)),
});

const relayAdmissionReadLimit = 1_024;

const relayAdmissionPrompts = {
  'shared-secret': { prompt: 'Relay shared secret: ', flag: '--shared-secret-fd' },
  'admission-token': { prompt: 'Relay admission token: ', flag: '--admission-token-fd' },
} as const;

export const relayRuntime = (
  runtime: IntegrationRuntime,
  connection: CuratedConnection,
  gate: MarkerGate,
): RelayRuntime => ({
  stdout: runtime.stdout,
  stderr: runtime.stderr,
  connection,
  interactive: runtime.stdinIsTTY,
  terminalColumns: isTerminalOutput(runtime.stderr) ? screenOf(runtime.stderr).columns : undefined,
  now: () => Date.now(),
  ...phonePageSettings(runtime),
  readAdmission: ({ fd, kind }) => {
    const { prompt, flag } = relayAdmissionPrompts[kind];
    return readRuledCommandSecret({
      stdin: runtime.stdin,
      env: runtime.env,
      markerGate: gate,
      stderr: runtime.stderr,
      stdinIsTTY: runtime.stdinIsTTY,
      secretFd: fd,
      login: false,
      prompt,
      readFileDescriptor: runtime.readFileDescriptor,
      readLimit: relayAdmissionReadLimit,
      terminalRefusals: {
        unavailable: `A protected terminal is required to type it. Pass it with ${flag}.`,
        unreadable: `The terminal could not be read. Pass it with ${flag}.`,
      },
      inputRefusals: {
        descriptorUnreadable: `The ${flag} descriptor could not be read.`,
        stdinUnreadable: `It could not be read. Pass it with ${flag}.`,
      },
    });
  },
  confirmSteps: (steps) => confirmedAtTerminal(runtime, consentSteps(steps)),
});

const curatedRuntime = (
  runtime: IntegrationRuntime,
  connection: CuratedConnection | Promise<CuratedConnection>,
  gate: MarkerGate,
): ConnectionsRuntime => ({
  stdout: runtime.stdout,
  stderr: runtime.stderr,
  env: runtime.env,
  platform: runtime.platform,
  input: {
    stdin: runtime.stdin,
    stdinIsTTY: runtime.stdinIsTTY,
    readFileDescriptor: runtime.readFileDescriptor,
    env: runtime.env,
    markerGate: gate,
  },
  connect: () => connection,
  writeDescriptor: (fd, value) => {
    writeAllSync(fd, value);
  },
});

export const registerAuditCommands = (
  program: Command,
  bind: CuratedBinder<CuratedCommand>,
  auditExportDirectory: () => string | undefined = () => undefined,
): void => {
  const audit = program.command('audit').description('Read and export audit evidence');
  bind(
    audit
      .command('read')
      .option('--limit <n>')
      .option('--cursor <cursor>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      const limit = source.limit === undefined ? undefined : descriptor(text(source.limit));
      if (source.limit !== undefined && (limit === undefined || limit < 1 || limit > 50)) {
        throw new Error('--limit must be an integer from 1 to 50.');
      }
      return {
        command: { kind: 'audit-read', limit, cursor: text(source.cursor) },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
  bind(audit.command('verify').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'audit-verify' },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
  bind(audit.command('export').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'audit-export', exportDirectory: auditExportDirectory() },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
};

const auditExportDirectoryOf = (runtime: IntegrationRuntime): string | undefined => {
  const layout = installationLayoutOf(runtime);
  return layout.kind === 'located'
    ? path.join(layout.stateDirectory, AUDIT_EXPORT_DIRECTORY_NAME)
    : undefined;
};

const auditChainBrokenExitCode = integrationExitCodes.rejection;

const auditVerify = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const result = yield* changeState(
      connection,
      succeededOrReported,
      auditVerifyContract.operationId,
      {},
    );
    const verified = record(result);
    if (verified === undefined || containsSecretField(result)) return malformed(runtime);
    output(runtime, result);
    const exitCode = contractExitCode(auditVerifyContract, result);
    return exitCode === integrationExitCodes.success && verified.kind === 'broken'
      ? auditChainBrokenExitCode
      : exitCode;
  });

const auditExport = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
  exportDirectory: string | undefined,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const result = yield* changeState(
      connection,
      succeededOrReported,
      auditExportContract.operationId,
      {},
    );
    const exported = record(result);
    if (exported === undefined || containsSecretField(result)) return malformed(runtime);
    output(
      runtime,
      exported.kind === 'exported' && exportDirectory !== undefined
        ? { ...exported, exportDirectory }
        : exported,
    );
    return contractExitCode(auditExportContract, result);
  });

const reportCuratedFailure = (runtime: IntegrationRuntime, cause: Cause.Cause<unknown>): number => {
  const failure = Cause.squash(cause);
  return failure instanceof CuratedLoginRejected || failure instanceof AgentReadRefused
    ? reportCommandFailure(runtime, integrationExitCodes.rejection, failure.message)
    : reportTransportError({
        runtime,
        cause: failure,
        secret: undefined,
        requestId: generatedRequestId(),
        idempotencyKey: undefined,
      });
};

const ownerSelectionCheck: LostAnswerAdvice = { kind: 'check-state', check: 'stendar doctor' };

const lostRecoveryCheck = (input: {
  readonly human: string;
  readonly attemptId: string;
  readonly keptKey: boolean;
}): LostAnswerAdvice => ({ kind: 'recovery-attempt', ...input });

const startLockFailureCodes = {
  'start-lock-unavailable': startLockUnavailableCode,
  'start-lock-release-failed': startLockReleaseFailedCode,
} as const;

const reportStartLockFailure = (
  runtime: IntegrationRuntime,
  result: StartLockUnavailable | StartLockReleaseFailed,
): void => {
  reportCommandFailure(runtime, integrationExitCodes.protocolError, result.detail, {
    failureCode: startLockFailureCodes[result.kind],
  });
};

const userUnlockStep = 'Run `stendar daemon unlock` at a terminal and type the unlock passphrase.';

const lockedStartTakesNoSecret =
  'A locked start reads no unlock passphrase. Run `stendar daemon start --locked` on its own, then `stendar daemon unlock` at a terminal.';

const systemStartsLocked =
  'The system service starts locked without a stored unlock key. Run `sudo stendar daemon start`, then `sudo stendar daemon unlock` at a terminal.';

const startLockedWithoutTerminal =
  'To start the daemon without a terminal, run `stendar daemon start --locked`, then `stendar daemon unlock` at a terminal.';

const unlockWithoutDaemon =
  'The daemon is not running. Run `stendar daemon start`, or `stendar daemon start --locked` and then `stendar daemon unlock`.';

const runningUnlocked =
  'The daemon already runs unlocked, and `--locked` does not lock a running daemon. To run it locked, run `stendar daemon stop`, then `stendar daemon start --locked`.';

const unlockFailedRelocked =
  'The daemon did not unlock, and it is locked again. Run `stendar daemon unlock` to try again.';

const unlockNotResponding =
  'The recorded daemon process runs but neither answers nor holds the lock, so nothing was unlocked. Run `stendar doctor` for the next step.';

const unlockRecordUnreadable =
  'The daemon run record cannot be read, so nothing was unlocked. Run `stendar doctor` for the next step.';

const daemonLogAdvice = (runtime: IntegrationRuntime): string => {
  const layout = installationLayoutOf(runtime);
  return layout.kind === 'located'
    ? `The daemon log ${daemonLogPath(layout.stateDirectory)} gives the reason.`
    : '';
};

const cardScopeWarning = (scopes: readonly string[]): string | undefined =>
  holdsCardScope(scopes) ? agentComputerCardScopeWarning : undefined;

const agentComputerWarning = (command: CuratedCommand): string | undefined => {
  if (
    command.kind === 'proposals-review' ||
    (command.kind === 'proposals-decide' && command.decision.outcome === 'approved_once')
  ) {
    return agentComputerApproveWarning;
  }
  if (command.kind === 'agent-card-approvals-set' && command.request.kind === 'on') {
    return agentComputerCardScopeWarning;
  }
  return command.kind === 'credential-issue' ? cardScopeWarning(command.scopes) : undefined;
};

const mcpRemoteWarning = (command: McpRemoteCommand): string | undefined =>
  command.kind === 'mcp-remote-add' ? cardScopeWarning(command.scopes) : undefined;

const noWarning = (): undefined => undefined;

const recoveryCodeSetOption = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && isRecoveryCodeSetId(value)) return value;
  throw new Error(
    '--set must be a recovery-code set ID, as stendar recovery-codes show prints it.',
  );
};

export const registerCuratedCommands = (program: Command, runtime: IntegrationRuntime): void => {
  const asHuman = <C>(
    prepared: { readonly command: C; readonly secretFd?: number | undefined },
    options: unknown,
    execute: (
      command: C,
      connection: MessagingConnection,
      gate: MarkerGate,
    ) => Effect.Effect<number, unknown>,
  ): Effect.Effect<number, unknown> =>
    withProcessSessionKey((key) =>
      Effect.gen(function* () {
        const gate = markerGate();
        const connection = yield* connectCuratedRuntime(
          runtime,
          key,
          prepared.secretFd,
          automationRequested(options),
          gate,
        );
        return yield* execute(prepared.command, connection, gate);
      }).pipe(Effect.scoped),
    );
  const binder =
    <C>(
      execute: (
        command: C,
        connection: MessagingConnection,
        gate: MarkerGate,
      ) => Effect.Effect<number, unknown>,
      options: {
        readonly warning?: (command: C) => string | undefined;
      } = {},
    ): CuratedBinder<C> =>
    (command, prepare) => {
      command.addOption(automationOption()).action(async (...args: unknown[]) => {
        let prepared: ReturnType<typeof prepare>;
        try {
          prepared = prepare(...args);
        } catch (cause) {
          reportCommandFailure(
            runtime,
            integrationExitCodes.rejection,
            cause instanceof Error ? cause.message : 'Invalid command.',
          );
          return;
        }
        const warned = (options.warning ?? noWarning)(prepared.command);
        if (warned !== undefined && onAgentComputer(runtime)) {
          runtime.stderr.write(`${warned}\n`);
        }
        await runCurated(asHuman(prepared, command.opts(), execute));
      });
    };
  const runCurated = async (program: Effect.Effect<number, unknown>): Promise<void> => {
    const reported = program.pipe(
      Effect.catchCause((cause) => Effect.sync(() => reportCuratedFailure(runtime, cause))),
    );
    runtime.setExitCode(await Effect.runPromise(exitingOnTermination(reported)));
  };
  const readBinder =
    <C>(
      execute: (command: C, connection: ReadConnection) => Effect.Effect<number, unknown>,
    ): CuratedBinder<C> =>
    (command, prepare) => {
      command
        .addOption(automationOption())
        .addOption(agentCredentialOption())
        .action(async (...args: unknown[]) => {
          let prepared: ReturnType<typeof prepare>;
          let credential: AgentCredentialName | undefined;
          try {
            prepared = prepare(...args);
            credential = agentCredentialOf(command.opts());
          } catch (cause) {
            reportCommandFailure(
              runtime,
              integrationExitCodes.rejection,
              cause instanceof Error ? cause.message : 'Invalid command.',
            );
            return;
          }
          const agentName = credential;
          await runCurated(
            agentName === undefined
              ? asHuman(prepared, command.opts(), execute)
              : Effect.flatMap(
                  Effect.tryPromise({
                    try: () =>
                      connectAgentReader({
                        platform: runtime.platform,
                        env: runtime.env,
                        name: agentName,
                      }),
                    catch: (cause) => cause,
                  }),
                  (connection) => execute(prepared.command, connection),
                ),
          );
        });
    };
  const bind = binder<CuratedCommand>(
    (command, connection, gate) =>
      Effect.tryPromise({
        try: () => executeCuratedCommand(command, curatedRuntime(runtime, connection, gate)),
        catch: (cause) => cause,
      }),
    { warning: agentComputerWarning },
  );
  const bindMessaging = binder<MessagingCommand>((command, connection, gate) =>
    runMessagingCommand(command, messagingRuntime(runtime, connection, gate)),
  );
  const bindRelay = binder<RelayCommand>((command, connection, gate) =>
    runRelayCommand(command, relayRuntime(runtime, connection, gate)),
  );
  const bindMessagingRead = readBinder<MessagingReadCommand>((command, connection) =>
    runMessagingReadCommand(command, {
      stdout: runtime.stdout,
      stderr: runtime.stderr,
      connection,
    }),
  );
  const bindRelayRead = readBinder<RelayReadCommand>((command, connection) =>
    runRelayReadCommand(command, {
      stdout: runtime.stdout,
      stderr: runtime.stderr,
      connection,
      ...phonePageSettings(runtime),
    }),
  );
  const credential = program.command('credential').description('Manage credentials');
  bind(
    credential
      .command('issue')
      .requiredOption('--kind <agent|automation>')
      .requiredOption('--name <name>')
      .requiredOption('--scope <scope...>')
      .option('--expires-in <duration>')
      .option('--secret-fd <fd>')
      .option('--output-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      if (source.kind !== 'agent' && source.kind !== 'automation') {
        throw new Error('--kind must be agent or automation.');
      }
      return {
        command: {
          kind: 'credential-issue',
          principalKind: source.kind,
          name: text(source.name) ?? '',
          scopes: Array.isArray(source.scope)
            ? source.scope.filter((entry): entry is string => typeof entry === 'string')
            : [],
          expiresIn: text(source.expiresIn),
          secretOutput: secretOutputFor(source.outputFd, runtime.stderr, {
            kind: 'apart-from-standard-streams',
          }),
        },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
  bind(credential.command('list').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'credential-list' },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
  bind(credential.command('revoke <id>').option('--secret-fd <fd>'), (id, options) => ({
    command: { kind: 'credential-revoke', credentialId: text(id) ?? '' },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
  registerAgentCardApprovalsCommands(credential, bind);
  const requests = program.command('requests').description('Manage control-change requests');
  bind(requests.command('list').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'requests-list' },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
  bind(requests.command('show <id>').option('--secret-fd <fd>'), (id, options) => ({
    command: { kind: 'requests-show', requestId: text(id) ?? '' },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
  bind(requests.command('receipt <id>').option('--secret-fd <fd>'), (id, options) => ({
    command: { kind: 'requests-receipt', requestId: text(id) ?? '' },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
  bind(
    requests
      .command('decide <id>')
      .option('--accept')
      .option('--reject')
      .option(noLimitConfirmations.perActionNotional.flag)
      .option(noLimitConfirmations.rollingNotional.flag)
      .option(noLimitConfirmations.rollingCount.flag)
      .option('--secret-fd <fd>')
      .option('--output-fd <fd>'),
    (id, options) => {
      const source = record(options) ?? {};
      const accept = source.accept === true;
      const reject = source.reject === true;
      if (accept === reject) {
        throw new Error('Choose exactly one of --accept or --reject.');
      }
      return {
        command: {
          kind: 'requests-decide',
          requestId: text(id) ?? '',
          outcome: reject ? 'rejected' : 'accepted',
          secretOutput: secretOutputFor(source.outputFd, runtime.stderr, {
            kind: 'apart-from-standard-streams',
          }),
          confirmedNoLimit: confirmedNoLimitFields(source),
        },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
  const routes = program.command('routes').description('Manage approval routes');
  bind(routes.command('list').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'routes-list' },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
  bind(
    routes
      .command('set')
      .command('global')
      .requiredOption('--primary <self>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      if (source.primary !== 'self') throw new Error('--primary must be self.');
      return {
        command: { kind: 'routes-set-global-self' },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
  bind(routes.command('history <selector>').option('--secret-fd <fd>'), (selector, options) => ({
    command: { kind: 'routes-history', selector: text(selector) ?? '' },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
  const recoveryCodes = program.command('recovery-codes').description('Manage recovery codes');
  bind(recoveryCodes.command('show').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'recovery-codes-show' },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
  bind(recoveryCodes.command('replace').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'recovery-codes-replace' },
    secretFd: descriptor(text(record(options)?.secretFd)),
  }));
  bind(
    recoveryCodes.command('invalidate').option('--set <set-id>').option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: { kind: 'recovery-codes-invalidate', setId: recoveryCodeSetOption(source.set) },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
  program
    .command('recover')
    .description('Recover an authenticator with a recovery code')
    .option(
      '--code-fd <fd>',
      'read the recovery code from this descriptor instead of asking for it',
    )
    .option('--replacement-fd <fd>')
    .option('--human <id>')
    .option('--authenticator <id>')
    .option('--revoke <id...>')
    .option('--attempt <id>')
    .option('--receipt')
    .option('--client-key-fd <fd>')
    .option('--write-client-key-fd <fd>')
    .addOption(automationOption())
    .action(async (options) => {
      const source = record(options) ?? {};
      const receiptOnly = source.receipt === true;
      const refuse = (message: string): void => {
        reportCommandFailure(runtime, integrationExitCodes.rejection, message);
      };
      const codeFd = givenDescriptor(source.codeFd);
      const replacementFd = givenDescriptor(source.replacementFd);
      const clientKeyFd = givenDescriptor(source.clientKeyFd);
      const writeClientKeyFd = givenDescriptor(source.writeClientKeyFd);
      if (codeFd === 'malformed') {
        refuse('--code-fd must be a file descriptor number.');
        return;
      }
      if (replacementFd === 'malformed') {
        refuse('--replacement-fd must be a file descriptor number.');
        return;
      }
      if (clientKeyFd === 'malformed') {
        refuse('--client-key-fd must be a file descriptor number.');
        return;
      }
      if (writeClientKeyFd === 'malformed') {
        refuse('--write-client-key-fd must be a file descriptor number.');
        return;
      }
      if (!receiptOnly && codeFd === undefined && !runtime.stdinIsTTY) {
        refuse(
          'stendar recover asks for a recovery code at a terminal. Run it at a terminal, or pass the code with --code-fd <fd>.',
        );
        return;
      }
      const endpoint = locateInstallationEndpoint({
        platform: runtime.platform,
        env: runtime.env,
      });
      const stored = endpoint.kind === 'located' ? readValidatedStoredHumanId(endpoint) : undefined;
      const human =
        text(source.human) ?? (stored?.kind === 'present' ? stored.record.humanId : undefined);
      if (endpoint.kind !== 'located' || human === undefined) {
        reportCommandFailure(
          runtime,
          integrationExitCodes.protocolError,
          endpoint.kind === 'unreadable-profile-record'
            ? unreadableProfileRecordText(endpoint.path)
            : 'Recovery requires an enrolled human and installation.',
        );
        return;
      }
      const gate = markerGate();
      const recoveryCode = receiptOnly
        ? undefined
        : await Effect.runPromise(readRecoveryCode(runtime, { codeFd, gate }));
      if (recoveryCode?.kind === 'rejected') {
        reportCommandFailure(runtime, integrationExitCodes.rejection, recoveryCode.message);
        return;
      }
      const compactCode = recoveryCode?.code ?? '';
      const replacement = receiptOnly
        ? undefined
        : await Effect.runPromise(
            readNewLoginPassphrase({
              source: runtime,
              secretFd: replacementFd,
              readLimit: loginPassphraseReadLimit,
              automation: automationRequested(source),
              confirm: runtime.stdinIsTTY,
              markerGate: gate,
            }),
          );
      if (replacement?.kind === 'rejected') {
        reportCommandFailure(
          runtime,
          integrationExitCodes.rejection,
          replacement.message === unreadableSecretDescriptorMessage
            ? 'The replacement descriptor could not be read.'
            : replacement.message,
        );
        return;
      }
      const wipeReplacement = (): void => replacement?.wipe();
      const replacementPassphrase = replacement?.reveal((passphrase) => passphrase) ?? '';
      const encoded = receiptOnly
        ? { kind: 'encoded' as const, bytes: new Uint8Array(), normalizedSecret: '' }
        : encodePassphrase(replacementPassphrase);
      if (encoded.kind !== 'encoded') {
        wipeReplacement();
        reportCommandFailure(runtime, integrationExitCodes.rejection, 'Recovery input is invalid.');
        return;
      }
      const namedAuthenticatorId = text(source.authenticator) ?? human;
      const revokedAuthenticatorIds = Array.isArray(source.revoke)
        ? source.revoke.filter((entry): entry is string => typeof entry === 'string')
        : [namedAuthenticatorId];
      const attemptId = text(source.attempt) ?? `recovery-${randomBytes(16).toString('hex')}`;
      const keyMaterial =
        clientKeyFd === undefined
          ? generateProcessSessionKeyPkcs8()
          : clientKeyMaterial(
              Secret.adopt(runtime.readFileDescriptor({ fd: clientKeyFd, limit: 512 })),
            );
      const encodedBytes = encoded.bytes;
      const reportRecovered = (recovered: Exit.Exit<unknown, unknown>): void => {
        if (recovered._tag === 'Failure') {
          const failure = Cause.squash(recovered.cause);
          if (failure instanceof InvocationOutcomeUnknown) {
            reportOutcomeUnknownFailure(runtime, {
              requestId: generatedRequestId(),
              unknown: failure,
              advice: lostRecoveryCheck({
                human,
                attemptId,
                keptKey: clientKeyFd !== undefined || writeClientKeyFd !== undefined,
              }),
              attemptId,
            });
            return;
          }
          reportCuratedFailure(runtime, recovered.cause);
          return;
        }
        const resultKind = record(recovered.value)?.kind;
        reportResult(
          runtime,
          resultKind === 'recovered' || resultKind === 'receipt'
            ? integrationExitCodes.success
            : integrationExitCodes.rejection,
          recovered.value,
        );
      };
      await Effect.runPromise(
        exitingOnTermination(
          Effect.exit(
            withProcessSessionKeyPkcs8(keyMaterial, (key) =>
              withRecoverySecretCleanup({ wipeReplacement, encodedBytes, keyMaterial }, () =>
                Effect.gen(function* () {
                  if (!receiptOnly && writeClientKeyFd !== undefined) {
                    yield* Effect.sync(() => {
                      const value = `${Buffer.from(keyMaterial).toString('base64url')}\n`;
                      writeAllSync(writeClientKeyFd, value);
                    });
                  }
                  if (source.receipt === true) {
                    const signature = key.sign(
                      recoveryReceiptSigningBytes({ attemptId, humanId: human }),
                    );
                    return yield* Effect.tryPromise({
                      try: async () =>
                        (
                          await openInstallationClient(endpoint).ceremony({
                            method: AUTHENTICATOR_RECOVERY_RECEIPT_METHOD,
                            payload: {
                              humanId: human,
                              attemptId,
                              clientPublicKey: Buffer.from(key.publicKey).toString('base64url'),
                              signature: Buffer.from(signature).toString('base64url'),
                            },
                          })
                        ).payload,
                      catch: (cause) => cause,
                    });
                  }
                  const begin = yield* Effect.tryPromise({
                    try: () =>
                      openInstallationClient(endpoint).ceremony({
                        method: AUTHENTICATOR_RECOVERY_BEGIN_METHOD,
                        payload: {
                          humanId: human,
                          replacementPassphrase,
                          namedAuthenticatorId,
                          revokedAuthenticatorIds,
                          attemptId,
                          clientPublicKey: Buffer.from(key.publicKey).toString('base64url'),
                        },
                      }),
                    catch: (cause) => cause,
                  });
                  const begun = record(begin.payload);
                  if (
                    begun?.kind !== 'challenge' ||
                    typeof begun.challengeId !== 'string' ||
                    typeof begun.challenge !== 'string' ||
                    typeof begun.credentialVersion !== 'number' ||
                    typeof begun.revocationVersion !== 'number'
                  ) {
                    return begun ?? { kind: 'malformed' };
                  }
                  const signature = key.sign(
                    authenticatorRecoverySigningBytes({
                      challengeId: begun.challengeId,
                      challenge: Uint8Array.from(Buffer.from(begun.challenge, 'base64url')),
                      attemptId,
                      humanId: human,
                      namedAuthenticatorId,
                      expectedCredentialVersion: begun.credentialVersion,
                      expectedRevocationVersion: begun.revocationVersion,
                      revokedAuthenticatorIds,
                      recoveryCodeDigest: authenticatorRecoveryCommitment(compactCode),
                      replacementPassphraseDigest: authenticatorRecoveryCommitment(encodedBytes),
                    }),
                  );
                  const codeSignature = key.sign(
                    authenticatorRecoveryCompletionSigningBytes({
                      challengeId: begun.challengeId,
                      challenge: Uint8Array.from(Buffer.from(begun.challenge, 'base64url')),
                      attemptId,
                      humanId: human,
                      namedAuthenticatorId,
                      expectedCredentialVersion: begun.credentialVersion,
                      expectedRevocationVersion: begun.revocationVersion,
                      revokedAuthenticatorIds,
                      recoveryCodeDigest: authenticatorRecoveryCommitment(compactCode),
                      replacementPassphraseDigest: authenticatorRecoveryCommitment(encodedBytes),
                    }),
                  );
                  return yield* Effect.tryPromise({
                    try: async () => {
                      const recovering = { operationId: AUTHENTICATOR_RECOVERY_OPERATION };
                      const sent = beginChange(recovering, ({ unknown }) => {
                        reportOutcomeUnknownFailure(runtime, {
                          requestId: generatedRequestId(),
                          unknown,
                          advice: lostRecoveryCheck({
                            human,
                            attemptId,
                            keptKey: clientKeyFd !== undefined || writeClientKeyFd !== undefined,
                          }),
                          attemptId,
                        });
                      });
                      return (
                        await openInstallationClient(endpoint)
                          .ceremony({
                            method: AUTHENTICATOR_RECOVERY_OPERATION,
                            payload: {
                              humanId: human,
                              code: compactCode,
                              replacementPassphrase,
                              namedAuthenticatorId,
                              revokedAuthenticatorIds,
                              expectedCredentialVersion: begun.credentialVersion,
                              expectedRevocationVersion: begun.revocationVersion,
                              challengeId: begun.challengeId,
                              challenge: begun.challenge,
                              attemptId,
                              clientPublicKey: Buffer.from(key.publicKey).toString('base64url'),
                              signature: Buffer.from(signature).toString('base64url'),
                              codeSignature: Buffer.from(codeSignature).toString('base64url'),
                            },
                          })
                          .catch((cause: unknown) => {
                            throw sent.lostAfter(cause) ?? cause;
                          })
                          .finally(() => sent.answered())
                      ).payload;
                    },
                    catch: (cause) => cause,
                  });
                }),
              ),
            ),
          ).pipe(Effect.map(reportRecovered)),
        ),
      );
    });
  registerAuditCommands(program, bind, () => auditExportDirectoryOf(runtime));
  const owner = program.command('owner').description('Manage the installation owner');
  registerOwnerAssociationsCommands(owner, bind);
  owner
    .command('select')
    .description(
      "Make yourself the owner of an installation whose owner is unresolved, with a fresh login and one of your recovery codes, or with the daemon's selection proof when you have no unused codes",
    )
    .option('--code-fd <fd>')
    .option('--state-proof')
    .option('--member <id>')
    .option('--secret-fd <fd>')
    .addOption(automationOption())
    .action(async (options) => {
      const source = record(options) ?? {};
      const secretText = text(source.secretFd);
      const secretFd = descriptor(secretText);
      if (secretText !== undefined && secretFd === undefined) {
        reportCommandFailure(
          runtime,
          integrationExitCodes.rejection,
          '--secret-fd must be a file descriptor number.',
        );
        return;
      }
      const codeFd = descriptor(text(source.codeFd));
      const useStateProof = source.stateProof === true;
      if ((codeFd === undefined) === !useStateProof) {
        reportCommandFailure(
          runtime,
          integrationExitCodes.rejection,
          "Owner selection reads one of your recovery codes from --code-fd, or the daemon's selection proof with --state-proof. Give exactly one.",
        );
        return;
      }
      let secret: OwnerSelectionSecret;
      if (codeFd === undefined) {
        const proof = readOwnerSelectionProof({
          platform: runtime.platform,
          env: runtime.env,
        });
        if (proof.kind !== 'read') {
          reportCommandFailure(runtime, integrationExitCodes.rejection, proof.detail);
          return;
        }
        secret = { kind: 'state-proof', proof: proof.proof };
      } else {
        const codeBuffer = runtime.readFileDescriptor({
          fd: codeFd,
          limit: 256,
        });
        const code = canonicalRecoveryCode(codeBuffer.toString('utf8').trim());
        codeBuffer.fill(0);
        if (code === undefined) {
          reportCommandFailure(
            runtime,
            integrationExitCodes.rejection,
            malformedRecoveryCodeMessage,
          );
          return;
        }
        secret = { kind: 'recovery-code', code };
      }
      await runCurated(
        withProcessSessionKey((key) =>
          Effect.gen(function* () {
            const connection = yield* connectCuratedRuntime(
              runtime,
              key,
              secretFd,
              automationRequested(options),
              markerGate(),
              text(source.member),
            );
            const endpoint = locateInstallationEndpoint({
              platform: runtime.platform,
              env: runtime.env,
            });
            if (endpoint.kind !== 'located') {
              return yield* Effect.fail(new Error(installationPathsDetail(endpoint)));
            }
            return yield* selectOwner(runtime, {
              session: connection.session,
              sessionProof: connection.sessionProof,
              secret,
              rememberOwner: (ownerId) => rememberSelectedOwner(endpoint, ownerId),
              ceremony: async (body) => {
                const sent = beginChange({ operationId: OWNER_SELECT_METHOD }, ({ unknown }) => {
                  reportOutcomeUnknownFailure(runtime, {
                    requestId: generatedRequestId(),
                    unknown,
                    advice: ownerSelectionCheck,
                  });
                });
                return (
                  await openInstallationClient(
                    endpoint,
                    humanSessionCredential({
                      key,
                      runtimeInstanceId: connection.session.runtimeInstanceId,
                      sessionId: connection.session.sessionId,
                      method: body.method,
                      body,
                      requestId: `owner-select-envelope-${randomBytes(12).toString('hex')}`,
                    }),
                  )
                    .ceremony(body)
                    .catch((cause: unknown) => {
                      throw sent.lostAfter(cause) ?? cause;
                    })
                    .finally(() => sent.answered())
                ).payload;
              },
            }).pipe(
              Effect.catchIf(
                (cause): cause is InvocationOutcomeUnknown =>
                  cause instanceof InvocationOutcomeUnknown,
                (unknown) =>
                  Effect.sync(() =>
                    reportOutcomeUnknownFailure(runtime, {
                      requestId: generatedRequestId(),
                      unknown,
                      advice: ownerSelectionCheck,
                    }),
                  ),
              ),
            );
          }).pipe(Effect.scoped),
        ),
      );
    });
  const humanLogin: DoctorLogin = (key, secretFd, automation) =>
    connectCuratedRuntime(runtime, key, secretFd, automation, markerGate());
  registerDoctorCommand(program, runtime, (key, secretFd, automation) =>
    Effect.mapError(humanLogin(key, secretFd, automation), (error) =>
      !runtime.stdinIsTTY &&
      error instanceof CuratedLoginRejected &&
      error.message === loginPassphraseRefusals.terminalRequired
        ? doctorLoginTerminalRequired
        : error,
    ),
  );
  registerSupportBundleCommand(program, runtime, {
    login: humanLogin,
    daemonAnswers: daemonAnswersLiveness,
  });
  const daemon =
    program.commands.find((command) => command.name() === 'daemon') ??
    program.command('daemon').description('Manage the composed daemon process');
  daemon
    .command('start')
    .option('--unlock-secret-fd <fd>', 'Read the unlock passphrase from a file descriptor')
    .option(
      '--locked',
      'Start the daemon locked without the unlock passphrase, then unlock it with stendar daemon unlock',
    )
    .addOption(automationOption())
    .action(async (options) => {
      const named = text(record(options)?.unlockSecretFd);
      const locked = record(options)?.locked === true;
      if (locked && (named !== undefined || automationRequested(options))) {
        reportCommandFailure(runtime, integrationExitCodes.rejection, lockedStartTakesNoSecret);
        return;
      }
      const unlockSecretFd = descriptor(named);
      if (named !== undefined && unlockSecretFd === undefined) {
        reportCommandFailure(
          runtime,
          integrationExitCodes.rejection,
          invalidUnlockDescriptorMessage,
        );
        return;
      }
      if (installationProfileOf(runtime) === 'system') {
        if (locked) {
          reportCommandFailure(runtime, integrationExitCodes.rejection, systemStartsLocked);
          return;
        }
        await startSystemDaemon(runtime, unlockSecretFd);
        return;
      }
      const base = { platform: runtime.platform, env: runtime.env, host: hostFactsOf(runtime) };
      const result = await Effect.runPromise(
        startRecordedDaemon(
          locked
            ? { ...base, locked: true }
            : {
                ...base,
                readUnlockPassphrase: readUnlockPassphrase({
                  source: runtime,
                  unlockSecretFd,
                  confirm: false,
                  automation: automationRequested(options),
                }),
              },
        ),
      );
      if (result.kind === 'rejected') {
        reportCommandFailure(
          runtime,
          integrationExitCodes.rejection,
          result.message === loginPassphraseRefusals.terminalRequired
            ? `${result.message}\n${startLockedWithoutTerminal}`
            : result.message,
        );
        return;
      }
      if (result.kind === 'not-set-up') {
        reportCommandFailure(runtime, integrationExitCodes.rejection, notSetUpMessage(result), {
          failureCode: 'not_set_up',
        });
        return;
      }
      if (result.kind === 'start-failed') {
        reportCommandFailure(
          runtime,
          result.reason === 'unlock_passphrase_rejected'
            ? integrationExitCodes.rejection
            : integrationExitCodes.protocolError,
          startFailedMessage(result),
          { failureCode: result.reason },
        );
        return;
      }
      if (result.kind === 'start-lock-unavailable' || result.kind === 'start-lock-release-failed') {
        reportStartLockFailure(runtime, result);
        return;
      }
      if (result.kind === 'refused') {
        reportResult(runtime, integrationExitCodes.rejection, result);
        runtime.stderr.write(`${describeMountRefusal(result.refusal).message}\n`);
        return;
      }
      if (result.kind === 'running-unlocked') {
        reportCommandFailure(runtime, integrationExitCodes.rejection, runningUnlocked, {
          failureCode: 'running_unlocked',
        });
        return;
      }
      if (result.kind === 'running-locked') {
        reportCommandFailure(
          runtime,
          integrationExitCodes.rejection,
          `The daemon is running locked. ${userUnlockStep}`,
          { failureCode: 'runtime_locked' },
        );
        return;
      }
      reportResult(
        runtime,
        result.kind === 'unavailable'
          ? integrationExitCodes.protocolError
          : integrationExitCodes.success,
        result,
      );
      if (result.kind === 'locked' || result.kind === 'already-locked') {
        runtime.stderr.write(
          `The daemon is running locked and runs nothing yet. ${userUnlockStep}\n`,
        );
      }
    });
  daemon
    .command('unlock')
    .description('Type the unlock passphrase at the terminal to unlock a daemon that runs locked')
    .action(async () => {
      if (installationProfileOf(runtime) === 'system') {
        await unlockSystemDaemon(runtime);
        return;
      }
      const result = await Effect.runPromise(
        unlockRecordedDaemon({
          platform: runtime.platform,
          env: runtime.env,
          host: hostFactsOf(runtime),
          readUnlockPassphrase: readUnlockPassphrase({
            source: runtime,
            unlockSecretFd: undefined,
            confirm: false,
            automation: false,
          }),
          ...(runtime.spawnRelockedDaemon === undefined
            ? {}
            : { dependencies: { spawnLockedDaemon: runtime.spawnRelockedDaemon } }),
        }),
      );
      switch (result.kind) {
        case 'unlocked':
        case 'already-unlocked':
          reportResult(runtime, integrationExitCodes.success, result);
          return;
        case 'not-running':
          reportCommandFailure(runtime, integrationExitCodes.rejection, unlockWithoutDaemon, {
            failureCode: 'not_running',
          });
          return;
        case 'rejected':
          reportResult(runtime, integrationExitCodes.rejection, {
            kind: 'command-failed',
            code: 'UNLOCK_PASSPHRASE_REFUSED',
          });
          runtime.stderr.write(`${result.message}\n`);
          return;
        case 'not-responding':
          reportCommandFailure(runtime, integrationExitCodes.protocolError, unlockNotResponding, {
            failureCode: 'not_responding',
          });
          return;
        case 'record-unreadable':
          reportCommandFailure(
            runtime,
            integrationExitCodes.protocolError,
            unlockRecordUnreadable,
            { failureCode: 'record_unreadable' },
          );
          return;
        case 'unlock-failed':
          reportResult(runtime, integrationExitCodes.rejection, result);
          runtime.stderr.write(
            `${result.detail}\n${result.relocked ? unlockFailedRelocked : unlockFailedStopped(result)} ${daemonLogAdvice(runtime)}\n`,
          );
          return;
        case 'start-lock-unavailable':
        case 'start-lock-release-failed':
          reportStartLockFailure(runtime, result);
          return;
        case 'unavailable':
          reportResult(runtime, integrationExitCodes.protocolError, result);
          return;
        default:
          return result satisfies never;
      }
    });
  daemon.command('stop').action(async () => {
    const layout = installationLayoutOf(runtime);
    if (layout.kind === 'located' && layout.profile === 'system') {
      const refused = await refusedSystemCommand(runtime, 'daemon stop');
      if (!refused) await runSystemDaemonStop(runtime);
      return;
    }
    if (layout.kind !== 'located') {
      reportInvalidInstallationPaths(runtime, layout);
      return;
    }
    const host = hostFactsOf(runtime);
    const result = await Effect.runPromise(
      stopRecordedDaemon({
        stateDirectory: layout.stateDirectory,
        dependencies: {
          bootIdentity: host.bootIdentity,
          readStartTimeTicks: host.processStartTime,
        },
      }),
    );
    if (result.kind === 'start-lock-unavailable' || result.kind === 'start-lock-release-failed') {
      reportStartLockFailure(runtime, result);
      return;
    }
    reportResult(
      runtime,
      result.kind === 'stopped' || result.kind === 'not-running'
        ? integrationExitCodes.success
        : result.kind === 'unavailable'
          ? integrationExitCodes.protocolError
          : integrationExitCodes.rejection,
      result,
    );
  });
  daemon.command('status').action(async () => {
    if (installationProfileOf(runtime) === 'system') {
      await reportSystemDaemonStatus(runtime);
      return;
    }
    const endpoint = locateInstallationEndpoint({ platform: runtime.platform, env: runtime.env });
    const report = reportRecordedDaemonRun({
      platform: runtime.platform,
      env: runtime.env,
      host: hostFactsOf(runtime),
      live: endpoint.kind === 'located' && (await answersLiveness(endpoint)),
    });
    reportResult(
      runtime,
      report.runState === 'record_unreadable'
        ? integrationExitCodes.protocolError
        : integrationExitCodes.success,
      { kind: 'daemon-status', ...report },
    );
    if (report.runState === 'locked') {
      runtime.stderr.write(`The daemon is running locked and runs nothing. ${userUnlockStep}\n`);
    }
    if (endpoint.kind === 'unreadable-profile-record') {
      runtime.stderr.write(`${unreadableProfileRecordText(endpoint.path)}\n`);
    }
  });
  registerDiagnosticsCommands(program, runtime);
  registerActionsCommands(program, bind);
  registerProposalsCommands(program, bind);
  registerEmergencyCommands(program, bind);
  registerApprovalSettingsCommands(program, bind);
  registerMessagingCommands(program, bindMessaging, bindMessagingRead);
  registerRelayCommands(program, bindRelay, bindRelayRead);
  registerStandingAuthorizationsCommands(program, bind);
  registerPolicyCommands(program, bind);
  registerBooksCommands(program, bind);
  registerExchangeCommands(program, bind);
  registerCapabilityControlsCommands(program, bind);
  registerValuationCommands(program, bind);
  registerConnectionsCommands(
    program,
    binder<ConnectionsCommand>((command, connection, gate) =>
      Effect.tryPromise({
        try: () => executeCuratedCommand(command, curatedRuntime(runtime, connection, gate)),
        catch: (cause) => cause,
      }),
    ),
  );
  const mcp = registerMcpCommands(
    program,
    binder<McpSetupCommand>((command, connection) =>
      runMcpSetupCommand(command, {
        stdout: runtime.stdout,
        stderr: runtime.stderr,
        connection,
        now: () => Date.now(),
        credentialStore: (setup) =>
          setup.target.kind === 'agent-account'
            ? accountCredentialStore({
                ...setup.target.account,
                name: setup.name,
                path: setup.credentialFile.path,
              })
            : localCredentialStore(setup.credentialFile, nodeStateFileSystem),
        accounts: systemAgentAccounts(systemHostOf(runtime)),
        input: { stdin: runtime.stdin, stdinIsTTY: runtime.stdinIsTTY },
        clientConfig: nodeMcpClientHost({
          env: runtime.env,
          windowsMounts: windowsMountedLocations({
            platform: runtime.platform,
            host: hostFactsOf(runtime),
          }),
        }),
      }),
    ),
    {
      env: runtime.env,
      platform: runtime.platform,
      host: hostFactsOf(runtime),
      systemInstallation: systemHostOf(runtime).installed,
    },
  );
  registerMcpRemoteCommands(
    mcp,
    binder<McpRemoteCommand>(
      (command, connection) =>
        runMcpRemoteCommand(
          command,
          {
            stdout: runtime.stdout,
            stderr: runtime.stderr,
            connection,
            now: () => Date.now(),
            remoteStore: (remote) =>
              remote.holder.kind === 'agent-account'
                ? accountRemoteStore({
                    ...remote.holder.account,
                    name: remote.name,
                    path: remote.credentialFile.path,
                    tokenPath: remote.tokenFile.path,
                  })
                : localRemoteStore(remote.credentialFile, remote.tokenFile, nodeStateFileSystem),
            accounts: systemAgentAccounts(systemHostOf(runtime)),
            writeDescriptor: (fd, value) => {
              writeAllSync(fd, value);
            },
            writeServiceFile: (file, contents) => {
              mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
              const written = replaceStateFileSync({
                path: file,
                contents: Buffer.from(contents, 'utf8'),
                mode: 0o644,
              });
              if (written.kind === 'not-replaced') throw written.cause;
            },
          },
          runtime.env.HOME,
        ),
      { warning: mcpRemoteWarning },
    ),
    {
      env: runtime.env,
      platform: runtime.platform,
      stderr: runtime.stderr,
      systemInstallation: systemHostOf(runtime).installed,
    },
  );
};

const expiresAt = (duration: string | undefined): string | undefined => {
  if (duration === undefined) return undefined;
  const milliseconds = durationMilliseconds(duration);
  return milliseconds === undefined ? undefined : new Date(Date.now() + milliseconds).toISOString();
};

const secretOutputUnavailable = (runtime: CuratedRuntime): number => {
  output(runtime, { kind: 'command-failed', code: 'SECRET_OUTPUT_UNAVAILABLE' });
  runtime.stderr.write(
    'The credential secret is shown only on a terminal. Keep stderr on a terminal or pass --output-fd <fd>.\n',
  );
  return integrationExitCodes.rejection;
};

const credentialSecret = (credentialId: string, secret: string): ShownSecret => ({
  subject: joined(literal('The secret for credential '), token(credentialId)),
  keeping: literal(
    'Stendar shows it this once and keeps only its SHA-256 digest, so store it now.',
  ),
  secret,
});

const issuanceSecretShown = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
  credentialId: string,
  secretOutput: SecretOutput,
): Effect.Effect<boolean> =>
  revealIssuanceSecret(connection, credentialId).pipe(
    Effect.map(
      (secret) =>
        secret !== undefined &&
        deliverSecret(runtime, credentialSecret(credentialId, secret), secretOutput),
    ),
  );

const issuanceSecretLost = (runtime: CuratedRuntime, credentialId: string): number => {
  output(runtime, { kind: 'credential-reveal-failed', credentialId });
  runtime.stderr.write(
    `The credential secret could not be shown. Revoke the credential with: stendar credential revoke ${posixWord(credentialId)}\n`,
  );
  return integrationExitCodes.protocolError;
};

const issueCredential = (
  command: Extract<CuratedCommand, { readonly kind: 'credential-issue' }>,
  runtime: CuratedRuntime & CuratedPresentation,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    if (command.secretOutput.kind === 'unavailable') return secretOutputUnavailable(runtime);
    const expiration = expiresAt(command.expiresIn);
    if (command.expiresIn !== undefined && expiration === undefined) {
      output(runtime, { kind: 'command-failed', code: 'INVALID_DURATION' });
      runtime.stderr.write('expires-in must use a positive m, h, or d duration\n');
      return 2;
    }
    const acceptance = yield* createAndAcceptControlChange(connection, {
      proposal: {
        kind: 'issue_credential',
        principalKind: command.principalKind,
        displayName: command.name,
        scopes: [...command.scopes],
        ...(expiration === undefined ? {} : { expiresAt: expiration }),
      },
      keyPrefix: 'credential',
      disclose: runtime.stderr,
    });
    if (acceptance.kind === 'rejected') return refused(runtime, acceptance.result);
    if (acceptance.kind === 'malformed') return malformed(runtime);
    if (acceptance.kind === 'refused-same-terms') {
      return declinedForActiveSameTerms(runtime, acceptance);
    }
    if (acceptance.kind === 'refused-by-human') return acceptance.exitCode;
    const { requestId } = acceptance;
    if (acceptance.kind === 'pending') {
      output(runtime, { kind: 'credential-issue-pending', requestId });
      runtime.stderr.write(
        acceptance.reason === 'unassigned'
          ? 'Credential issuance is pending. Configure a route with: stendar routes set global --primary self\n'
          : 'Credential issuance is pending for the assigned human.\n',
      );
      return 0;
    }
    const issued = issuedCredentialDecision(acceptance);
    if (issued.kind === 'malformed') return malformed(runtime);
    if (issued.kind === 'refused') return refused(runtime, issued.result);
    const { credentialId } = issued;
    if (!(yield* issuanceSecretShown(runtime, connection, credentialId, command.secretOutput))) {
      return issuanceSecretLost(runtime, credentialId);
    }
    output(runtime, { kind: 'credential-issued', credentialId, requestId });
    if (holdsCardScope(command.scopes)) {
      runtime.stderr.write(
        `Card approvals are off for this credential. Turn them on with: ${cardApprovalsOnCommand(credentialId)}\n`,
      );
    }
    return 0;
  });

const listCredentialsWithCardApprovals = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const result = yield* changeState(
      connection,
      succeededOrReported,
      identityCredentialsListContract.operationId,
      {},
    );
    const listed = record(result);
    if (listed === undefined || containsSecretField(result)) return malformed(runtime);
    const exitCode = contractExitCode(identityCredentialsListContract, result);
    const parsed = identityCredentialsListContract.output.safeParse(result);
    if (exitCode === integrationExitCodes.success && !parsed.success) return malformed(runtime);
    if (!parsed.success || parsed.data.kind !== 'credentials') {
      output(runtime, result);
      return exitCode;
    }
    const agents = yield* readAgentCardApprovals(connection);
    const entries: readonly unknown[] = parsed.data.credentials;
    const credentials = entries.map((entry) => {
      const credential = record(entry);
      const id = text(credential?.id);
      const scopes = credential?.scopes;
      if (
        credential === undefined ||
        id === undefined ||
        credential.revoked !== false ||
        !Array.isArray(scopes)
      ) {
        return entry;
      }
      const view = cardApprovalsViewOf(
        { id, scopes: scopes.filter((scope) => typeof scope === 'string') },
        agents,
      );
      return view === undefined ? entry : { ...credential, cardApprovals: view };
    });
    output(runtime, { ...listed, credentials });
    if (agents === undefined) {
      runtime.stderr.write(
        'Stendar could not read the card approval settings, so card approvals show as not checked. Run stendar credential list again.\n',
      );
    }
    return exitCode;
  });

const acceptanceKinds: Readonly<Record<ControlChangeKindV2, true>> = {
  issue_credential: true,
  change_credential_scopes: true,
  change_route_management_grant: true,
  create_standing_authorization: true,
  change_policy: true,
  grant_emergency_authority: true,
  change_valuation_settings: true,
  change_capability_controls: true,
};

const isAcceptanceKind = (kind: string): kind is ControlChangeKindV2 =>
  Object.hasOwn(acceptanceKinds, kind);

const confirmAcceptanceTerms = (
  runtime: StandingAuthorizationsRuntime & CapabilityControlsRuntime,
  input: {
    readonly requestId: string;
    readonly request: RecordValue;
    readonly proposal: RecordValue | undefined;
    readonly readPrompt: unknown;
    readonly confirmedNoLimit: ReadonlySet<NoLimitField>;
    readonly sameTerms: SameTerms | null;
  },
): Effect.Effect<AcceptanceConfirmation> => {
  const kind = text(input.proposal?.kind);
  if (kind === undefined) return Effect.succeed({ kind: 'refused', exitCode: malformed(runtime) });
  if (!isAcceptanceKind(kind)) {
    return Effect.succeed({
      kind: 'refused',
      exitCode: refuseRequestAcceptance(runtime, {
        requestId: input.requestId,
        confirmation: 'kind-not-shown',
        phrase: 'yes',
      }),
    });
  }
  const parsed = ControlChangeProposalV2WireSchema.safeParse(input.proposal);
  if (!parsed.success) return Effect.succeed({ kind: 'refused', exitCode: malformed(runtime) });
  const proposal = parsed.data;
  const reading = requesterOf(input.request, {
    requestId: input.requestId,
    prompt: input.readPrompt,
  });
  if (reading.kind === 'invalid') {
    return Effect.succeed({ kind: 'refused', exitCode: malformed(runtime) });
  }
  const { requester } = reading;
  switch (proposal.kind) {
    case 'create_standing_authorization':
      return Effect.map(
        confirmStandingAuthorizationAcceptance({
          requestId: input.requestId,
          proposal: input.proposal,
          requester,
          document: proposal.document,
          stderr: runtime.stderr,
          terminal: runtime.input,
          confirmedNoLimit: input.confirmedNoLimit,
          question: literal('Accept this standing authorization?'),
          notices: sameTermsDisclosures(input.sameTerms),
        }),
        (interrupted): AcceptanceConfirmation => {
          if (interrupted.kind === 'proceed') return interrupted;
          return {
            kind: 'refused',
            exitCode:
              interrupted.kind === 'unavailable'
                ? refuseRequestAcceptance(runtime, {
                    requestId: input.requestId,
                    confirmation: interrupted.confirmation,
                    phrase: 'yes',
                  })
                : refusedByInterrupt(runtime, interrupted.refusal),
          };
        },
      );
    case 'change_capability_controls':
      return confirmCapabilityControlsAcceptance(runtime, {
        requestId: input.requestId,
        proposal,
        readPrompt: input.readPrompt,
        requester,
      });
    case 'change_valuation_settings':
      return confirmValuationAcceptance(runtime, {
        requestId: input.requestId,
        proposal,
        requester,
      });
    case 'issue_credential':
    case 'change_credential_scopes':
    case 'change_route_management_grant':
    case 'change_policy':
    case 'grant_emergency_authority':
      return confirmRequestTermsAcceptance(runtime, {
        requestId: input.requestId,
        proposal,
        readPrompt: input.readPrompt,
        requester,
        disclosures: sameTermsDisclosures(input.sameTerms),
      });
  }
};

const CLOSED_REQUEST_REFUSALS = {
  accepted: 'already_decided',
  rejected: 'already_decided',
  requester_withdrawn: 'requester_withdrawn',
  approval_expired: 'approval_expired',
} as const satisfies Record<Exclude<ControlChangeRequestState, 'pending'>, string>;

const isClosedRequestState = (state: unknown): state is keyof typeof CLOSED_REQUEST_REFUSALS =>
  typeof state === 'string' && Object.hasOwn(CLOSED_REQUEST_REFUSALS, state);

const capabilityControlsRequestClosure = (
  runtime: CuratedRuntime,
  request: RecordValue,
  humanId: string,
): { readonly kind: 'open' } | { readonly kind: 'closed'; readonly exitCode: number } => {
  const state = request.state;
  if (state === 'pending') return { kind: 'open' };
  if (!isClosedRequestState(state)) return { kind: 'closed', exitCode: malformed(runtime) };
  const assigned = assignment(request);
  if (assigned === undefined) return { kind: 'closed', exitCode: malformed(runtime) };
  if (assigned !== null && assigned.assignedHumanId !== humanId) {
    return { kind: 'closed', exitCode: refused(runtime, { kind: 'unknown' }) };
  }
  return {
    kind: 'closed',
    exitCode: refused(runtime, { kind: CLOSED_REQUEST_REFUSALS[state], request }),
  };
};

const unusableRequestRead = (runtime: CuratedOutput, answer: unknown): number => {
  if (containsSecretField(answer)) return malformed(runtime);
  if (!validatedRefusal(controlChangeRequestContracts.read, answer)) return malformed(runtime);
  output(runtime, answer);
  return integrationExitCodes.rejection;
};

const requestsDecide = (
  command: Extract<CuratedCommand, { readonly kind: 'requests-decide' }>,
  runtime: StandingAuthorizationsRuntime & CapabilityControlsRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const opened = yield* changeState(
      connection,
      succeededOrReported,
      controlChangeRequestContracts.read.operationId,
      {
        requestId: command.requestId,
      },
    );
    const visible = record(opened);
    const request = record(visible?.request);
    if (visible === undefined || containsSecretField(opened)) return malformed(runtime);
    if (visible.kind !== 'visible' || request === undefined) {
      return unusableRequestRead(runtime, opened);
    }
    const proposed = record(request.proposal);
    const read = sameTermsRead(visible.sameTerms, text(proposed?.kind));
    if (read.kind === 'malformed') return malformed(runtime);
    const { sameTerms } = read;
    if (command.outcome === 'accepted') {
      const refused = activeSameTerms(sameTerms);
      if (refused !== undefined) {
        return declinedForActiveSameTerms(runtime, {
          refused,
          outcome: { kind: 'pending-for-rejection', requestId: command.requestId },
        });
      }
    }
    if (
      command.outcome === 'accepted' &&
      proposed?.kind === 'issue_credential' &&
      command.secretOutput.kind === 'unavailable'
    ) {
      return secretOutputUnavailable(runtime);
    }
    const acceptsCapabilityControls =
      command.outcome === 'accepted' && proposed?.kind === 'change_capability_controls';
    if (acceptsCapabilityControls) {
      const closure = capabilityControlsRequestClosure(
        runtime,
        request,
        connection.session.humanId,
      );
      if (closure.kind === 'closed') return closure.exitCode;
    }
    if (command.outcome === 'accepted' && proposed?.kind === 'create_standing_authorization') {
      if (standingAuthorizationDocument(proposed.document).kind === 'invalid') {
        return malformed(runtime);
      }
      const unavailable = unavailableTerminal(runtime.input, runtime.stderr);
      if (unavailable !== undefined) {
        return refuseRequestAcceptance(runtime, {
          requestId: command.requestId,
          confirmation: unavailable,
          phrase: 'yes',
        });
      }
    }
    const assigned = assignment(request);
    if (assigned === undefined) return malformed(runtime);
    if (assigned === null) {
      const expectedRecordVersion = integer(request.recordVersion);
      const expectedRevisionDigest = text(request.revisionDigest);
      if (expectedRecordVersion === undefined || expectedRevisionDigest === undefined) {
        return malformed(runtime);
      }
      const retried = yield* changeState(
        connection,
        succeededOrReported,
        controlChangeRequestContracts.retry.operationId,
        {
          requestId: command.requestId,
          expectedRecordVersion,
          expectedRevisionDigest,
        },
      );
      const retry = record(retried);
      if (retry === undefined || containsSecretField(retried)) return malformed(runtime);
      if (retry.kind !== 'assigned' && retry.kind !== 'assignment-exists') {
        output(runtime, retried);
        return contractExitCode(controlChangeRequestContracts.retry, retried);
      }
    }
    const refreshed = yield* changeState(
      connection,
      succeededOrReported,
      controlChangeRequestContracts.read.operationId,
      {
        requestId: command.requestId,
      },
    );
    const refreshedRead = record(refreshed);
    const refreshedRequest = record(refreshedRead?.request);
    if (refreshedRead === undefined) return malformed(runtime);
    if (refreshedRead.kind !== 'visible' || refreshedRequest === undefined) {
      return unusableRequestRead(runtime, refreshed);
    }
    if (acceptsCapabilityControls) {
      const closure = capabilityControlsRequestClosure(
        runtime,
        refreshedRequest,
        connection.session.humanId,
      );
      if (closure.kind === 'closed') return closure.exitCode;
    }
    const proposal = record(refreshedRequest.proposal);
    if (
      command.outcome === 'accepted' &&
      !isDeepStrictEqual(refreshedRequest.proposal, request.proposal)
    ) {
      runtime.stderr.write('The request changed after it was shown. Run the command again.\n');
      output(runtime, { kind: 'command-failed', code: 'REQUEST_CHANGED' });
      return 2;
    }
    let decision: RequestDecision = { outcome: 'rejected' };
    if (command.outcome === 'accepted') {
      const reread = sameTermsRead(record(refreshed)?.sameTerms, text(proposal?.kind));
      if (reread.kind === 'malformed') return malformed(runtime);
      const refused = activeSameTerms(reread.sameTerms);
      if (refused !== undefined) {
        return declinedForActiveSameTerms(runtime, {
          refused,
          outcome: { kind: 'pending-for-rejection', requestId: command.requestId },
        });
      }
      const confirmation = yield* confirmAcceptanceTerms(runtime, {
        requestId: command.requestId,
        request: refreshedRequest,
        proposal,
        readPrompt: record(refreshed)?.prompt,
        confirmedNoLimit: command.confirmedNoLimit,
        sameTerms: reread.sameTerms,
      });
      if (confirmation.kind === 'refused') return confirmation.exitCode;
      decision = { outcome: 'accepted', proof: confirmation.proof };
    }
    const answered = yield* decide(connection, refreshedRequest, decision);
    if (answered.kind === 'malformed') return malformed(runtime);
    const result = answered.answer;
    const decided = record(result);
    if (decided === undefined || decided.kind === 'malformed') return malformed(runtime);
    if (command.outcome === 'accepted' && proposal?.kind === 'issue_credential') {
      const issued = issuedCredentialDecision({ contract: answered.contract, decision: result });
      if (issued.kind === 'malformed') return malformed(runtime);
      if (
        issued.kind === 'issued' &&
        !(yield* issuanceSecretShown(
          runtime,
          connection,
          issued.credentialId,
          command.secretOutput,
        ))
      ) {
        return issuanceSecretLost(runtime, issued.credentialId);
      }
    }
    if (containsSecretField(result)) return malformed(runtime);
    output(runtime, result);
    return contractExitCode(answered.contract, result);
  });

const routeSelector = (selector: string): unknown => {
  if (selector === 'global') return { kind: 'global' };
  const separator = selector.indexOf(':');
  if (separator < 1) return { kind: selector };
  const kind = selector.slice(0, separator);
  const value = selector.slice(separator + 1);
  if (kind === 'control_change_category') return { kind, category: value };
  if (kind === 'account') return { kind, accountId: value };
  if (kind === 'connector') return { kind, connectorInstallationId: value };
  if (kind === 'effect_type') return { kind, effectType: value };
  if (kind === 'workspace') return { kind, workspaceId: value };
  return { kind };
};

const freshChallenge = (
  connection: CuratedConnection,
  operation: string,
  materialVersions: Readonly<Record<string, number>>,
): Effect.Effect<{ readonly challengeId: string; readonly signature: string }, unknown> =>
  Effect.gen(function* () {
    const challenge = yield* Effect.tryPromise({
      try: () => connection.beginFreshChallenge(operation, materialVersions),
      catch: (cause) => cause,
    });
    const begun = record(challenge);
    const challengeId = text(begun?.challengeId);
    const challengeBytes = text(begun?.challenge);
    if (begun?.kind !== 'challenge' || challengeId === undefined || challengeBytes === undefined) {
      return yield* Effect.fail(new Error('fresh challenge unavailable'));
    }
    return {
      challengeId,
      signature: connection.decisionSignature({
        challengeId,
        challenge: challengeBytes,
        operation,
        materialVersions,
      }),
    };
  });

const setGlobalRoute = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const listed = record(
      yield* changeState(connection, succeededOrReported, ROUTES_LIST_OPERATION, {}),
    );
    const routes = Array.isArray(listed?.routes) ? listed.routes : [];
    const current = routes.map(record).find((route) => record(route?.selector)?.kind === 'global');
    const parsedRevision = current === undefined ? null : integer(current.revision);
    if (current !== undefined && parsedRevision === undefined) return malformed(runtime);
    const expectedRevision = parsedRevision ?? null;
    const mutation = {
      operation: ROUTE_REPLACE_OPERATION,
      selector: { kind: 'global' as const },
      expectedRevision,
      primaryHumanId: connection.session.humanId,
      fallback: { kind: 'none' as const },
    };
    const material = routeMutationMaterial(mutation);
    if ('kind' in material) return malformed(runtime);
    const challenge = yield* freshChallenge(connection, mutation.operation, material);
    return yield* simple(runtime, connection, routesReplaceContract, {
      selector: mutation.selector,
      expectedRevision,
      primaryHumanId: mutation.primaryHumanId,
      fallback: mutation.fallback,
      challengeId: challenge.challengeId,
      signature: challenge.signature,
    });
  });

interface ActiveRecoveryCodeSet {
  readonly setId: string;
  readonly version: number;
  readonly remainingCodeCount: number;
}

const readActiveRecoveryCodeSet = (
  connection: CuratedConnection,
): Effect.Effect<ActiveRecoveryCodeSet | null | undefined, unknown> =>
  Effect.gen(function* () {
    const self = record(
      yield* changeState(connection, succeededOrReported, IDENTITY_SELF_READ_OPERATION, {}),
    );
    if (self?.kind !== 'self') return undefined;
    if (self.recoveryCodeSet === null) return null;
    const active = record(self.recoveryCodeSet);
    const setId = text(active?.setId);
    const version = integer(active?.version);
    const remainingCodeCount = integer(active?.remainingCodeCount);
    return setId === undefined || version === undefined || remainingCodeCount === undefined
      ? undefined
      : { setId, version, remainingCodeCount };
  });

const showRecoveryCodes = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const active = yield* readActiveRecoveryCodeSet(connection);
    if (active === undefined) return malformed(runtime);
    output(runtime, { kind: 'recovery-code-set', active });
    if (active === null) runtime.stderr.write('No recovery-code set is active.\n');
    return 0;
  });

const replaceRecoveryCodes = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const active = yield* readActiveRecoveryCodeSet(connection);
    if (active === undefined) return malformed(runtime);
    const expectedVersion = active === null ? 0 : active.version;
    const challenge = yield* freshChallenge(connection, RECOVERY_CODE_SET_REPLACE_OPERATION, {
      expectedVersion,
    });
    const response = record(
      yield* changeState(
        connection,
        succeededOrReported,
        identityRecoveryCodesReplaceContract.operationId,
        {
          expectedVersion,
          challengeId: challenge.challengeId,
          signature: challenge.signature,
        },
      ),
    );
    if (response === undefined) return malformed(runtime);
    if (response.kind === 'recovery-codes-replaced') {
      if (
        !Array.isArray(response.codes) ||
        !response.codes.every((code) => typeof code === 'string')
      ) {
        return malformed(runtime);
      }
      runtime.stderr.write('Recovery codes, shown once:\n');
      for (const code of response.codes) runtime.stderr.write(`${code}\n`);
      output(runtime, {
        kind: response.kind,
        count: response.count,
        version: response.version,
      });
      return contractExitCode(identityRecoveryCodesReplaceContract, response);
    }
    if (containsSecretField(response)) return malformed(runtime);
    output(runtime, response);
    return contractExitCode(identityRecoveryCodesReplaceContract, response);
  });

const notActiveText = (named: string | undefined, active: ActiveRecoveryCodeSet | null): string => {
  if (named === undefined) {
    return 'No recovery-code set is active, so there is nothing to invalidate and nothing changed.\n';
  }
  const activeNow =
    active === null ? 'No recovery-code set is active.' : `Set ${active.setId} is active.`;
  return `Recovery-code set ${named} is not active, so it is already invalid and nothing changed. ${activeNow}\n`;
};

const invalidateRecoveryCodes = (
  runtime: CuratedRuntime,
  connection: CuratedConnection,
  named: string | undefined,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const active = yield* readActiveRecoveryCodeSet(connection);
    if (active === undefined) return malformed(runtime);
    if (active === null || (named !== undefined && named !== active.setId)) {
      output(runtime, {
        kind: 'not-active',
        setId: named ?? null,
        activeSetId: active?.setId ?? null,
      });
      runtime.stderr.write(notActiveText(named, active));
      return 2;
    }
    const pinned = { setId: active.setId, version: active.version };
    const challenge = yield* freshChallenge(
      connection,
      RECOVERY_CODE_SET_INVALIDATE_OPERATION,
      recoveryCodeSetInvalidationMaterial(pinned),
    );
    const answered = yield* changeState(
      connection,
      succeededOrReported,
      identityRecoveryCodesInvalidateContract.operationId,
      {
        ...pinned,
        challengeId: challenge.challengeId,
        signature: challenge.signature,
      },
    ).pipe(
      Effect.map((value) => ({ kind: 'answered', value }) as const),
      Effect.catchIf(
        (cause): cause is InvocationOutcomeUnknown => cause instanceof InvocationOutcomeUnknown,
        (unknown) =>
          Effect.sync(
            () => ({ kind: 'outcome-unknown', unknown, lost: lostAnswerReport(unknown) }) as const,
          ),
      ),
      advising({ advise: () => ({ kind: 'pinned-recovery-code-set', ...pinned }) }),
    );
    if (answered.kind === 'outcome-unknown') {
      return reportOutcomeUnknown(runtime, answered.unknown, answered.lost);
    }
    const response = record(answered.value);
    if (response === undefined || containsSecretField(response)) return malformed(runtime);
    output(runtime, response);
    return contractExitCode(identityRecoveryCodesInvalidateContract, response);
  });

const run = (
  command: CuratedCommand,
  runtime: ConnectionsRuntime & ConnectionsOutput,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  if (isActionsCommand(command)) return runActionsCommand(command, runtime, connection);
  if (isProposalsCommand(command)) return runProposalsCommand(command, runtime, connection);
  if (isEmergencyCommand(command)) return runEmergencyCommand(command, runtime, connection);
  if (isApprovalSettingsCommand(command)) {
    return runApprovalSettingsCommand(command, runtime, connection);
  }
  if (isOwnerAssociationsCommand(command)) {
    return runOwnerAssociationsCommand(command, runtime, connection);
  }
  if (isAgentCardApprovalsCommand(command)) {
    return runAgentCardApprovalsCommand(command, runtime, connection);
  }
  if (isStandingAuthorizationsCommand(command)) {
    return runStandingAuthorizationsCommand(command, runtime, connection);
  }
  if (isPolicyCommand(command)) return runPolicyCommand(command, runtime, connection);
  if (isBooksCommand(command)) return runBooksCommand(command, runtime, connection);
  if (isExchangeCommand(command)) return runExchangeCommand(command, runtime, connection);
  if (isCapabilityControlsCommand(command)) {
    return runCapabilityControlsCommand(command, runtime, connection);
  }
  if (isValuationCommand(command)) return runValuationCommand(command, runtime, connection);
  if (isConnectionsCommand(command)) return runConnectionsCommand(command, runtime, connection);
  switch (command.kind) {
    case 'credential-issue':
      return issueCredential(command, runtime, connection);
    case 'credential-list':
      return listCredentialsWithCardApprovals(runtime, connection);
    case 'credential-revoke':
      return simple(runtime, connection, identityCredentialRevokeContract, {
        credentialId: command.credentialId,
      });
    case 'requests-list':
      return simple(runtime, connection, controlChangeRequestContracts.list, {});
    case 'requests-show':
      return simple(runtime, connection, controlChangeRequestContracts.read, {
        requestId: command.requestId,
      });
    case 'requests-receipt':
      return simple(runtime, connection, controlChangeCredentialReceiptContract, {
        requestId: command.requestId,
      });
    case 'requests-decide':
      return requestsDecide(command, runtime, connection);
    case 'routes-list':
      return simple(runtime, connection, routesListContract, {});
    case 'routes-history':
      return simple(runtime, connection, routesHistoryContract, {
        selector: routeSelector(command.selector),
      });
    case 'routes-set-global-self':
      return setGlobalRoute(runtime, connection);
    case 'recovery-codes-show':
      return showRecoveryCodes(runtime, connection);
    case 'recovery-codes-replace':
      return replaceRecoveryCodes(runtime, connection);
    case 'recovery-codes-invalidate':
      return invalidateRecoveryCodes(runtime, connection, command.setId);
    case 'audit-read':
      return simple(runtime, connection, auditReadContract, {
        limit: command.limit ?? 50,
        ...(command.cursor === undefined ? {} : { cursor: command.cursor }),
      });
    case 'audit-verify':
      return auditVerify(runtime, connection);
    case 'audit-export':
      return auditExport(runtime, connection, command.exportDirectory);
    case 'daemon-start':
    case 'daemon-stop':
    case 'daemon-status':
      return Effect.sync(() => {
        output(runtime, { kind: 'command-failed', code: 'DAEMON_LIFECYCLE_PORT_REQUIRED' });
        runtime.stderr.write('daemon lifecycle requires the installation process adapter\n');
        return 3;
      });
  }
};

const outcomeCheck = (command: CuratedCommand): LostAnswerAdvice | undefined => {
  switch (command.kind) {
    case 'credential-issue':
      return { kind: 'lost-request', issuesCredential: true };
    case 'credential-revoke':
      return checkState(['stendar', 'credential', 'list']);
    case 'requests-decide':
      return checkState(['stendar', 'requests', 'show', command.requestId]);
    case 'routes-set-global-self':
      return checkState(['stendar', 'routes', 'list']);
    case 'recovery-codes-replace':
      return { kind: 'repeat', command: 'recovery-codes-replace' };
    case 'recovery-codes-invalidate':
      return checkState(['stendar', 'recovery-codes', 'show']);
    case 'audit-export':
      return { kind: 'repeat', command: 'audit-export' };
    case 'actions-cancel':
      return checkState(['stendar', 'actions', 'show', command.actionId]);
    case 'restart-hold-set':
      return checkState(['stendar', 'restart-hold', 'show']);
    case 'proposals-decide':
    case 'proposals-retry-routing':
      return checkState(['stendar', 'actions', 'show', command.actionId]);
    case 'proposals-review':
      return checkState(['stendar', 'proposals', 'list']);
    case 'emergency-stop':
      return { kind: 'emergency-stop', route: 'command' };
    case 'emergency-resume':
      return checkState(['stendar', 'emergency', 'list']);
    case 'emergency-authority':
    case 'standing-authorizations-request':
    case 'policy-request':
    case 'capability-controls-enable-live':
    case 'capability-controls-request':
    case 'valuation-parity-request-on':
      return { kind: 'lost-request', issuesCredential: false };
    case 'emergency-self-stop':
      return { kind: 'repeat', command: 'emergency-self-stop' };
    case 'emergency-revoke-authority':
      return { kind: 'repeat', command: 'emergency-revoke-authority' };
    case 'approval-settings-set':
      return checkState(['stendar', 'approval-settings', 'show']);
    case 'card-cap-set':
      return checkState(['stendar', 'approval-settings', 'card-cap', 'show']);
    case 'owner-associations-add':
    case 'owner-associations-restrict':
    case 'owner-associations-revoke':
      return checkState(['stendar', 'owner', 'associations', 'list']);
    case 'owner-associations-offer':
      return { kind: 'association-offer', credentialId: command.credentialId };
    case 'owner-associations-offer-withdraw':
      return checkState([
        'stendar',
        'owner',
        'associations',
        'offers',
        'show',
        '--offer',
        command.offerId,
      ]);
    case 'agent-card-approvals-set':
      return checkState(['stendar', 'credential', 'list']);
    case 'standing-authorizations-revoke':
      return checkState(['stendar', 'standing-authorizations', 'list']);
    case 'exchange-plan':
      return { kind: 'stored-plan' };
    case 'exchange-propose':
      return { kind: 'lost-action' };
    case 'capability-controls-narrow':
    case 'capability-controls-disable':
      return checkState(['stendar', 'capability-controls', 'show', command.bindingId]);
    case 'valuation-parity-off':
      return checkState(['stendar', 'valuation', 'show']);
    case 'connections-add':
      return { kind: 'lost-enrollment' };
    case 'connections-fulfill':
      return { kind: 'enrollment-request', requestId: command.requestId, createdHere: false };
    case 'connections-decline':
      return checkState(['stendar', 'connections', 'requests']);
    case 'connections-refresh':
    case 'connections-disconnect':
      return checkState(['stendar', 'connections', 'show', command.connectionId]);
    case 'actions-list':
    case 'actions-show':
    case 'approval-settings-show':
    case 'card-cap-show':
    case 'owner-associations-list':
    case 'owner-associations-offers-list':
    case 'owner-associations-offer-show':
    case 'recovery-codes-show':
    case 'audit-read':
    case 'audit-verify':
    case 'books-balances':
    case 'books-list':
    case 'capability-controls-show':
    case 'connections-list':
    case 'connections-requests':
    case 'connections-show':
    case 'credential-list':
    case 'daemon-start':
    case 'daemon-status':
    case 'daemon-stop':
    case 'emergency-list':
    case 'policy-show':
    case 'proposals-list':
    case 'requests-list':
    case 'requests-receipt':
    case 'requests-show':
    case 'restart-hold-show':
    case 'routes-history':
    case 'routes-list':
    case 'standing-authorizations-list':
    case 'valuation-show':
      return undefined;
    default:
      return command satisfies never;
  }
};

const lostAnswerCheck =
  (command: CuratedCommand) =>
  ({ known, answerLost }: KnownFacts): LostAnswerAdvice => {
    switch (known.kind) {
      case 'enrollment-request':
        return {
          kind: 'enrollment-request',
          requestId: known.requestId,
          createdHere: command.kind === 'connections-add',
        };
      case 'created-request':
        return { kind: 'created-request', requestId: known.requestId, accepting: answerLost };
      case 'lost-create':
        return lostCreateAdvice(known.create);
      case 'issued-credential':
        return { kind: 'issued-credential', credentialId: known.credentialId };
      case 'none':
        return outcomeCheck(command) ?? { kind: 'unnamed-state' };
      default:
        return known satisfies never;
    }
  };

const lostCreateAdvice = (create: LostCreate): LostAnswerAdvice => {
  switch (create) {
    case 'control-change':
      return { kind: 'lost-request', issuesCredential: false };
    case 'credential-request':
      return { kind: 'lost-request', issuesCredential: true };
    case 'enrollment':
      return { kind: 'lost-enrollment' };
    default:
      return create satisfies never;
  }
};

const knownRequestId = (command: CuratedCommand): string | undefined =>
  command.kind === 'requests-decide' ||
  command.kind === 'connections-fulfill' ||
  command.kind === 'connections-decline'
    ? command.requestId
    : undefined;

export const executeCuratedCommand = async (
  command: CuratedCommand,
  runtime: ConnectionsRuntime,
): Promise<number> => {
  const printed: string[] = [];
  const afterOutput: string[] = [];
  const collecting: ConnectionsRuntime & ConnectionsOutput = {
    ...runtime,
    stdout: {
      write: (text: string) => {
        printed.push(text);
      },
    },
    afterOutput: (text) => {
      afterOutput.push(text);
    },
  };
  let connection: CuratedConnection | undefined;
  const withdrawCutOff = reportOnCutOff(() => {
    writeCommandResults(runtime.stdout, {
      printed: printed.splice(0),
      exitCode: integrationExitCodes.outcomeUnknown,
      connection,
    });
  });
  const exitCode = await Effect.runPromise(
    Effect.gen(function* () {
      const connected = yield* Effect.tryPromise({
        try: () => Promise.resolve(runtime.connect()),
        catch: (cause) => cause,
      });
      connection = connected;
      return yield* run(command, collecting, connected);
    }).pipe(
      Effect.ensuring(
        isConnectionsCommand(command) ? releaseConnectionsInput(runtime.input?.stdin) : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const squashed = Cause.squash(cause);
          if (squashed instanceof InvocationOutcomeUnknown) {
            return reportOutcomeUnknown(collecting, squashed, lostAnswerReport(squashed));
          }
          const {
            failure,
            made,
            lookup,
            connection: connectionFailure,
            statements,
            told,
          } = readFailure(squashed);
          if (failure instanceof TurnedAway) {
            const exitCode = reportTurnedAway(collecting, failure);
            for (const statement of statements) runtime.stderr.write(`${statement}\n`);
            return exitCode;
          }
          const failed = (code: string, text: string): void => {
            output(collecting, {
              kind: 'command-failed',
              code,
              ...(made?.requestId === undefined ? {} : { requestId: made.requestId }),
            });
            runtime.stderr.write(`${told(text)}\n`);
          };
          if (failure instanceof TerminationReceived) {
            failed('STOPPED', stoppedText(failure));
            return failure.exitCode;
          }
          if (connectionFailure !== undefined) {
            failed(connectionFailure.code, connectionFailure.text);
            return integrationExitCodes.connectionFailure;
          }
          if (failure instanceof UnacceptedAnswer) {
            failed(failure.code, failure.explanation ?? 'malformed runtime response');
            return integrationExitCodes.protocolError;
          }
          failed(
            'PROTOCOL_ERROR',
            made === undefined && !lookup
              ? 'curated command failed'
              : 'Stendar could not finish this command.',
          );
          return 3;
        }),
      ),
      advising({ advise: lostAnswerCheck(command), requestId: knownRequestId(command) }),
      exitingOnTermination,
    ),
  );
  withdrawCutOff();
  writeCommandResults(runtime.stdout, { printed, exitCode, connection });
  for (const text of afterOutput) runtime.stderr.write(text);
  return exitCode;
};
