import type { Writable } from 'node:stream';
import { Effect } from 'effect';
import {
  MESSAGING_DECISION_MODE_FLAGS,
  MESSAGING_DECISION_MODES,
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
  MessagingDecisionSettingsSchema,
  messagingDecisionSettingsIsReduction,
  messagingDecisionSettingsMaterial,
  messagingWeaknessStatement,
  messagingWeaknessStatementRevision,
  type MessagingChannelId,
  type MessagingChannelKind,
  type MessagingDecisionSettings,
  type MessagingDecisionSettingsOperation,
} from '@stendar/control/authority/messaging';
import {
  messagingDecisionSettingsChangeContract,
  messagingDecisionSettingsReduceContract,
} from '@stendar/control/authority/messaging/operations';
import { consentRefusalText, type ConsentOutcome } from './consent-prompt.js';
import {
  changeState,
  containsSecretField,
  contractExitCode,
  type CuratedConnection,
  type OutcomeContract,
  record,
  type RecordValue,
  succeededOrReported,
  text,
} from './curated-support.js';
import {
  noLimitConfirmationRequired,
  noLimitConfirmations,
  noLimitPhrasePrompt,
  type NoLimitField,
} from './no-limit-confirmation.js';
import { integrationExitCodes } from './execute.js';
import { escaped, joined, literal, type TermsText } from './terminal-terms.js';

export const decisionSettingsContracts: Readonly<
  Record<MessagingDecisionSettingsOperation, OutcomeContract>
> = {
  [MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION]: messagingDecisionSettingsChangeContract,
  [MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION]: messagingDecisionSettingsReduceContract,
};

type DecisionSettingsConsentStep =
  | { readonly kind: 'yes-no'; readonly prompt: TermsText }
  | { readonly kind: 'phrase'; readonly prompt: TermsText; readonly phrase: string };

export interface DecisionSettingsRuntime {
  readonly stdout: { readonly write: (text: string) => unknown };
  readonly stderr: Writable;
  readonly connection: CuratedConnection;
  readonly confirmSteps: (
    steps: readonly DecisionSettingsConsentStep[],
  ) => Effect.Effect<ConsentOutcome>;
  readonly interactive: boolean;
}

export interface DecisionSettingsChannel {
  readonly channelId: MessagingChannelId;
  readonly version: number;
  readonly settings: MessagingDecisionSettings;
}

export interface DecisionSettingsRequest {
  readonly settings: MessagingDecisionSettings;
  readonly acceptWeakness: boolean;
  readonly confirmedNoLimit: ReadonlySet<NoLimitField>;
}

const rejectedExitCode = integrationExitCodes.rejection;
const protocolErrorExitCode = integrationExitCodes.protocolError;
const noLimitCap = 'no-limit';

const decisionModes: Readonly<Record<string, MessagingDecisionSettings['kind']>> =
  Object.fromEntries(
    MESSAGING_DECISION_MODES.map((mode) => [MESSAGING_DECISION_MODE_FLAGS[mode], mode]),
  );

export const decisionSettingsOf = (source: RecordValue): MessagingDecisionSettings => {
  const mode = decisionModes[text(source.mode) ?? ''];
  if (mode === undefined) {
    throw new Error('--mode must be notify, reject, or approve-and-reject.');
  }
  const cap = text(source.cap);
  const parsed = MessagingDecisionSettingsSchema.safeParse(
    cap === undefined
      ? { kind: mode }
      : {
          kind: mode,
          cap: cap === noLimitCap ? { kind: 'unbounded' } : { kind: 'bounded', amount: cap },
        },
  );
  if (!parsed.success) {
    throw new Error(
      `--cap is a positive USD amount or ${noLimitCap}, required with --mode approve-and-reject and refused otherwise.`,
    );
  }
  return parsed.data;
};

const line = (runtime: DecisionSettingsRuntime, value: unknown): void => {
  runtime.stdout.write(`${JSON.stringify(value)}\n`);
};

const malformedResponse = (runtime: DecisionSettingsRuntime): number => {
  line(runtime, { kind: 'command-failed', code: 'MALFORMED_RESPONSE' });
  runtime.stderr.write('malformed runtime response\n');
  return protocolErrorExitCode;
};

const consentedOrRefusalShown = (
  runtime: DecisionSettingsRuntime,
  outcome: ConsentOutcome,
): boolean => {
  if (outcome === 'confirmed') return true;
  if (outcome !== 'declined') runtime.stderr.write(`${consentRefusalText(outcome)}\n`);
  return false;
};

const weaknessAccepted = (input: {
  readonly runtime: DecisionSettingsRuntime;
  readonly kind: MessagingChannelKind;
  readonly request: DecisionSettingsRequest;
  readonly reduction: boolean;
  readonly question: TermsText;
}): Effect.Effect<
  'accepted' | 'declined' | 'confirmation_required' | 'no_limit_confirmation_required'
> =>
  Effect.gen(function* () {
    const { runtime, request } = input;
    const { settings } = request;
    if (input.reduction || settings.kind === 'notify') return 'accepted';
    const statementText = messagingWeaknessStatement({ kind: input.kind, settings });
    const statement = `${statementText}\n`;
    const noLimitAsked =
      settings.kind === 'approve_and_reject' &&
      settings.cap.kind === 'unbounded' &&
      !request.confirmedNoLimit.has('perActionNotional');
    if (!runtime.interactive) {
      runtime.stderr.write(statement);
      if (!request.acceptWeakness) return 'confirmation_required';
      return noLimitAsked ? 'no_limit_confirmation_required' : 'accepted';
    }
    const shownStatement = joined(escaped(statementText), literal('\n'));
    const noLimitStep = (shown: TermsText): DecisionSettingsConsentStep => ({
      kind: 'phrase',
      prompt: joined(shown, noLimitPhrasePrompt('perActionNotional')),
      phrase: noLimitConfirmations.perActionNotional.phrase,
    });
    if (request.acceptWeakness && !noLimitAsked) {
      runtime.stderr.write(statement);
      return 'accepted';
    }
    const steps: readonly DecisionSettingsConsentStep[] = request.acceptWeakness
      ? [noLimitStep(shownStatement)]
      : [
          { kind: 'yes-no', prompt: joined(shownStatement, input.question) },
          ...(noLimitAsked ? [noLimitStep(literal(''))] : []),
        ];
    const consented = yield* runtime.confirmSteps(steps);
    return consentedOrRefusalShown(runtime, consented) ? 'accepted' : 'declined';
  });

export const changeDecisionSettings = (input: {
  readonly runtime: DecisionSettingsRuntime;
  readonly kind: MessagingChannelKind;
  readonly channel: DecisionSettingsChannel;
  readonly request: DecisionSettingsRequest;
  readonly question: TermsText;
}): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const { runtime, channel, request } = input;
    const reduction = messagingDecisionSettingsIsReduction({
      current: channel.settings,
      next: request.settings,
    });
    const accepted = yield* weaknessAccepted({ ...input, reduction });
    if (accepted === 'confirmation_required') {
      runtime.stderr.write(
        'No terminal can confirm the weakness statement. Pass --accept-weakness to accept it.\n',
      );
      line(runtime, { kind: 'command-failed', code: 'WEAKNESS_CONFIRMATION_REQUIRED' });
      return rejectedExitCode;
    }
    if (accepted === 'no_limit_confirmation_required') {
      const refusal = noLimitConfirmationRequired('perActionNotional');
      runtime.stderr.write(`${refusal.message}\n`);
      line(runtime, { kind: 'command-failed', code: refusal.code });
      return rejectedExitCode;
    }
    if (accepted === 'declined') {
      line(runtime, { kind: 'declined' });
      return rejectedExitCode;
    }
    const operation = reduction
      ? MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION
      : MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION;
    const contract = decisionSettingsContracts[operation];
    const weaknessRevision = messagingWeaknessStatementRevision(input.kind);
    const materialVersions = messagingDecisionSettingsMaterial({
      operation,
      channelId: channel.channelId,
      channelVersion: channel.version,
      settings: request.settings,
      weaknessRevision,
    });
    const begun = record(
      yield* Effect.tryPromise({
        try: () => runtime.connection.beginFreshChallenge(operation, materialVersions),
        catch: (cause) => cause,
      }),
    );
    const challengeId = text(begun?.challengeId);
    const challenge = text(begun?.challenge);
    if (begun?.kind !== 'challenge' || challengeId === undefined || challenge === undefined) {
      return malformedResponse(runtime);
    }
    const result = yield* Effect.map(
      changeState(runtime.connection, succeededOrReported, operation, {
        channelId: channel.channelId,
        expectedVersion: channel.version,
        settings: request.settings,
        weaknessRevision,
        challengeId,
        signature: runtime.connection.decisionSignature({
          challengeId,
          challenge,
          operation,
          materialVersions,
        }),
      }),
      (answer) => (containsSecretField(answer) ? undefined : record(answer)),
    );
    if (result === undefined) return malformedResponse(runtime);
    line(runtime, result);
    return contractExitCode(contract, result);
  });
