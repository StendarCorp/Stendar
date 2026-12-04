import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { encodePassphrase } from '@stendar/control/identity';
import {
  ENROLLMENT_MATCHES_UNLOCK_PASSPHRASE,
  SETUP_AUTHORITY_EXPLANATION_REVISION,
  enrollmentCompletionPayloadDigest,
  enrollmentCancelSigningBytes,
  enrollmentCompletionSigningBytes,
  enrollmentReceiptSigningBytes,
  enrollmentPassphraseStrengthFindings,
} from '@stendar/control/identity/enrollment/assembly';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  placeholder,
  posixAdvice,
  posixCommand,
  posixWord,
  type CommandWords,
  type Placeholder,
} from '@stendar/control/contracts/shell-words';
import {
  agentComputerStateDirectory,
  installationProfileRecordPath,
  resolveInstallationLayout,
  setupReleaseRecordPath,
  unreadableProfileRecordText,
  type InstallationLayout,
  type InstallationProfileRecord,
  type EnrollmentState,
  type RecordedInstallationProfile,
} from '@stendar/control/lifecycle';
import { exitingOnTermination, TerminationReceived } from '@stendar/control/resources/termination';
import { Effect, Exit } from 'effect';
import { localWork } from './local-work.js';
import {
  daemonReachability,
  errnoSuffix,
  prepareDaemonAdmission,
  setupWhileDaemonRunsMessage,
  stopRecordedDaemon,
  stopRecordedDaemonUnderRetainedLock,
  waitForInstallationFiles,
  type PreparedDaemon,
  type RetainedStartLock,
} from './daemon-launch.js';
import {
  enrollmentClientPath,
  hasEnrolledReceipt,
  installationHoldsState,
  readEnrollmentClient,
  writeSetupReleaseRecord,
  writeEnrollmentClient,
  type EnrollmentClientFields,
  type EnrollmentClientRecord,
  removeInstallationProfileRecord,
  systemInstallationPresent,
  writeInstallationProfileRecord,
  readInstallationProfileRecord,
} from '@stendar/client-protocol/installation';
import {
  beginHumanAuthentication,
  completeHumanAuthentication,
  generatedRequestId,
  integrationExitCodes,
  openInstallationClient,
  reportCommandFailure,
  reportOutcomeUnknownFailure,
  reportTransportError,
  stoppedAsFailure,
  type IntegrationRuntime,
  type LocatedEndpoint,
  type NotPromise,
  type PreparedCommand,
  type UnlockSource,
  unlockSources,
} from './execute.js';
import {
  beginChange,
  type ChangeInFlight,
  type InvocationOutcomeUnknown,
} from './outcome-unknown.js';
import { readValidatedStoredHumanId, withoutRejectedHumanId } from './enrolled-human.js';
import {
  installationPathsDetail,
  locateInstallationEndpoint,
  type InstallationEndpoint,
} from './endpoints.js';
import { acquireOwnedHumanSession, humanSessionCredential } from './human-session.js';
import {
  describeMountRefusal,
  hostFactsOf,
  isWsl,
  keepAliveSupport,
  windowsMountRefusal,
  wslKeepAliveGuidance,
} from './host-platform.js';
import {
  acceptLoginPassphraseFlag,
  aiClientMarkerSet,
  loginPassphraseRefusals,
  markerGate,
  readNewLoginPassphrase,
  terminalRuleRefusals,
  terminalWait,
  type MarkerGate,
} from './login-passphrase.js';
import { releaseSourceOf, shippedLicenseLine } from './release-install.js';
import {
  askConsent,
  askProtectedChoice,
  oneScreen,
  phraseStep,
  type ConsentAnswer,
  type ConsentRefused,
  type PromptRefusals,
} from './consent-prompt.js';
import {
  agentComputerApprovalNotice,
  agentComputerConfirmPhrase,
  agentComputerConfirmPrompt,
  agentComputerMarkerQuestion,
  agentComputerStatements,
  leaveAgentComputerPrompt,
  leaveAgentComputerStatement,
} from './agent-computer.js';
import { joined, joinedWith, literal } from './terminal-terms.js';
import {
  cancelledAnswerMessage,
  nothingReadAtTheTerminal,
  nothingReadBeforeThePrompt,
  nothingReadOffTheTerminal,
  refusalAfterProtectedRead,
  refusedWithNothingUnread,
  secretReadLimit,
  type NothingRead,
  type SettledRefusal,
  type SettledSecretRead,
} from './secret-input.js';
import type { ProcessSessionKey } from './session-key.js';
import { executeSystemSetup, installationProfileOf } from './system-install.js';
import { readUnlockPassphrase, type UnlockPassphraseRead } from './unlock-passphrase.js';

const authorityExplanation = `Initial authority is the grant approval_routing:manage on the global scope. Enrollment does not add financial permissions. Otherwise unmatched approval requests reach this human only when the global route is accepted. Explanation ${SETUP_AUTHORITY_EXPLANATION_REVISION}.`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const requestIdFor = (prepared: PreparedCommand): string =>
  prepared.requestId ?? generatedRequestId();

const succeed = <T>(
  runtime: IntegrationRuntime,
  requestId: string,
  result: NotPromise<T>,
  message: string,
): number => {
  runtime.stdout.write(`${JSON.stringify({ requestId, result })}\n`);
  runtime.stderr.write(`${message}\n`);
  runtime.setExitCode(integrationExitCodes.success);
  return integrationExitCodes.success;
};

const fail = (
  runtime: IntegrationRuntime,
  exitCode: number,
  requestId: string,
  message: string,
): number => reportCommandFailure(runtime, exitCode, message, { requestId });

const endpointOf = (runtime: IntegrationRuntime): InstallationEndpoint =>
  locateInstallationEndpoint({ platform: runtime.platform, env: runtime.env });

const layoutOf = (
  runtime: IntegrationRuntime,
  profileRecord: (
    configDirectory: string,
  ) => InstallationProfileRecord = readInstallationProfileRecord,
) =>
  resolveInstallationLayout({
    platform: runtime.platform,
    env: runtime.env,
    systemInstallation: systemInstallationPresent,
    profileRecord,
  });

const pathsRefusalDetail = (endpoint: InstallationEndpoint, layout: InstallationLayout): string =>
  installationPathsDetail(
    layout.kind !== 'located'
      ? layout
      : endpoint.kind !== 'located'
        ? endpoint
        : { kind: 'invalid-override' },
  );

const ceremonyCall = async (
  runtime: IntegrationRuntime,
  endpoint: LocatedEndpoint,
  body: {
    readonly method:
      | 'identity.enrollment.begin'
      | 'identity.enrollment.complete'
      | 'identity.enrollment.receipt'
      | 'identity.enrollment.cancel';
    readonly payload: unknown;
  },
): Promise<{ readonly method: string; readonly payload: unknown }> => {
  if (runtime.ceremony !== undefined) return runtime.ceremony(endpoint, body);
  return openInstallationClient(endpoint).ceremony(body);
};

const choice = <T extends string>(
  value: string | undefined,
  allowed: readonly T[],
): T | undefined => {
  if (value === undefined) return undefined;
  for (const option of allowed) {
    if (value === option) return option;
  }
  return undefined;
};

const routeChoices = ['global', 'decline'] as const;
const recoveryChoices = ['create', 'decline'] as const;
const overrideChoices = ['accept', 'decline'] as const;

interface SetupChoices {
  readonly route: (typeof routeChoices)[number];
  readonly recoveryCodes: (typeof recoveryChoices)[number];
}

const readPassphrase = (input: {
  readonly runtime: IntegrationRuntime;
  readonly secretFd: number | undefined;
  readonly automation: boolean;
  readonly confirm: boolean;
  readonly markerGate?: MarkerGate;
}): Effect.Effect<SettledSecretRead> =>
  readNewLoginPassphrase({
    source: input.runtime,
    secretFd: input.secretFd,
    readLimit: secretReadLimit,
    automation: input.automation,
    confirm: input.confirm,
    ...(input.markerGate === undefined ? {} : { markerGate: input.markerGate }),
  });

const choiceByteLimit = 64;

const choiceRefusals: PromptRefusals = {
  ...terminalRuleRefusals,
  outputNotTerminal:
    'The prompt is shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.',
  tooSmall:
    'The terminal is too small to show the prompt with its longest answer. Make the terminal larger and run the command again.',
};

export const readChoice = <T extends string>(
  runtime: Pick<IntegrationRuntime, 'stdin' | 'stderr'>,
  prompt: string,
  allowed: readonly T[],
  preselected?: T,
): Effect.Effect<T | SettledRefusal> =>
  Effect.gen(function* () {
    const answer = yield* askProtectedChoice({
      stream: runtime.stdin,
      output: runtime.stderr,
      prompt,
      choices: allowed,
      limit: choiceByteLimit,
      wait: terminalWait,
      refusals: choiceRefusals,
    });
    if (typeof answer !== 'string') return answer;
    if (answer.length === 0 && preselected !== undefined) return preselected;
    const chosen = choice(answer, allowed);
    if (chosen !== undefined) return chosen;
    return yield* refusalAfterProtectedRead({
      stream: runtime.stdin,
      text: {
        refused: `Choose one of ${allowed.join(' or ')}.`,
        cancelled: cancelledAnswerMessage,
      },
    });
  });

const signatureText = (key: ProcessSessionKey, bytes: Uint8Array): string =>
  Buffer.from(key.sign(bytes)).toString('base64url');

const completionSignature = (input: {
  readonly key: ProcessSessionKey;
  readonly attemptId: string;
  readonly secret: string;
  readonly strengthOverride: boolean;
  readonly routeChoice: 'global' | 'decline';
  readonly recoveryCodeChoice: 'create' | 'decline';
}): { readonly signature: string } | { readonly message: string } => {
  const encoded = encodePassphrase(input.secret);
  if (encoded.kind !== 'encoded') return { message: `invalid-secret: ${encoded.reason}` };
  const signature = signatureText(
    input.key,
    enrollmentCompletionSigningBytes({
      attemptId: input.attemptId,
      payloadDigest: enrollmentCompletionPayloadDigest({
        attemptId: input.attemptId,
        normalizedPassphrase: encoded.bytes,
        strengthOverride: input.strengthOverride,
        routeChoice: input.routeChoice,
        recoveryCodeChoice: input.recoveryCodeChoice,
      }),
    }),
  );
  encoded.bytes.fill(0);
  return { signature };
};

const showRecoveryCodes = (runtime: IntegrationRuntime, payload: Record<string, unknown>): void => {
  if (!Array.isArray(payload.recoveryCodes) || payload.recoveryCodes.length === 0) return;
  runtime.stderr.write('Recovery codes, shown once:\n');
  for (const code of payload.recoveryCodes) {
    if (typeof code === 'string') runtime.stderr.write(`${code}\n`);
  }
};

const receiptResult = (
  payload: Record<string, unknown>,
): { readonly receipt: unknown; readonly humanId: string | undefined } | undefined => {
  const receipt = isRecord(payload.receipt) ? payload.receipt : undefined;
  if (receipt === undefined || receipt.kind !== 'enrolled') return undefined;
  return {
    receipt,
    humanId: typeof receipt.humanId === 'string' ? receipt.humanId : undefined,
  };
};

const rememberClient = (configDirectory: string, record: EnrollmentClientRecord): void => {
  writeEnrollmentClient(configDirectory, record);
};

const printReceipt = (input: {
  readonly runtime: IntegrationRuntime;
  readonly requestId: string;
  readonly configDirectory: string;
  readonly attemptId: string;
  readonly payload: Record<string, unknown>;
}): number | undefined => {
  const parsed = receiptResult(input.payload);
  if (parsed === undefined) return undefined;
  showRecoveryCodes(input.runtime, input.payload);
  rememberClient(input.configDirectory, {
    version: 'enrollment-client.v1',
    attemptId: input.attemptId,
    ...(parsed.humanId === undefined ? {} : { humanId: parsed.humanId }),
    receipt: parsed.receipt,
  });
  return succeed(input.runtime, input.requestId, parsed.receipt, 'Enrolled.');
};

const readReceipt = async (input: {
  readonly runtime: IntegrationRuntime;
  readonly endpoint: LocatedEndpoint;
  readonly key: ProcessSessionKey;
  readonly attemptId: string;
}): Promise<Record<string, unknown> | undefined> => {
  const result = await ceremonyCall(input.runtime, input.endpoint, {
    method: 'identity.enrollment.receipt',
    payload: {
      attemptId: input.attemptId,
      signature: signatureText(input.key, enrollmentReceiptSigningBytes(input.attemptId)),
    },
  });
  return isRecord(result.payload) ? result.payload : undefined;
};

const cancelAttempt = (input: {
  readonly runtime: IntegrationRuntime;
  readonly endpoint: LocatedEndpoint;
  readonly key: ProcessSessionKey;
  readonly attemptId: string;
}): Promise<void> =>
  ceremonyCall(input.runtime, input.endpoint, {
    method: 'identity.enrollment.cancel',
    payload: {
      attemptId: input.attemptId,
      signature: signatureText(input.key, enrollmentCancelSigningBytes(input.attemptId)),
    },
  }).then(
    () => undefined,
    () => undefined,
  );

const invokeStatus = async (input: {
  readonly endpoint: LocatedEndpoint;
  readonly key: ProcessSessionKey;
  readonly session: { readonly sessionId: string; readonly runtimeInstanceId: string };
  readonly requestId: string;
}): Promise<unknown> => {
  const described = await openInstallationClient(
    input.endpoint,
    humanSessionCredential({
      key: input.key,
      runtimeInstanceId: input.session.runtimeInstanceId,
      sessionId: input.session.sessionId,
      method: 'client.operation.describe',
      body: {},
      requestId: `${input.requestId}-describe`,
    }),
  ).describe(OperationIdSchema.parse('lifecycle.status'));
  if (described.kind !== 'operation-described') {
    throw new Error('lifecycle.status is unavailable');
  }
  const invocation = {
    operation: described.contract,
    input: {},
    requestId: input.requestId,
  };
  return openInstallationClient(
    input.endpoint,
    humanSessionCredential({
      key: input.key,
      runtimeInstanceId: input.session.runtimeInstanceId,
      sessionId: input.session.sessionId,
      method: 'lifecycle.status',
      body: invocation,
      requestId: input.requestId,
    }),
  ).invoke(invocation);
};

const enrollmentStates = [
  'uninitialized',
  'enrollment_pending',
  'initialized',
  'recovery_required',
] as const satisfies readonly EnrollmentState[];

const enrollmentStateOf = (payload: unknown): EnrollmentState | undefined =>
  isRecord(payload) && typeof payload.kind === 'string'
    ? choice(payload.kind, enrollmentStates)
    : undefined;

const recoveryRequiredMessage =
  'This installation requires recovery. Do not send a passphrase to this endpoint.';

const attemptPendingMessage =
  'An enrollment attempt is already pending. This process cannot continue it. Do not send a passphrase to this endpoint.';

type RunningEnrollment =
  | { readonly kind: 'read'; readonly state: EnrollmentState | undefined }
  | { readonly kind: 'unreachable'; readonly cause: unknown };

const readRunningEnrollment = (
  runtime: IntegrationRuntime,
  endpoint: LocatedEndpoint,
): Effect.Effect<RunningEnrollment> =>
  Effect.tryPromise({
    try: () =>
      ceremonyCall(runtime, endpoint, { method: 'identity.enrollment.begin', payload: {} }),
    catch: (cause) => cause,
  }).pipe(
    Effect.match({
      onSuccess: (result): RunningEnrollment => ({
        kind: 'read',
        state: enrollmentStateOf(result.payload),
      }),
      onFailure: (cause): RunningEnrollment => ({ kind: 'unreachable', cause }),
    }),
  );

const admissionReasonStates: ReadonlyMap<string, EnrollmentState> = new Map([
  ['recovery-required', 'recovery_required'],
  ['attempt-pending', 'enrollment_pending'],
]);

const settledState = (
  begun: EnrollmentState | undefined,
  admission: PreparedDaemon['admission'],
): EnrollmentState | undefined => {
  if (begun === 'initialized' || begun === 'recovery_required') return begun;
  if (admission.kind === 'initialized') return 'initialized';
  return admission.kind === 'rejected' ? admissionReasonStates.get(admission.reason) : undefined;
};

type RestoredRecord =
  | { readonly kind: 'recorded' }
  | { readonly kind: 'recorded-without-human-id' }
  | { readonly kind: 'recorded-with-unverified-human-id' }
  | { readonly kind: 'unwritable'; readonly cause: unknown };

type SetupCommand = Extract<PreparedCommand['command'], { kind: 'setup' }>;

export interface SetupAgain {
  readonly setup: string;
  readonly daemonStop: string;
}

export type SetupAgainInput = Pick<
  SetupCommand,
  | 'route'
  | 'recoveryCodes'
  | 'unlockSource'
  | 'unlockSecretFd'
  | 'acceptLoginPassphrase'
  | 'acceptUnlockPassphrase'
> &
  Pick<PreparedCommand, 'secretFd' | 'automation'>;

const descriptorOption = (
  flag: string,
  fd: number | undefined,
  name: string,
): readonly (string | Placeholder)[] => (fd === undefined ? [] : [flag, placeholder(name)]);

export const setupAgainFor = (profile: 'user' | 'system', given: SetupAgainInput): SetupAgain => {
  const program: CommandWords = profile === 'system' ? ['sudo', 'stendar'] : ['stendar'];
  return {
    setup: posixAdvice([
      ...program,
      'setup',
      ...(given.route === undefined ? [] : ['--route', given.route]),
      ...(given.recoveryCodes === undefined ? [] : ['--recovery-codes', given.recoveryCodes]),
      ...(profile === 'system' ? ['--system'] : []),
      ...(given.unlockSource === undefined ? [] : ['--unlock-source', given.unlockSource]),
      ...(given.acceptLoginPassphrase ? ['--accept-login-passphrase'] : []),
      ...(given.acceptUnlockPassphrase ? ['--accept-unlock-passphrase'] : []),
      ...descriptorOption('--secret-fd', given.secretFd, 'passphrase fd'),
      ...descriptorOption('--unlock-secret-fd', given.unlockSecretFd, 'unlock fd'),
      ...(given.automation ? ['--automation'] : []),
    ]),
    daemonStop: posixCommand([...program, 'daemon', 'stop']),
  };
};

const setupAgainOf = (runtime: IntegrationRuntime, prepared: PreparedCommand): SetupAgain =>
  setupAgainFor(
    installationProfileOf(runtime) === 'system' ? 'system' : 'user',
    prepared.command.kind === 'setup'
      ? { ...prepared.command, secretFd: prepared.secretFd, automation: prepared.automation }
      : {
          route: undefined,
          recoveryCodes: undefined,
          unlockSource: undefined,
          unlockSecretFd: undefined,
          acceptLoginPassphrase: false,
          acceptUnlockPassphrase: false,
          secretFd: prepared.secretFd,
          automation: prepared.automation,
        },
  );

const humanIdNotRestoredMessage = (again: SetupAgain): string =>
  `Setup could not restore the enrolled human ID, so commands that log in refuse. Run \`${again.daemonStop}\`, then \`${again.setup}\` again.`;

const humanIdUnverifiedMessage = (again: SetupAgain): string =>
  `The enrollment record's human ID is unverified. Setup kept it, but the daemon did not confirm it. If commands that log in are refused, run \`${again.daemonStop}\`, then \`${again.setup}\` again.`;

const receiptNamesAnotherHuman = (receipt: unknown, humanId: string | undefined): boolean =>
  humanId !== undefined &&
  isRecord(receipt) &&
  typeof receipt.humanId === 'string' &&
  receipt.humanId !== humanId;

type DaemonHuman =
  | { readonly kind: 'reported'; readonly humanId: string }
  | { readonly kind: 'unreported' };

const daemonHumanOf = (admission: PreparedDaemon['admission']): DaemonHuman =>
  admission.kind === 'initialized'
    ? { kind: 'reported', humanId: admission.humanId }
    : { kind: 'unreported' };

const humanIdStep = (
  restored: Exclude<RestoredRecord, { readonly kind: 'unwritable' }>,
  again: SetupAgain,
): string | undefined => {
  switch (restored.kind) {
    case 'recorded':
      return undefined;
    case 'recorded-without-human-id':
      return humanIdNotRestoredMessage(again);
    case 'recorded-with-unverified-human-id':
      return humanIdUnverifiedMessage(again);
    default: {
      const unhandled: never = restored;
      return unhandled;
    }
  }
};

const restoreEnrolledRecord = (input: {
  readonly configDirectory: string;
  readonly daemonHuman: DaemonHuman;
}): RestoredRecord => {
  const enrolledHumanId =
    input.daemonHuman.kind === 'reported' ? input.daemonHuman.humanId : undefined;
  const stored = readEnrollmentClient(input.configDirectory);
  const fields: EnrollmentClientFields = withoutRejectedHumanId(
    stored.kind === 'present' ? stored.record : stored.kind === 'unreadable' ? stored.fields : {},
  );
  const humanId = enrolledHumanId ?? fields.humanId;
  const kept: RestoredRecord =
    humanId === undefined ? { kind: 'recorded-without-human-id' } : { kind: 'recorded' };
  const keepsReceipt =
    hasEnrolledReceipt(fields) && !receiptNamesAnotherHuman(fields.receipt, enrolledHumanId);
  if (stored.kind === 'present' && keepsReceipt && stored.record.humanId === humanId) {
    return kept;
  }
  try {
    rememberClient(input.configDirectory, {
      version: 'enrollment-client.v1',
      ...(fields.attemptId === undefined ? {} : { attemptId: fields.attemptId }),
      ...(humanId === undefined ? {} : { humanId }),
      receipt: keepsReceipt ? fields.receipt : { kind: 'enrolled' },
    });
    return kept.kind === 'recorded' && enrolledHumanId === undefined
      ? { kind: 'recorded-with-unverified-human-id' }
      : kept;
  } catch (cause) {
    return { kind: 'unwritable', cause };
  }
};

const answerSettledEnrollment = (input: {
  readonly runtime: IntegrationRuntime;
  readonly requestId: string;
  readonly configDirectory: string;
  readonly state: EnrollmentState | undefined;
  readonly daemonHuman: DaemonHuman;
  readonly again: SetupAgain;
}): number | undefined => {
  const { runtime, requestId, state } = input;
  if (state === 'initialized') {
    const restored = restoreEnrolledRecord(input);
    if (restored.kind === 'unwritable') {
      return reportCommandFailure(
        runtime,
        integrationExitCodes.rejection,
        `The enrollment record ${enrollmentClientPath(input.configDirectory)} could not be written${errnoSuffix(restored.cause)}. Repair or remove it, then run \`${input.again.setup}\` again.`,
        { requestId, failureCode: 'enrollment_record_unwritable' },
      );
    }
    const step = humanIdStep(restored, input.again);
    if (step !== undefined) {
      runtime.stderr.write(`${step}\n`);
    }
    return succeed(runtime, requestId, { kind: 'initialized' }, 'Already initialized.');
  }
  if (state === 'recovery_required') {
    return fail(runtime, integrationExitCodes.rejection, requestId, recoveryRequiredMessage);
  }
  if (state === 'enrollment_pending') {
    return fail(runtime, integrationExitCodes.rejection, requestId, attemptPendingMessage);
  }
  return undefined;
};

const setupSucceeded = (exit: Exit.Exit<number, unknown>): boolean =>
  Exit.isSuccess(exit) && exit.value === integrationExitCodes.success;

const stopUnenrolledDaemon = (
  runtime: IntegrationRuntime,
  retainedStartLock: RetainedStartLock | undefined,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const endpoint = endpointOf(runtime);
    const layout = layoutOf(runtime);
    if (endpoint.kind !== 'located' || layout.kind !== 'located') return;
    const running = yield* readRunningEnrollment(runtime, endpoint);
    if (running.kind === 'read' && running.state !== 'uninitialized') return;
    const stopInput = { stateDirectory: layout.stateDirectory };
    const stopped = yield* retainedStartLock === undefined
      ? stopRecordedDaemon(stopInput)
      : stopRecordedDaemonUnderRetainedLock(stopInput, retainedStartLock);
    if (stopped.kind !== 'stopped' && stopped.kind !== 'not-running') {
      runtime.stderr.write('The daemon that setup started could not be stopped.\n');
    }
  });

const refuseWhileDaemonRuns = (runtime: IntegrationRuntime, requestId: string): number =>
  reportCommandFailure(runtime, integrationExitCodes.rejection, setupWhileDaemonRunsMessage, {
    requestId,
    failureCode: 'daemon_running',
  });

const answerWhileDaemonRuns = (input: {
  readonly runtime: IntegrationRuntime;
  readonly endpoint: LocatedEndpoint;
  readonly requestId: string;
  readonly configDirectory: string;
  readonly whenUnreachable: 'report-transport-error' | 'refuse';
  readonly again: SetupAgain;
}): Effect.Effect<number> =>
  readRunningEnrollment(input.runtime, input.endpoint).pipe(
    Effect.map((running) => {
      if (running.kind === 'unreachable') {
        return input.whenUnreachable === 'refuse'
          ? refuseWhileDaemonRuns(input.runtime, input.requestId)
          : reportTransportError({
              runtime: input.runtime,
              cause: running.cause,
              secret: undefined,
              requestId: input.requestId,
              idempotencyKey: undefined,
            });
      }
      return (
        answerSettledEnrollment({
          runtime: input.runtime,
          requestId: input.requestId,
          configDirectory: input.configDirectory,
          state: running.state,
          daemonHuman: { kind: 'unreported' },
          again: input.again,
        }) ?? refuseWhileDaemonRuns(input.runtime, input.requestId)
      );
    }),
  );

const executeStatus = (
  runtime: IntegrationRuntime,
  prepared: PreparedCommand,
  key: ProcessSessionKey,
): Effect.Effect<number, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      const requestId = requestIdFor(prepared);
      const endpoint = endpointOf(runtime);
      const layout = layoutOf(runtime);
      if (endpoint.kind !== 'located' || layout.kind !== 'located') {
        return fail(
          runtime,
          integrationExitCodes.connectionFailure,
          requestId,
          pathsRefusalDetail(endpoint, layout),
        );
      }
      const stored = readValidatedStoredHumanId(endpoint);
      if (stored.kind === 'unreadable') {
        return fail(
          runtime,
          integrationExitCodes.rejection,
          requestId,
          'The enrollment record cannot be read.',
        );
      }
      const running = yield* daemonReachability({ platform: runtime.platform, env: runtime.env });
      if (!running.ready) {
        return fail(runtime, integrationExitCodes.connectionFailure, requestId, running.detail);
      }
      const enrollment = yield* Effect.tryPromise({
        try: () =>
          ceremonyCall(runtime, endpoint, { method: 'identity.enrollment.begin', payload: {} }),
        catch: (cause) => cause,
      });
      const state = enrollmentStateOf(enrollment.payload);
      if (state === undefined) {
        return fail(runtime, integrationExitCodes.protocolError, requestId, 'MALFORMED_RESPONSE');
      }
      if (state !== 'initialized') {
        return succeed(
          runtime,
          requestId,
          { enrollment: state, daemon: 'reachable' },
          'not enrolled',
        );
      }
      const humanId = prepared.command.kind === 'status' ? prepared.command.humanId : undefined;
      const storedHumanId =
        humanId ?? (stored.kind === 'present' ? stored.record.humanId : undefined);
      if (storedHumanId === undefined) {
        return fail(
          runtime,
          integrationExitCodes.rejection,
          requestId,
          'enrolled human unavailable',
        );
      }
      const challenge = yield* beginHumanAuthentication({ endpoint, key, humanId: storedHumanId });
      const secret = yield* readPassphrase({
        runtime,
        secretFd: prepared.secretFd,
        automation: prepared.automation,
        confirm: false,
      });
      if (secret.kind === 'rejected') {
        return fail(runtime, integrationExitCodes.rejection, requestId, secret.message);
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
      const invoked = yield* Effect.tryPromise({
        try: () => invokeStatus({ endpoint, key, session, requestId }),
        catch: (cause) => cause,
      });
      const output = isRecord(invoked) && 'output' in invoked ? invoked.output : invoked;
      return succeed(runtime, requestId, output, 'Accepted lifecycle.status.');
    }),
  );

const executeReceipt = (input: {
  readonly runtime: IntegrationRuntime;
  readonly prepared: PreparedCommand;
  readonly key: ProcessSessionKey;
  readonly endpoint: LocatedEndpoint;
  readonly requestId: string;
  readonly configDirectory: string;
}): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const storedAttempt = readEnrollmentClient(input.configDirectory);
    if (storedAttempt.kind === 'unreadable') {
      return fail(
        input.runtime,
        integrationExitCodes.rejection,
        input.requestId,
        'The enrollment record cannot be read.',
      );
    }
    const attemptId =
      (input.prepared.command.kind === 'setup' ? input.prepared.command.attemptId : undefined) ??
      (storedAttempt.kind === 'present' ? storedAttempt.record.attemptId : undefined);
    if (attemptId === undefined) {
      return fail(
        input.runtime,
        integrationExitCodes.rejection,
        input.requestId,
        'An enrollment attempt identifier is required.',
      );
    }
    const payload = yield* Effect.tryPromise({
      try: () =>
        readReceipt({
          runtime: input.runtime,
          endpoint: input.endpoint,
          key: input.key,
          attemptId,
        }),
      catch: (cause) => cause,
    });
    if (payload === undefined || payload.kind !== 'receipt') {
      return succeed(input.runtime, input.requestId, { kind: 'none' }, 'No enrollment receipt.');
    }
    const printed = printReceipt({
      runtime: input.runtime,
      requestId: input.requestId,
      configDirectory: input.configDirectory,
      attemptId,
      payload,
    });
    return printed ?? succeed(input.runtime, input.requestId, payload, 'No enrollment receipt.');
  });

const flaggedChoices = (
  runtime: IntegrationRuntime,
  command: Extract<PreparedCommand['command'], { kind: 'setup' }>,
):
  | SetupChoices
  | {
      readonly kind: 'prompt';
      readonly route: 'global' | 'decline' | undefined;
      readonly recoveryCodes: 'create' | 'decline' | undefined;
    }
  | { readonly message: string } => {
  const routed = choice(command.route, routeChoices);
  const recovery = choice(command.recoveryCodes, recoveryChoices);
  if (routed !== undefined && recovery !== undefined) {
    return { route: routed, recoveryCodes: recovery };
  }
  if (!runtime.stdinIsTTY) {
    return { message: 'Non-interactive setup requires --route and --recovery-codes.' };
  }
  return { kind: 'prompt', route: routed, recoveryCodes: recovery };
};

const promptChoices = (
  runtime: IntegrationRuntime,
  partial: {
    readonly route: 'global' | 'decline' | undefined;
    readonly recoveryCodes: 'create' | 'decline' | undefined;
  },
): Effect.Effect<SetupChoices | { readonly message: string }> =>
  Effect.gen(function* () {
    const route =
      partial.route ??
      (yield* readChoice(
        runtime,
        'Route otherwise unmatched approvals to this human? [global/decline] ',
        routeChoices,
      ));
    if (typeof route !== 'string') return route;
    const codes =
      partial.recoveryCodes ??
      (yield* readChoice(runtime, 'Create recovery codes? [create/decline] ', recoveryChoices));
    if (typeof codes !== 'string') return codes;
    return { route, recoveryCodes: codes };
  });

const normalizedDigest = (text: string): Buffer =>
  createHash('sha256').update(text.normalize('NFKC'), 'utf8').digest();

const matchesUnlockDigest = (unlockDigest: Buffer, passphrase: string): boolean => {
  const digest = normalizedDigest(passphrase);
  try {
    return timingSafeEqual(unlockDigest, digest);
  } finally {
    digest.fill(0);
  }
};

const wipedWhenEqualToUnlock = (unlockDigest: Buffer, secret: SetupSecret): boolean => {
  if (!secret.reveal((passphrase) => matchesUnlockDigest(unlockDigest, passphrase))) return false;
  secret.wipe();
  return true;
};

const unlockPassphraseMustDiffer = 'The unlock passphrase must differ from the login passphrase.';

type LoginReadSource = ReturnType<typeof nothingReadOffTheTerminal>;

const refusedAfterTheLoginRead = (input: {
  readonly runtime: IntegrationRuntime;
  readonly source: LoginReadSource;
  readonly message: string;
}): Effect.Effect<SettledRefusal> =>
  input.source === 'at-the-terminal'
    ? refusalAfterProtectedRead({
        stream: input.runtime.stdin,
        text: { refused: input.message, cancelled: cancelledAnswerMessage },
      })
    : Effect.succeed(
        refusedWithNothingUnread({ nothingUnread: input.source, message: input.message }),
      );

type SetupSecret = Extract<
  Effect.Success<ReturnType<typeof readPassphrase>>,
  { readonly kind: 'secret' }
>;

const readSetupPassphrase = (input: {
  readonly runtime: IntegrationRuntime;
  readonly secretFd: number | undefined;
  readonly automation: boolean;
  readonly markerGate: MarkerGate;
  readonly again: SetupAgain;
  readonly source: LoginReadSource;
}) => {
  input.runtime.stderr.write(`${authorityExplanation}\n`);
  return Effect.flatMap(
    readPassphrase({
      runtime: input.runtime,
      secretFd: input.secretFd,
      automation: input.automation,
      confirm: input.runtime.stdinIsTTY && input.secretFd === undefined,
      markerGate: input.markerGate,
    }),
    encodableSetupPassphrase({
      again: input.again,
      runtime: input.runtime,
      source: input.source,
    }),
  );
};

const encodableSetupPassphrase =
  (input: {
    readonly again: SetupAgain;
    readonly runtime: IntegrationRuntime;
    readonly source: LoginReadSource;
  }) =>
  (secret: SettledSecretRead): Effect.Effect<SettledSecretRead> => {
    if (secret.kind === 'rejected') return Effect.succeed(secret);
    const encoded = secret.reveal(encodePassphrase);
    if (encoded.kind === 'encoded') {
      encoded.bytes.fill(0);
      return Effect.succeed(secret);
    }
    secret.wipe();
    return refusedAfterTheLoginRead({
      runtime: input.runtime,
      source: input.source,
      message: `invalid-secret: ${encoded.reason}. Run \`${input.again.setup}\` again with a different login passphrase.`,
    });
  };

const passphraseStrengthSubject = {
  heading: 'Login passphrase',
  noun: 'login passphrase',
  flag: acceptLoginPassphraseFlag,
} as const;

const unlockPassphraseStrengthSubject = {
  heading: 'Unlock passphrase',
  noun: 'unlock passphrase',
  flag: '--accept-unlock-passphrase',
} as const;

const strengthWarningRefusal = (input: {
  readonly runtime: IntegrationRuntime;
  readonly subject: typeof passphraseStrengthSubject | typeof unlockPassphraseStrengthSubject;
  readonly listed: string;
  readonly accepted: boolean;
}): Effect.Effect<SettledRefusal | undefined> =>
  Effect.gen(function* () {
    const { runtime, subject, listed } = input;
    const warning = `${subject.heading} strength warning: ${listed}.\n`;
    const readable = nothingReadAtTheTerminal({ stdinIsTTY: runtime.stdinIsTTY });
    if (input.accepted || readable !== 'can-read') runtime.stderr.write(warning);
    if (input.accepted) return undefined;
    if (readable !== 'can-read') {
      return refusedWithNothingUnread({
        nothingUnread: readable,
        message: `The ${subject.noun} was refused (${listed}). Pass ${subject.flag} to keep it.`,
      });
    }
    const override = yield* readChoice(
      runtime,
      `${warning}Use this ${subject.noun} anyway? [accept/decline] `,
      overrideChoices,
    );
    if (typeof override !== 'string') return override;
    if (override === 'accept') return undefined;
    return yield* refusalAfterProtectedRead({
      stream: runtime.stdin,
      text: {
        refused: `The ${subject.noun} was refused (${listed}).`,
        cancelled: cancelledAnswerMessage,
      },
    });
  });

const unlockStrengthRefusal = (input: {
  readonly runtime: IntegrationRuntime;
  readonly unlock: string;
  readonly acceptUnlockPassphrase: boolean;
}): Effect.Effect<SettledRefusal | undefined> => {
  const reasons = enrollmentPassphraseStrengthFindings(input.unlock.normalize('NFKC'));
  if (reasons.length === 0) return Effect.succeed(undefined);
  return strengthWarningRefusal({
    runtime: input.runtime,
    subject: unlockPassphraseStrengthSubject,
    listed: reasons.join(', '),
    accepted: input.acceptUnlockPassphrase,
  });
};

interface SetupPassphraseReads {
  readonly unlock: (unlockSecretFd: number | undefined) => Effect.Effect<UnlockPassphraseRead>;
  readonly login: () => Effect.Effect<SettledSecretRead>;
  readonly typedSource: (unlockSecretFd: number | undefined) => LoginReadSource;
}

const setupPassphraseReads = (
  runtime: IntegrationRuntime,
  prepared: PreparedCommand,
): SetupPassphraseReads => {
  const gate = markerGate();
  const loginSource = nothingReadOffTheTerminal({
    stdinIsTTY: runtime.stdinIsTTY,
    descriptor: prepared.secretFd,
  });
  const preset = runtime.setupUnlockPassphrase;
  const again = setupAgainOf(runtime, prepared);
  return {
    typedSource: (unlockSecretFd) => {
      const unlockSource =
        preset === undefined
          ? nothingReadOffTheTerminal({
              stdinIsTTY: runtime.stdinIsTTY,
              descriptor: unlockSecretFd,
            })
          : loginSource;
      return unlockSource === 'at-the-terminal' ? unlockSource : loginSource;
    },
    unlock: (unlockSecretFd) =>
      preset !== undefined
        ? Effect.succeed({ kind: 'unlock', bytes: preset() })
        : readUnlockPassphrase({
            source: runtime,
            unlockSecretFd,
            confirm: true,
            automation: prepared.automation,
            markerGate: gate,
          }),
    login: () =>
      readSetupPassphrase({
        runtime,
        secretFd: prepared.secretFd,
        automation: prepared.automation,
        markerGate: gate,
        again,
        source: loginSource,
      }),
  };
};

interface SecretsBeforeDaemonStart {
  readonly runtime: IntegrationRuntime;
  readonly unlockSecretFd: number | undefined;
  readonly acceptUnlockPassphrase: boolean;
  readonly firstStart: () => boolean;
  readonly reads: SetupPassphraseReads;
  readonly keepUnlockDigest: (digest: Buffer) => void;
  readonly keepPassphrase: (secret: SetupSecret) => void;
}

const readSecretsBeforeDaemonStart = (
  input: SecretsBeforeDaemonStart,
): Effect.Effect<UnlockPassphraseRead> => {
  const typedSource = input.reads.typedSource(input.unlockSecretFd);
  return Effect.flatMap(input.reads.unlock(input.unlockSecretFd), (unlock) =>
    unlock.kind === 'rejected'
      ? Effect.succeed(unlock)
      : checkUnlockThenReadLogin({ ...input, typedSource }, unlock).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (exit._tag === 'Failure' || exit.value.kind === 'rejected') unlock.bytes.fill(0);
            }),
          ),
        ),
  );
};

const checkUnlockThenReadLogin = (
  input: SecretsBeforeDaemonStart & { readonly typedSource: LoginReadSource },
  unlock: Extract<UnlockPassphraseRead, { readonly kind: 'unlock' }>,
): Effect.Effect<UnlockPassphraseRead> =>
  Effect.gen(function* () {
    const { runtime } = input;
    const unlockText = unlock.bytes.toString('utf8');
    const strengthRefusal = yield* unlockStrengthRefusal({
      runtime,
      unlock: unlockText,
      acceptUnlockPassphrase: input.acceptUnlockPassphrase,
    });
    if (strengthRefusal !== undefined) return strengthRefusal;
    const unlockDigest = normalizedDigest(unlockText);
    input.keepUnlockDigest(unlockDigest);
    if (!input.firstStart()) return unlock;
    const secret = yield* input.reads.login();
    if (secret.kind === 'rejected') return secret;
    if (wipedWhenEqualToUnlock(unlockDigest, secret)) {
      return yield* refusedAfterTheLoginRead({
        runtime,
        source: input.typedSource,
        message: unlockPassphraseMustDiffer,
      });
    }
    input.keepPassphrase(secret);
    return unlock;
  });

const executeSetup = (
  runtime: IntegrationRuntime,
  prepared: PreparedCommand,
  key: ProcessSessionKey | undefined,
): Effect.Effect<number, unknown> => {
  let unlockDigest: Buffer | undefined;
  let passphraseReadBeforeStart: SetupSecret | undefined;
  let spawnedDaemon = false;
  let retainedStartLock: RetainedStartLock | undefined;
  let admittedAttempt: Parameters<typeof cancelAttempt>[0] | undefined;
  const reads = setupPassphraseReads(runtime, prepared);
  return Effect.gen(function* () {
    const requestId = requestIdFor(prepared);
    if (prepared.command.kind !== 'setup' || key === undefined) {
      return fail(
        runtime,
        integrationExitCodes.rejection,
        requestId,
        'Setup requires a process key.',
      );
    }
    const acceptLoginPassphrase = prepared.command.acceptLoginPassphrase;
    const again = setupAgainOf(runtime, prepared);
    const endpoint = endpointOf(runtime);
    const layout = layoutOf(runtime);
    if (endpoint.kind !== 'located' || layout.kind !== 'located') {
      return fail(
        runtime,
        integrationExitCodes.connectionFailure,
        requestId,
        pathsRefusalDetail(endpoint, layout),
      );
    }
    const host = hostFactsOf(runtime);
    const refusal = windowsMountRefusal({ platform: runtime.platform, layout, host });
    if (refusal !== undefined) {
      const described = describeMountRefusal(refusal);
      return reportCommandFailure(runtime, integrationExitCodes.rejection, described.message, {
        requestId,
        failureCode: described.code,
      });
    }
    if (prepared.command.receipt) {
      const running = yield* daemonReachability({ platform: runtime.platform, env: runtime.env });
      if (!running.ready) {
        return fail(runtime, integrationExitCodes.connectionFailure, requestId, running.detail);
      }
      return yield* executeReceipt({
        runtime,
        prepared,
        key,
        endpoint,
        requestId,
        configDirectory: layout.configDirectory,
      });
    }
    if (
      (prepared.command.acceptUnlockPassphrase || prepared.command.unlockSecretFd !== undefined) &&
      !prepared.automation
    ) {
      return fail(
        runtime,
        integrationExitCodes.rejection,
        requestId,
        loginPassphraseRefusals.terminalRequired,
      );
    }
    if ((yield* daemonReachability({ platform: runtime.platform, env: runtime.env })).ready) {
      return yield* answerWhileDaemonRuns({
        runtime,
        endpoint,
        requestId,
        configDirectory: layout.configDirectory,
        whenUnreachable: 'report-transport-error',
        again,
      });
    }
    const licenseLine = shippedLicenseLine(runtime);
    if (licenseLine !== undefined) runtime.stderr.write(`${licenseLine}\n`);
    if (isWsl(runtime.platform, host)) {
      const support = yield* localWork('Reading the WSL keep-alive settings', () =>
        keepAliveSupport({ env: runtime.env, host }),
      );
      runtime.stderr.write(`${wslKeepAliveGuidance(support)}\n`);
    }
    const flagged = flaggedChoices(runtime, prepared.command);
    if ('message' in flagged) {
      return fail(runtime, integrationExitCodes.rejection, requestId, flagged.message);
    }
    const choices = 'kind' in flagged ? yield* promptChoices(runtime, flagged) : flagged;
    if ('message' in choices) {
      return fail(runtime, integrationExitCodes.rejection, requestId, choices.message);
    }
    const releaseRecorded = recordSetupRelease(runtime, layout);
    if (releaseRecorded !== undefined) {
      return fail(runtime, integrationExitCodes.protocolError, requestId, releaseRecorded);
    }
    const admitted = yield* prepareDaemonAdmission({
      platform: runtime.platform,
      env: runtime.env,
      readUnlockPassphrase: readSecretsBeforeDaemonStart({
        runtime,
        unlockSecretFd: prepared.command.unlockSecretFd,
        acceptUnlockPassphrase: prepared.command.acceptUnlockPassphrase,
        firstStart: () => !existsSync(layout.trustRecordPath),
        reads,
        keepUnlockDigest: (digest) => {
          unlockDigest = digest;
        },
        keepPassphrase: (secret) => {
          passphraseReadBeforeStart = secret;
        },
      }),
      publicKey: key.publicKey,
      host,
      ...(runtime.spawnSetupDaemon === undefined
        ? {}
        : { dependencies: { spawnDaemon: runtime.spawnSetupDaemon } }),
      onDaemonKept: (daemon) => {
        spawnedDaemon = true;
        if (daemon.admission.kind === 'admitted') {
          admittedAttempt = { runtime, endpoint, key, attemptId: daemon.admission.attemptId };
        }
      },
    });
    spawnedDaemon = admitted.spawned;
    if (admitted.admission.kind === 'unlock-refused') {
      return fail(runtime, integrationExitCodes.rejection, requestId, admitted.admission.message);
    }
    if (admitted.admission.kind === 'daemon-running') {
      return yield* answerWhileDaemonRuns({
        runtime,
        endpoint,
        requestId,
        configDirectory: layout.configDirectory,
        whenUnreachable: 'refuse',
        again,
      });
    }
    if (
      admitted.admission.kind === 'unavailable' ||
      admitted.admission.kind === 'start-lock-release-failed'
    ) {
      if (admitted.admission.kind === 'start-lock-release-failed') {
        retainedStartLock = admitted.admission.retainedStartLock;
      }
      return fail(
        runtime,
        integrationExitCodes.connectionFailure,
        requestId,
        admitted.admission.detail,
      );
    }
    const filesReady = yield* waitForInstallationFiles(layout);
    if (!filesReady) {
      return fail(
        runtime,
        integrationExitCodes.connectionFailure,
        requestId,
        'daemon did not become ready',
      );
    }
    const begunOutcome = yield* Effect.tryPromise({
      try: () =>
        ceremonyCall(runtime, endpoint, { method: 'identity.enrollment.begin', payload: {} }),
      catch: (cause) => cause,
    }).pipe(
      Effect.match({
        onSuccess: (result) => ({ ok: true as const, result }),
        onFailure: (cause) => ({ ok: false as const, cause }),
      }),
    );
    if (!begunOutcome.ok) {
      return reportTransportError({
        runtime,
        cause: begunOutcome.cause,
        secret: undefined,
        requestId,
        idempotencyKey: undefined,
      });
    }
    const begunState = enrollmentStateOf(begunOutcome.result.payload);
    const settled = answerSettledEnrollment({
      runtime,
      requestId,
      configDirectory: layout.configDirectory,
      state: settledState(begunState, admitted.admission),
      daemonHuman: daemonHumanOf(admitted.admission),
      again,
    });
    if (settled !== undefined) return settled;
    if (admitted.admission.kind !== 'admitted') {
      const reason =
        admitted.admission.kind === 'rejected' ? admitted.admission.reason : 'unavailable';
      return fail(
        runtime,
        integrationExitCodes.rejection,
        requestId,
        `Enrollment admission was rejected: ${reason}.`,
      );
    }
    const attemptId = admitted.admission.attemptId;
    rememberClient(layout.configDirectory, { version: 'enrollment-client.v1', attemptId });
    return yield* completeAdmittedAttempt({
      runtime,
      key,
      endpoint,
      requestId,
      configDirectory: layout.configDirectory,
      attemptId,
      choices,
      acceptLoginPassphrase,
      unlockDigest,
      passphraseReadBeforeStart,
      readLogin: reads.login,
      again,
    });
  }).pipe(
    Effect.onExit((exit) => {
      const attempt = admittedAttempt;
      return attempt === undefined || setupSucceeded(exit)
        ? Effect.void
        : localWork('Cancelling the unfinished enrollment', () => cancelAttempt(attempt)).pipe(
            Effect.catch((failed) =>
              Effect.sync(() => {
                runtime.stderr.write(`${failed.message}.\n`);
              }),
            ),
          );
    }),
    Effect.onExit((exit) =>
      spawnedDaemon && !setupSucceeded(exit)
        ? stopUnenrolledDaemon(runtime, retainedStartLock)
        : Effect.void,
    ),
    Effect.ensuring(
      Effect.sync(() => {
        unlockDigest?.fill(0);
        passphraseReadBeforeStart?.wipe();
      }),
    ),
    exitingOnTermination,
  );
};

const completeAdmittedAttempt = (input: {
  readonly runtime: IntegrationRuntime;
  readonly key: ProcessSessionKey;
  readonly endpoint: LocatedEndpoint;
  readonly requestId: string;
  readonly configDirectory: string;
  readonly attemptId: string;
  readonly choices: SetupChoices;
  readonly acceptLoginPassphrase: boolean;
  readonly unlockDigest: Buffer | undefined;
  readonly passphraseReadBeforeStart: SetupSecret | undefined;
  readonly readLogin: () => Effect.Effect<SettledSecretRead>;
  readonly again: SetupAgain;
}): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const {
      runtime,
      key,
      endpoint,
      requestId,
      configDirectory,
      attemptId,
      choices,
      acceptLoginPassphrase,
      unlockDigest,
      again,
    } = input;
    const secret = input.passphraseReadBeforeStart ?? (yield* input.readLogin());
    if (secret.kind === 'rejected') {
      return fail(runtime, integrationExitCodes.rejection, requestId, secret.message);
    }
    const refuseAsUnlockPassphrase = () =>
      fail(runtime, integrationExitCodes.rejection, requestId, unlockPassphraseMustDiffer);
    if (
      input.passphraseReadBeforeStart === undefined &&
      unlockDigest !== undefined &&
      wipedWhenEqualToUnlock(unlockDigest, secret)
    ) {
      return refuseAsUnlockPassphrase();
    }
    return yield* Effect.ensuring(
      Effect.gen(function* () {
        let sentEnrollment: ChangeInFlight | undefined;
        const completeOnce = (strengthOverride: boolean) => {
          sentEnrollment = undefined;
          return secret.reveal((text) => {
            const signed = completionSignature({
              key,
              attemptId,
              secret: text,
              strengthOverride,
              routeChoice: choices.route,
              recoveryCodeChoice: choices.recoveryCodes,
            });
            if ('message' in signed) return Promise.reject(new Error(signed.message));
            sentEnrollment = beginChange(
              { operationId: 'identity.enrollment.complete' },
              ({ unknown }) => {
                lostCompletion(unknown);
              },
            );
            return ceremonyCall(runtime, endpoint, {
              method: 'identity.enrollment.complete',
              payload: {
                attemptId,
                signature: signed.signature,
                secret: text,
                strengthOverride,
                routeChoice: choices.route,
                recoveryCodeChoice: choices.recoveryCodes,
              },
            });
          });
        };
        const completeOrReceipt = (strengthOverride: boolean) =>
          Effect.tryPromise({
            catch: (cause) => cause,
            try: async (): Promise<
              | {
                  readonly kind: 'answered';
                  readonly answer: { readonly method: string; readonly payload: unknown };
                }
              | { readonly kind: 'unknown'; readonly unknown: InvocationOutcomeUnknown }
            > => {
              try {
                return { kind: 'answered', answer: await completeOnce(strengthOverride) };
              } catch (cause) {
                if (cause instanceof TerminationReceived) throw cause;
                const unknown = sentEnrollment?.lostAfter(cause);
                const receipt = readReceipt({ runtime, endpoint, key, attemptId });
                const payload =
                  unknown === undefined ? await receipt : await receipt.catch(() => undefined);
                if (payload?.kind === 'receipt') {
                  return {
                    kind: 'answered',
                    answer: { method: 'identity.enrollment.receipt', payload },
                  };
                }
                if (unknown !== undefined) return { kind: 'unknown', unknown };
                throw cause;
              } finally {
                sentEnrollment?.answered();
              }
            },
          });
        const lostCompletion = (unknown: InvocationOutcomeUnknown): number =>
          reportOutcomeUnknownFailure(runtime, {
            requestId,
            unknown,
            advice: {
              kind: 'setup',
              setup: again.setup,
              recoveryCodesCreated: choices.recoveryCodes === 'create',
            },
            attemptId,
          });
        const matchesUnlock = (candidate: Record<string, unknown> | undefined): boolean =>
          candidate?.kind === 'rejected' &&
          candidate.reason === ENROLLMENT_MATCHES_UNLOCK_PASSPHRASE;
        const completed = yield* completeOrReceipt(false);
        if (completed.kind === 'unknown') return lostCompletion(completed.unknown);
        const payload = isRecord(completed.answer.payload) ? completed.answer.payload : undefined;
        if (matchesUnlock(payload)) return refuseAsUnlockPassphrase();
        if (payload?.kind === 'strength-warning') {
          const reasons = Array.isArray(payload.reasons) ? payload.reasons.join(', ') : 'weak';
          const refusal = yield* strengthWarningRefusal({
            runtime,
            subject: passphraseStrengthSubject,
            listed: reasons,
            accepted: acceptLoginPassphrase,
          });
          if (refusal !== undefined) {
            return fail(runtime, integrationExitCodes.rejection, requestId, refusal.message);
          }
          const overridden = yield* completeOrReceipt(true);
          if (overridden.kind === 'unknown') return lostCompletion(overridden.unknown);
          const overriddenPayload = isRecord(overridden.answer.payload)
            ? overridden.answer.payload
            : undefined;
          if (matchesUnlock(overriddenPayload)) return refuseAsUnlockPassphrase();
          const printed =
            overriddenPayload === undefined
              ? undefined
              : printReceipt({
                  runtime,
                  requestId,
                  configDirectory,
                  attemptId,
                  payload: overriddenPayload,
                });
          return (
            printed ??
            fail(runtime, integrationExitCodes.rejection, requestId, 'Enrollment did not complete.')
          );
        }
        if (
          payload?.kind === 'receipt' ||
          payload?.kind === 'enrolled' ||
          payload?.kind === 'already-completed'
        ) {
          const printed = printReceipt({
            runtime,
            requestId,
            configDirectory,
            attemptId,
            payload: payload.kind === 'receipt' && isRecord(payload.receipt) ? payload : payload,
          });
          if (printed !== undefined) return printed;
        }
        const reason =
          payload !== undefined && typeof payload.reason === 'string' ? payload.reason : 'rejected';
        return fail(
          runtime,
          integrationExitCodes.rejection,
          requestId,
          `Enrollment did not complete: ${reason}.`,
        );
      }),
      Effect.sync(() => {
        secret.wipe();
      }),
    );
  });

const profileLabels: Readonly<Record<RecordedInstallationProfile, string>> = {
  'same-user': 'same-user',
  'agent-computer': "agent's own computer",
};

const markerAnswers = ['yes', 'no'] as const;

type ProfileStep =
  | {
      readonly kind: 'enroll';
      readonly profile: RecordedInstallationProfile;
      readonly fresh: boolean;
    }
  | { readonly kind: 'switched'; readonly profile: RecordedInstallationProfile }
  | { readonly kind: 'refused'; readonly refusal: SettledRefusal };

const refusedAfterTheProfilePrompt = (
  runtime: IntegrationRuntime,
  message: string,
): Effect.Effect<ProfileStep> =>
  Effect.map(
    refusalAfterProtectedRead({
      stream: runtime.stdin,
      text: { refused: message, cancelled: cancelledAnswerMessage },
    }),
    (refusal): ProfileStep => ({ kind: 'refused', refusal }),
  );

const refusedWithoutAProfilePrompt = (message: string): ProfileStep => ({
  kind: 'refused',
  refusal: refusedWithNothingUnread({ nothingUnread: nothingReadBeforeThePrompt(), message }),
});

type ProfilePrompt =
  | { readonly kind: 'answered' }
  | { readonly kind: 'none'; readonly nothingUnread: NothingRead };

type AskedProfile =
  | {
      readonly kind: 'chosen';
      readonly profile: RecordedInstallationProfile;
      readonly prompt: ProfilePrompt;
    }
  | { readonly kind: 'refused'; readonly refusal: SettledRefusal };

const chosenWithoutAPrompt = (profile: RecordedInstallationProfile): AskedProfile => ({
  kind: 'chosen',
  profile,
  prompt: { kind: 'none', nothingUnread: nothingReadBeforeThePrompt() },
});

const askedProfile = (runtime: IntegrationRuntime): Effect.Effect<AskedProfile> => {
  if (!runtime.stdinIsTTY || !aiClientMarkerSet(runtime.env)) {
    return Effect.succeed(chosenWithoutAPrompt('same-user'));
  }
  return Effect.map(
    readChoice(runtime, agentComputerMarkerQuestion, markerAnswers, 'no'),
    (answer): AskedProfile =>
      typeof answer === 'string'
        ? {
            kind: 'chosen',
            profile: answer === 'yes' ? 'agent-computer' : 'same-user',
            prompt: { kind: 'answered' },
          }
        : { kind: 'refused', refusal: answer },
  );
};

const refusedAfterTheChoice = (input: {
  readonly runtime: IntegrationRuntime;
  readonly prompt: ProfilePrompt;
  readonly message: string;
}): Effect.Effect<ProfileStep> =>
  input.prompt.kind === 'answered'
    ? refusedAfterTheProfilePrompt(input.runtime, input.message)
    : Effect.succeed({
        kind: 'refused',
        refusal: refusedWithNothingUnread({
          nothingUnread: input.prompt.nothingUnread,
          message: input.message,
        }),
      });

const confirmAgentComputer = (runtime: IntegrationRuntime): Effect.Effect<ConsentAnswer> =>
  askConsent({ stderr: runtime.stderr, input: runtime }, () =>
    oneScreen([
      phraseStep({
        shown: joined(
          joinedWith(agentComputerStatements, '\n\n'),
          literal('\n\n'),
          agentComputerConfirmPrompt,
        ),
        phrase: agentComputerConfirmPhrase,
      }),
    ]),
  );

const confirmLeavingAgentComputer = (runtime: IntegrationRuntime): Effect.Effect<ConsentAnswer> =>
  askConsent({ stderr: runtime.stderr, input: runtime }, () =>
    oneScreen([
      phraseStep({
        shown: joined(leaveAgentComputerStatement, literal('\n\n'), leaveAgentComputerPrompt),
        phrase: agentComputerConfirmPhrase,
      }),
    ]),
  );

const confirmProfileChange = (input: {
  readonly runtime: IntegrationRuntime;
  readonly from: RecordedInstallationProfile;
  readonly to: RecordedInstallationProfile;
}): Effect.Effect<ConsentAnswer | 'confirmed-without-a-prompt'> => {
  if (input.to === 'agent-computer') return confirmAgentComputer(input.runtime);
  if (input.from === 'agent-computer') return confirmLeavingAgentComputer(input.runtime);
  return Effect.succeed('confirmed-without-a-prompt');
};

const declinedProfileRefusal = (input: {
  readonly refused: ConsentRefused;
  readonly to: RecordedInstallationProfile;
}): SettledRefusal =>
  input.refused.kind === 'declined'
    ? input.refused.refusal.instead(
        `The install profile did not change. To use the ${profileLabels[input.to]} profile, run stendar setup --profile ${posixWord(input.to)} again and type yes.`,
      )
    : input.refused.refusal;

const keptStateDirectoryNote = (input: {
  readonly stateDirectory: string;
  readonly home: string;
}): string =>
  input.stateDirectory.startsWith(`${input.home}/.local/state/`)
    ? `Stendar keeps its state in ${input.stateDirectory}, where it already is. Some agent computers, such as Grok Bot's, drop ~/.local/state when they update. Back up that directory, or set up again on a fresh install to use ~/stendar/state.`
    : `Stendar keeps its state in ${input.stateDirectory}, where it already is.`;

type ProfileState =
  | { readonly kind: 'existing'; readonly directory: string }
  | { readonly kind: 'new'; readonly directory: string }
  | { readonly kind: 'default' };

type StateProbe =
  | { readonly kind: 'holds' | 'empty' }
  | { readonly kind: 'unreadable'; readonly message: string };

const probeState = (stateDirectory: string): StateProbe => {
  try {
    return { kind: installationHoldsState(stateDirectory) ? 'holds' : 'empty' };
  } catch (cause) {
    return {
      kind: 'unreadable',
      message: `Setup could not check whether ${stateDirectory} holds Stendar's database${errnoSuffix(cause)}. Make that directory readable, or move it away.`,
    };
  }
};

const profileStateDirectory = (input: {
  readonly current: string;
  readonly home: string;
  readonly wanted: RecordedInstallationProfile;
  readonly installed: boolean;
}): ProfileState | Extract<StateProbe, { readonly kind: 'unreadable' }> => {
  const current = probeState(input.current);
  if (current.kind === 'unreadable') return current;
  if (current.kind === 'holds') return { kind: 'existing', directory: input.current };
  const agentDirectory = agentComputerStateDirectory(input.home);
  if (input.wanted === 'agent-computer') {
    const agent = probeState(agentDirectory);
    if (agent.kind === 'unreadable') return agent;
    if (agent.kind === 'holds') return { kind: 'existing', directory: agentDirectory };
  }
  if (input.installed) return { kind: 'new', directory: input.current };
  return input.wanted === 'agent-computer'
    ? { kind: 'new', directory: agentDirectory }
    : { kind: 'default' };
};

const enrolledCredentialAdvice =
  'Credentials issued before this change keep their scopes, and some may approve on a card. Run stendar credential list, then stendar mcp setup <client> again for each client.';

const stateOverrideVariable = 'STENDAR_LOCAL_RUNTIME_STATE_DIR';

const recordSetupRelease = (
  runtime: IntegrationRuntime,
  layout: { readonly configDirectory: string; readonly stateDirectory: string },
): string | undefined => {
  const probed = probeState(layout.stateDirectory);
  if (probed.kind === 'unreadable') {
    return `${probed.message} Setup stopped before it started the daemon.`;
  }
  if (probed.kind === 'holds') return undefined;
  const { stamp } = releaseSourceOf(runtime);
  try {
    writeSetupReleaseRecord(layout.configDirectory, {
      release: stamp.kind === 'release' ? stamp.version : 'development',
      stateDirectory: layout.stateDirectory,
    });
    return undefined;
  } catch (cause) {
    return `The setup release record ${setupReleaseRecordPath(layout.configDirectory)} could not be written${errnoSuffix(cause)}. Setup stopped before it started the daemon.`;
  }
};

const recordProfile = (input: {
  readonly configDirectory: string;
  readonly change:
    | { readonly kind: 'remove' }
    | {
        readonly kind: 'write';
        readonly profile: RecordedInstallationProfile;
        readonly stateDirectory: string;
      };
}): { readonly kind: 'recorded' } | { readonly kind: 'refused'; readonly message: string } => {
  try {
    if (input.change.kind === 'remove') {
      removeInstallationProfileRecord(input.configDirectory);
    } else {
      writeInstallationProfileRecord(input.configDirectory, {
        profile: input.change.profile,
        stateDirectory: input.change.stateDirectory,
      });
    }
    return { kind: 'recorded' };
  } catch (cause) {
    return {
      kind: 'refused',
      message: `The install profile record ${installationProfileRecordPath(input.configDirectory)} could not be ${input.change.kind === 'remove' ? 'removed' : 'written'}${errnoSuffix(cause)}. The install profile did not change.`,
    };
  }
};

const chooseInstallProfile = (
  runtime: IntegrationRuntime,
  prepared: PreparedCommand,
): Effect.Effect<ProfileStep> =>
  Effect.gen(function* () {
    const flagged = prepared.command.kind === 'setup' ? prepared.command.profile : undefined;
    if (runtime.platform !== 'linux') {
      return flagged === 'agent-computer'
        ? refusedWithoutAProfilePrompt(
            "The agent's own computer profile is available on Linux only.",
          )
        : { kind: 'enroll', profile: 'same-user', fresh: false };
    }
    const configLayout = layoutOf(runtime, () => ({ kind: 'absent' }));
    if (configLayout.kind !== 'located')
      return { kind: 'enroll', profile: 'same-user', fresh: false };
    const record = readInstallationProfileRecord(configLayout.configDirectory);
    if (record.kind === 'unreadable') {
      return refusedWithoutAProfilePrompt(unreadableProfileRecordText(record.path));
    }
    const layout = layoutOf(runtime, () => record);
    if (layout.kind !== 'located') return { kind: 'enroll', profile: 'same-user', fresh: false };
    const current = record.kind === 'recorded' ? record.profile : 'same-user';
    const installed = existsSync(layout.trustRecordPath);
    const asked: AskedProfile =
      flagged !== undefined
        ? chosenWithoutAPrompt(flagged)
        : record.kind !== 'absent' || installed
          ? chosenWithoutAPrompt(current)
          : yield* askedProfile(runtime);
    if (asked.kind === 'refused') return asked;
    const wanted = asked.profile;
    if (wanted === current) return { kind: 'enroll', profile: current, fresh: !installed };
    if (runtime.env[stateOverrideVariable] !== undefined) {
      const message = `${stateOverrideVariable} is set, so setup cannot record where this profile keeps its state. Unset it, then run stendar setup again.`;
      return yield* refusedAfterTheChoice({ runtime, prompt: asked.prompt, message });
    }
    const confirmed = yield* confirmProfileChange({ runtime, from: current, to: wanted });
    const prompt: ProfilePrompt =
      confirmed === 'confirmed-without-a-prompt' ? asked.prompt : { kind: 'answered' };
    if (confirmed !== 'confirmed' && confirmed !== 'confirmed-without-a-prompt') {
      return {
        kind: 'refused',
        refusal: declinedProfileRefusal({ refused: confirmed, to: wanted }),
      };
    }
    const state = profileStateDirectory({
      current: layout.stateDirectory,
      home: layout.homeDirectory,
      wanted,
      installed,
    });
    if (state.kind === 'unreadable') {
      return yield* refusedAfterTheChoice({
        runtime,
        prompt,
        message: `${state.message} The install profile did not change.`,
      });
    }
    const recorded = recordProfile({
      configDirectory: layout.configDirectory,
      change:
        state.kind === 'default'
          ? { kind: 'remove' }
          : { kind: 'write', profile: wanted, stateDirectory: state.directory },
    });
    if (recorded.kind === 'refused') {
      return yield* refusedAfterTheChoice({ runtime, prompt, message: recorded.message });
    }
    if (state.kind === 'existing') {
      runtime.stderr.write(
        `${keptStateDirectoryNote({ stateDirectory: state.directory, home: layout.homeDirectory })}\n`,
      );
    } else if (state.kind === 'new') {
      runtime.stderr.write(`Stendar keeps its state in ${state.directory}.\n`);
    }
    const client = readEnrollmentClient(layout.configDirectory);
    const enrolled = installed && client.kind === 'present' && hasEnrolledReceipt(client.record);
    if (enrolled && wanted === 'agent-computer') {
      runtime.stderr.write(`${enrolledCredentialAdvice}\n`);
    }
    return enrolled
      ? { kind: 'switched', profile: wanted }
      : { kind: 'enroll', profile: wanted, fresh: !installed };
  });

const executeSameAccountSetup = (
  runtime: IntegrationRuntime,
  prepared: PreparedCommand,
  key: ProcessSessionKey | undefined,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const step = yield* chooseInstallProfile(runtime, prepared);
    if (step.kind === 'refused') {
      return fail(
        runtime,
        integrationExitCodes.rejection,
        requestIdFor(prepared),
        step.refusal.message,
      );
    }
    if (step.kind === 'switched') {
      return succeed(
        runtime,
        requestIdFor(prepared),
        { kind: 'profile', profile: step.profile },
        `Install profile: ${profileLabels[step.profile]}.`,
      );
    }
    const code = yield* executeSetup(runtime, prepared, key);
    const receipt = prepared.command.kind === 'setup' && prepared.command.receipt;
    if (
      step.profile === 'agent-computer' &&
      step.fresh &&
      !receipt &&
      code === integrationExitCodes.success
    ) {
      runtime.stderr.write(`${agentComputerApprovalNotice}\n`);
    }
    return code;
  });

const executeSetupForProfile = (
  runtime: IntegrationRuntime,
  prepared: PreparedCommand,
  key: ProcessSessionKey | undefined,
): Effect.Effect<number, unknown> => {
  const system = installationProfileOf(runtime) === 'system';
  if (prepared.command.kind === 'setup' && prepared.command.system && !system) {
    return Effect.succeed(
      fail(
        runtime,
        integrationExitCodes.rejection,
        requestIdFor(prepared),
        'No system install was found. Run sudo stendar install --system first.',
      ),
    );
  }
  if (prepared.command.kind === 'setup' && prepared.command.unlockSource !== undefined && !system) {
    return Effect.succeed(
      fail(
        runtime,
        integrationExitCodes.rejection,
        requestIdFor(prepared),
        '--unlock-source applies only to sudo stendar setup --system.',
      ),
    );
  }
  if (prepared.command.kind === 'setup' && prepared.command.profile !== undefined && system) {
    return Effect.succeed(
      fail(
        runtime,
        integrationExitCodes.rejection,
        requestIdFor(prepared),
        '--profile applies only to an install in your own account. A system install keeps the system service profile.',
      ),
    );
  }
  return system
    ? executeSystemSetup(runtime, (setupRuntime) => executeSetup(setupRuntime, prepared, key), {
        requested: prepared.command.kind === 'setup' ? prepared.command.unlockSource : undefined,
        choose: chooseUnlockSource(runtime, prepared),
      })
    : executeSameAccountSetup(runtime, prepared, key);
};

const chooseUnlockSource = (
  runtime: IntegrationRuntime,
  prepared: PreparedCommand,
): Effect.Effect<UnlockSource | { readonly message: string }> => {
  const flagged = prepared.command.kind === 'setup' ? prepared.command.unlockSource : undefined;
  if (flagged !== undefined) return Effect.succeed(flagged);
  if (!runtime.stdinIsTTY) return Effect.succeed('unattended');
  return readChoice(
    runtime,
    'After a restart, start Stendar unattended with a systemd-creds unlock key, or wait for the unlock passphrase at the terminal? [unattended/passphrase] (Enter for unattended) ',
    unlockSources,
    'unattended',
  );
};

export const executeCeremonyCommand = (
  runtime: IntegrationRuntime,
  prepared: PreparedCommand,
  key: ProcessSessionKey | undefined,
): Effect.Effect<number> => {
  const program =
    prepared.command.kind === 'status'
      ? key === undefined
        ? Effect.succeed(
            fail(
              runtime,
              integrationExitCodes.rejection,
              requestIdFor(prepared),
              'Status requires a process key.',
            ),
          )
        : executeStatus(runtime, prepared, key)
      : executeSetupForProfile(runtime, prepared, key);
  return Effect.matchEffect(stoppedAsFailure(program), {
    onFailure: (cause) =>
      Effect.sync(() =>
        reportTransportError({
          runtime,
          cause,
          secret: undefined,
          requestId: prepared.requestId ?? requestIdFor(prepared),
          idempotencyKey: undefined,
        }),
      ),
    onSuccess: (code) => Effect.succeed(code),
  });
};
