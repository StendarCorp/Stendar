import { Clock, Effect } from 'effect';
import type {
  MessagingBotCheck,
  MessagingButtonClear,
  MessagingChannelPrograms,
  MessagingPollTarget,
} from '@stendar/control/coordination/messaging-channel';
import type {
  MessagingDeliveryPrograms,
  MessagingDeliveryWork,
} from '@stendar/control/coordination/messaging-delivery';
import {
  messagingOfferOutcomes,
  type MessagingDecisionOffer,
  type MessagingDeliveryFailure,
  type TelegramChatId,
} from '@stendar/control/authority/messaging';
import {
  annotateLog,
  leaveSecretEffectForRecovery,
  makeSurvivingPasses,
  SWEEP_LOGS,
  type ProviderHttpRequest,
  type ProviderHttpTransport,
  type ProviderTransportNotSent,
  type StorageTransactionError,
  type SurvivingPasses,
} from '@stendar/control/resources';
import type {
  MessagingDecisionResult,
  MessagingTap,
} from '@stendar/control/coordination/messaging-decision';
import {
  TELEGRAM_POLL_TIMEOUT_SECONDS,
  TelegramDecisionReferenceSchema,
  answerCallbackQueryRequest,
  decisionCallbackData,
  editMessageTextRequest,
  getMeRequest,
  getUpdatesRequest,
  getWebhookInfoRequest,
  parseAnswerCallbackQueryResponse,
  parseGetMeResponse,
  parseGetUpdatesResponse,
  parseGetWebhookInfoResponse,
  parseEditMessageTextResponse,
  parseSendMessageResponse,
  renderProposalDecisionNotice,
  renderProposalNoticeDisconnected,
  renderProposalNoticeReplaced,
  renderProposalNoticeResult,
  sendMessageRequest,
  type ProposalNoticeOffer,
  type TelegramCallbackData,
  type TelegramRequest,
  type TelegramResponse,
  type TelegramTapAnswer,
  type TelegramUpdate,
  type TelegramUpdateId,
} from '@stendar/messaging';

const MESSAGING_DELIVERY_IDLE_MILLISECONDS = 2_000;

const botCheckTimeoutMilliseconds = 2_000;
const messageRequestTimeoutMilliseconds = 10_000;
const chatSpacingMilliseconds = 1_000;
const deliveryPassMilliseconds = 1_000;
const tooManyRequestsErrorCode = 429;
const unspecifiedRetryAfterSeconds = 1;
const pollRequestTimeoutMilliseconds = (TELEGRAM_POLL_TIMEOUT_SECONDS + 10) * 1_000;
const rejectedTokenErrorCodes: ReadonlySet<number> = new Set([401, 404]);
const pollConflictErrorCode = 409;
const secretEffectSweepMillisecondsDefault = 900_000;

type TelegramExchange<Result> =
  | TelegramResponse<Result>
  | { readonly kind: 'not_sent'; readonly reason: ProviderTransportNotSent['reason'] }
  | { readonly kind: 'uncertain' };

type TelegramExchangeFailure = Exclude<TelegramExchange<unknown>, { readonly kind: 'ok' }>;

const providerRequest = (input: {
  readonly request: TelegramRequest;
  readonly credentialHandle: string;
  readonly timeoutMilliseconds: number;
}): ProviderHttpRequest => ({
  destination: { kind: 'telegram' },
  method: input.request.kind === 'get' ? 'GET' : 'POST',
  path: `/${input.request.method}`,
  pathTemplate: `/${input.request.method}`,
  query: [],
  headers: input.request.kind === 'post_json' ? { 'content-type': 'application/json' } : {},
  body: input.request.kind === 'post_json' ? input.request.body : null,
  timeoutMilliseconds: input.timeoutMilliseconds,
  credential: { kind: 'opaque_bearer', handle: input.credentialHandle },
});

const exchange = <Result>(input: {
  readonly transport: ProviderHttpTransport;
  readonly request: TelegramRequest;
  readonly credentialHandle: string;
  readonly timeoutMilliseconds: number;
  readonly parse: (body: string) => TelegramResponse<Result>;
}): Effect.Effect<TelegramExchange<Result>> =>
  input.transport.send(providerRequest(input)).pipe(
    Effect.map((response): TelegramExchange<Result> => input.parse(response.body)),
    Effect.catchTag('ProviderTransportNotSent', (failure) =>
      Effect.succeed<TelegramExchange<Result>>({ kind: 'not_sent', reason: failure.reason }),
    ),
    Effect.catchTag('ProviderTransportUncertain', () =>
      Effect.succeed<TelegramExchange<Result>>({ kind: 'uncertain' }),
    ),
  );

const tokenRejected = (outcome: TelegramExchange<unknown>): boolean =>
  (outcome.kind === 'api_error' && rejectedTokenErrorCodes.has(outcome.errorCode)) ||
  (outcome.kind === 'not_sent' && outcome.reason === 'request_invalid');

export const makeTelegramBotCheck =
  (input: { readonly transport: ProviderHttpTransport }): MessagingBotCheck =>
  ({ credentialHandle }) =>
    Effect.gen(function* () {
      const identity = yield* exchange({
        transport: input.transport,
        request: getMeRequest(),
        credentialHandle,
        timeoutMilliseconds: botCheckTimeoutMilliseconds,
        parse: parseGetMeResponse,
      });
      if (identity.kind !== 'ok') {
        return tokenRejected(identity)
          ? { kind: 'token_rejected' as const }
          : { kind: 'unavailable' as const };
      }
      const webhook = yield* exchange({
        transport: input.transport,
        request: getWebhookInfoRequest(),
        credentialHandle,
        timeoutMilliseconds: botCheckTimeoutMilliseconds,
        parse: parseGetWebhookInfoResponse,
      });
      if (webhook.kind !== 'ok') return { kind: 'unavailable' as const };
      if (webhook.result.kind === 'webhook_set') return { kind: 'webhook_set' as const };
      return {
        kind: 'verified' as const,
        bot: { botUserId: identity.result.botUserId, botUsername: identity.result.botUsername },
      };
    });

const retryAfterMillisecondsOf = (rateLimited: {
  readonly retryAfterSeconds: number | null;
}): number => (rateLimited.retryAfterSeconds ?? unspecifiedRetryAfterSeconds) * 1_000;

const buttonClearRetries = 2;
const buttonClearRetryWaitMilliseconds = 30_000;

export const makeTelegramButtonClear =
  (input: { readonly transport: ProviderHttpTransport }): MessagingButtonClear =>
  ({ channelId, credentialHandle, chatId, messages }) =>
    Effect.gen(function* () {
      let waitedMilliseconds = 0;
      for (const [index, message] of messages.entries()) {
        if (index > 0) yield* Effect.sleep(chatSpacingMilliseconds);
        for (let retries = 0; ; retries += 1) {
          const edited = yield* exchange({
            transport: input.transport,
            request: editMessageTextRequest({
              chatId,
              messageId: message.messageId,
              text: renderProposalNoticeDisconnected({ title: message.title }),
              inlineKeyboard: [],
            }),
            credentialHandle,
            timeoutMilliseconds: messageRequestTimeoutMilliseconds,
            parse: parseEditMessageTextResponse,
          });
          if (edited.kind === 'ok') break;
          const retryAfterMilliseconds =
            edited.kind === 'api_error' && edited.errorCode === tooManyRequestsErrorCode
              ? retryAfterMillisecondsOf(edited)
              : null;
          if (
            retryAfterMilliseconds === null ||
            retries === buttonClearRetries ||
            waitedMilliseconds + retryAfterMilliseconds > buttonClearRetryWaitMilliseconds
          ) {
            yield* Effect.logWarning(
              'messaging disconnect edit failed; the message keeps its old text and its buttons decide nothing',
            ).pipe(annotateLog({ channelId }));
            break;
          }
          waitedMilliseconds += retryAfterMilliseconds;
          yield* Effect.sleep(Math.max(retryAfterMilliseconds, chatSpacingMilliseconds));
        }
      }
    });

const tapAnswer = (result: MessagingDecisionResult): TelegramTapAnswer => {
  if (result.kind !== 'decided') return result.kind;
  return result.outcome === 'approved_once' ? 'approved' : 'rejected';
};

const tapsOf = (updates: readonly TelegramUpdate[]): readonly MessagingTap[] =>
  updates.flatMap((update): MessagingTap[] => {
    switch (update.kind) {
      case 'decision_tap':
        return [
          {
            kind: 'decision',
            callbackQueryId: update.callbackQueryId,
            platformUserId: update.platformUserId,
            chatId: update.chatId,
            messageId: update.messageId,
            reference: update.reference,
          },
        ];
      case 'unusable_tap':
        return [
          {
            kind: 'unusable',
            callbackQueryId: update.callbackQueryId,
            platformUserId: update.platformUserId,
          },
        ];
      case 'start_code':
      case 'ignored':
        return [];
    }
  });

const answerTaps = (input: {
  readonly transport: ProviderHttpTransport;
  readonly target: MessagingPollTarget;
  readonly deliveries: Pick<MessagingDeliveryPrograms, 'recordEdited'>;
  readonly updates: readonly TelegramUpdate[];
  readonly answers: ReadonlyMap<string, MessagingDecisionResult>;
}): Effect.Effect<void> =>
  Effect.forEach(
    input.updates,
    (update) =>
      Effect.gen(function* () {
        if (update.kind !== 'decision_tap' && update.kind !== 'unusable_tap') return;
        const result: MessagingDecisionResult =
          update.platformUserId !== input.target.enrolledUserId
            ? { kind: 'refused' }
            : (input.answers.get(update.callbackQueryId) ?? { kind: 'refused' });
        const request = {
          transport: input.transport,
          credentialHandle: input.target.credentialHandle,
          timeoutMilliseconds: messageRequestTimeoutMilliseconds,
        };
        yield* exchange({
          ...request,
          request: answerCallbackQueryRequest({
            callbackQueryId: update.callbackQueryId,
            answer: tapAnswer(result),
          }),
          parse: parseAnswerCallbackQueryResponse,
        });
        if (result.kind !== 'decided' || update.kind !== 'decision_tap') return;
        const edited = yield* exchange({
          ...request,
          request: editMessageTextRequest({
            chatId: update.chatId,
            messageId: update.messageId,
            text: renderProposalNoticeResult({
              title: result.title,
              result: result.outcome === 'approved_once' ? 'approved' : 'rejected',
            }),
            inlineKeyboard: [],
          }),
          parse: parseEditMessageTextResponse,
        });
        if (edited.kind !== 'ok') return;
        yield* input.deliveries
          .recordEdited({
            channelId: input.target.channelId,
            subject: { actionId: result.actionId, assignmentVersion: result.assignmentVersion },
            messageId: update.messageId,
          })
          .pipe(
            Effect.catchTag('StorageTransactionError', (error) =>
              Effect.logWarning(
                'messaging tap result edit was not recorded; the delivery loop edits the message again',
              ).pipe(annotateLog({ channelId: input.target.channelId, error: error._tag })),
            ),
          );
      }),
    { discard: true },
  );

const pollChannel = (input: {
  readonly programs: Pick<MessagingChannelPrograms, 'commitPollBatch' | 'recordConflict'>;
  readonly deliveries: Pick<MessagingDeliveryPrograms, 'recordEdited'>;
  readonly transport: ProviderHttpTransport;
  readonly target: MessagingPollTarget;
}): Effect.Effect<number, StorageTransactionError> =>
  Effect.gen(function* () {
    const polled = yield* exchange({
      transport: input.transport,
      request: getUpdatesRequest({ afterUpdateId: input.target.afterUpdateId }),
      credentialHandle: input.target.credentialHandle,
      timeoutMilliseconds: pollRequestTimeoutMilliseconds,
      parse: parseGetUpdatesResponse,
    });
    if (polled.kind === 'api_error' && polled.errorCode === pollConflictErrorCode) {
      const webhook = yield* exchange({
        transport: input.transport,
        request: getWebhookInfoRequest(),
        credentialHandle: input.target.credentialHandle,
        timeoutMilliseconds: botCheckTimeoutMilliseconds,
        parse: parseGetWebhookInfoResponse,
      });
      if (webhook.kind === 'ok') {
        yield* input.programs
          .recordConflict({
            channelId: input.target.channelId,
            reason: webhook.result.kind === 'webhook_set' ? 'webhook_set' : 'second_poller',
          })
          .pipe(
            Effect.catchTag('StorageTransactionError', (error) =>
              Effect.logWarning(
                'messaging conflict was not recorded; the next poll asks again',
              ).pipe(annotateLog({ channelId: input.target.channelId, error: error._tag })),
            ),
          );
      }
      return MESSAGING_DELIVERY_IDLE_MILLISECONDS;
    }
    if (polled.kind !== 'ok') {
      return polled.kind === 'api_error' && polled.retryAfterSeconds !== null
        ? polled.retryAfterSeconds * 1_000
        : MESSAGING_DELIVERY_IDLE_MILLISECONDS;
    }
    const lastUpdateId = polled.result.reduce<TelegramUpdateId | null>(
      (latest, update) => (latest !== null && latest > update.updateId ? latest : update.updateId),
      null,
    );
    const committed = yield* input.programs.commitPollBatch({
      channelId: input.target.channelId,
      lastUpdateId,
      startCodes: polled.result.flatMap((update) =>
        update.kind === 'start_code'
          ? [
              {
                code: update.code,
                account: {
                  platformUserId: update.platformUserId,
                  chatId: update.chatId,
                  displayName: update.displayName,
                },
              },
            ]
          : [],
      ),
      taps: tapsOf(polled.result),
    });
    if (committed.kind === 'clock_uncertain') {
      return MESSAGING_DELIVERY_IDLE_MILLISECONDS;
    }
    yield* answerTaps({
      transport: input.transport,
      target: input.target,
      deliveries: input.deliveries,
      updates: polled.result,
      answers: new Map(
        committed.kind === 'committed'
          ? committed.taps.map((tap) => [tap.callbackQueryId, tap.result])
          : [],
      ),
    });
    return committed.kind === 'committed' ? 0 : MESSAGING_DELIVERY_IDLE_MILLISECONDS;
  });

export const pollMessagingChannelsOnce = (input: {
  readonly programs: Pick<
    MessagingChannelPrograms,
    'pollTargets' | 'commitPollBatch' | 'recordConflict'
  >;
  readonly deliveries: Pick<MessagingDeliveryPrograms, 'recordEdited'>;
  readonly transport: ProviderHttpTransport;
  readonly surviving?: SurvivingPasses;
}): Effect.Effect<number> => {
  const { surviving = makeSurvivingPasses() } = input;
  return surviving(
    input.programs.pollTargets().pipe(
      Effect.flatMap((targets) =>
        targets.length === 0
          ? Effect.succeed(MESSAGING_DELIVERY_IDLE_MILLISECONDS)
          : Effect.map(
              Effect.forEach(targets, (target) =>
                surviving(pollChannel({ ...input, target }), {
                  whenFailed: MESSAGING_DELIVERY_IDLE_MILLISECONDS,
                  message:
                    'what a Telegram bot received could not be recorded; the next pass retries',
                  name: target.channelId,
                }),
              ),
              (waits) => Math.max(...waits),
            ),
      ),
    ),
    {
      whenFailed: MESSAGING_DELIVERY_IDLE_MILLISECONDS,
      message: 'the pass that reads Telegram failed; the next pass retries',
    },
  );
};

export interface MessagingChatPacing {
  readonly nextMessageAt: Map<TelegramChatId, number>;
  readonly blockedUntil: Map<TelegramChatId, number>;
  readonly surviving: SurvivingPasses;
}

export const makeMessagingChatPacing = (): MessagingChatPacing => ({
  nextMessageAt: new Map(),
  blockedUntil: new Map(),
  surviving: makeSurvivingPasses(),
});

const deliveryFailure = (
  outcome: TelegramExchangeFailure,
): {
  readonly failure: MessagingDeliveryFailure;
  readonly retryAfterMilliseconds: number | null;
} => {
  switch (outcome.kind) {
    case 'api_error':
      if (outcome.errorCode === tooManyRequestsErrorCode) {
        return {
          failure: 'rate_limited',
          retryAfterMilliseconds: retryAfterMillisecondsOf(outcome),
        };
      }
      return {
        failure: outcome.errorCode >= 400 && outcome.errorCode < 500 ? 'refused' : 'unavailable',
        retryAfterMilliseconds: null,
      };
    case 'not_sent':
      return { failure: 'unavailable', retryAfterMilliseconds: null };
    case 'uncertain':
    case 'invalid':
      return { failure: 'uncertain', retryAfterMilliseconds: null };
  }
};

const noticeOffer = (
  offer: MessagingDecisionOffer,
  callback: (outcome: 'approve' | 'reject') => TelegramCallbackData | null,
): ProposalNoticeOffer => {
  if (offer.kind === 'paused') return { kind: 'paused' };
  const reject = callback('reject');
  const approve = callback('approve');
  if (reject === null) return { kind: 'none' };
  if (offer.kind === 'approve_and_reject' && approve !== null) {
    return { kind: 'approve_and_reject', approve, reject };
  }
  return {
    kind: 'reject',
    reject,
    approve: offer.kind === 'reject' ? offer.approve : 'not_offered',
  };
};

const deliverWork = (input: {
  readonly deliveries: MessagingDeliveryPrograms;
  readonly transport: ProviderHttpTransport;
  readonly pacing: MessagingChatPacing;
  readonly work: MessagingDeliveryWork;
}): Effect.Effect<void, StorageTransactionError> =>
  Effect.gen(function* () {
    const { deliveries, pacing, work } = input;
    const chat = work.target.chatId;
    pacing.nextMessageAt.set(chat, (yield* Clock.currentTimeMillis) + chatSpacingMilliseconds);
    const record = { channelId: work.target.channelId, subject: work.subject };
    const honorRetryAfter = (outcome: TelegramExchangeFailure) =>
      Effect.gen(function* () {
        const failed = deliveryFailure(outcome);
        if (failed.retryAfterMilliseconds !== null) {
          pacing.blockedUntil.set(
            chat,
            (yield* Clock.currentTimeMillis) + failed.retryAfterMilliseconds,
          );
        }
        return failed.failure;
      });
    const recordFailure = (outcome: TelegramExchangeFailure) =>
      Effect.flatMap(honorRetryAfter(outcome), (failure) =>
        deliveries.recordFailure({
          ...record,
          failure,
          credentialHandle: work.target.credentialHandle,
        }),
      );
    const request = {
      transport: input.transport,
      credentialHandle: work.target.credentialHandle,
      timeoutMilliseconds: messageRequestTimeoutMilliseconds,
    };
    if (work.kind === 'send') {
      const outcomes = messagingOfferOutcomes(work.offer);
      const issued =
        outcomes.length === 0
          ? ({ kind: 'issued', references: [] } as const)
          : yield* deliveries.issueReferences({ ...record, outcomes });
      if (issued.kind !== 'issued') return;
      const callback = (outcome: 'approve' | 'reject'): TelegramCallbackData | null => {
        const reference = issued.references.find((entry) => entry.outcome === outcome);
        return reference === undefined
          ? null
          : decisionCallbackData(TelegramDecisionReferenceSchema.parse(reference.reference));
      };
      const notice = renderProposalDecisionNotice(work.material, noticeOffer(work.offer, callback));
      const sent = yield* exchange({
        ...request,
        request: sendMessageRequest({
          chatId: chat,
          text: notice.text,
          inlineKeyboard: notice.inlineKeyboard,
        }),
        parse: parseSendMessageResponse,
      });
      yield* sent.kind === 'ok'
        ? deliveries.recordSent({
            ...record,
            messageId: sent.result.messageId,
            referenceIds: issued.references.map((reference) => reference.referenceId),
            replaces: work.replaces,
            paused: work.offer.kind === 'paused',
          })
        : recordFailure(sent);
      return;
    }
    if (work.kind === 'replaced') {
      const replaced = yield* exchange({
        ...request,
        request: editMessageTextRequest({
          chatId: chat,
          messageId: work.messageId,
          text: renderProposalNoticeReplaced({ title: work.title }),
          inlineKeyboard: [],
        }),
        parse: parseEditMessageTextResponse,
      });
      const failure = replaced.kind === 'ok' ? null : yield* honorRetryAfter(replaced);
      if (failure === null || failure === 'refused') {
        yield* deliveries.recordReplacedEdited(record);
      }
      return;
    }
    const edited = yield* exchange({
      ...request,
      request: editMessageTextRequest({
        chatId: chat,
        messageId: work.messageId,
        text: renderProposalNoticeResult({ title: work.title, result: work.result }),
        inlineKeyboard: [],
      }),
      parse: parseEditMessageTextResponse,
    });
    yield* edited.kind === 'ok'
      ? deliveries.recordEdited({ ...record, messageId: work.messageId })
      : recordFailure(edited);
  });

const dueWorkPerChat = (
  work: readonly MessagingDeliveryWork[],
  pacing: MessagingChatPacing,
  now: number,
): readonly MessagingDeliveryWork[] => {
  const due = new Map<TelegramChatId, MessagingDeliveryWork>();
  for (const item of work) {
    const chat = item.target.chatId;
    if (
      due.has(chat) ||
      now < (pacing.blockedUntil.get(chat) ?? 0) ||
      now < (pacing.nextMessageAt.get(chat) ?? 0)
    ) {
      continue;
    }
    due.set(chat, item);
  }
  return [...due.values()];
};

export const deliverMessagingOnce = (input: {
  readonly deliveries: MessagingDeliveryPrograms;
  readonly transport: ProviderHttpTransport;
  readonly pacing: MessagingChatPacing;
}): Effect.Effect<void> =>
  input.pacing.surviving(
    input.deliveries.deliveryWork().pipe(
      Effect.flatMap((work) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.forEach(
            dueWorkPerChat(work, input.pacing, now),
            (item) =>
              input.pacing.surviving(deliverWork({ ...input, work: item }), {
                whenFailed: undefined,
                message: 'a Telegram message could not be sent and recorded; the next pass retries',
                name: String(item.target.chatId),
              }),
            { discard: true },
          ),
        ),
      ),
    ),
    {
      whenFailed: undefined,
      message: 'the pass that sends Telegram messages failed; the next pass retries',
    },
  );

const runDeliveryLoop = (input: {
  readonly deliveries: MessagingDeliveryPrograms;
  readonly transport: ProviderHttpTransport;
}): Effect.Effect<never> =>
  Effect.suspend(() => {
    const pacing = makeMessagingChatPacing();
    return Effect.forever(
      Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis;
        yield* deliverMessagingOnce({ ...input, pacing });
        const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
        yield* Effect.sleep(Math.max(0, deliveryPassMilliseconds - elapsed));
      }),
    );
  });

const runPollLoop = (input: {
  readonly programs: Pick<
    MessagingChannelPrograms,
    'pollTargets' | 'commitPollBatch' | 'recordConflict'
  >;
  readonly deliveries: Pick<MessagingDeliveryPrograms, 'recordEdited'>;
  readonly transport: ProviderHttpTransport;
}): Effect.Effect<never> => {
  const surviving = makeSurvivingPasses();
  return Effect.forever(
    Effect.flatMap(pollMessagingChannelsOnce({ ...input, surviving }), (waitMilliseconds) =>
      Effect.sleep(waitMilliseconds),
    ),
  );
};

const MESSAGING_DELIVERY_SWEEP_LOG = SWEEP_LOGS.messagingDelivery;

const runSecretEffectSweepLoop = (input: {
  readonly programs: Pick<MessagingChannelPrograms, 'retryRemovals'>;
  readonly secretEffectSweepMilliseconds?: number;
}): Effect.Effect<never> => {
  const surviving = makeSurvivingPasses();
  return Effect.forever(
    Effect.sleep(input.secretEffectSweepMilliseconds ?? secretEffectSweepMillisecondsDefault).pipe(
      Effect.andThen(
        surviving(
          leaveSecretEffectForRecovery(input.programs.retryRemovals(), {
            message: 'messaging delivery secret effect sweep failed',
          }),
          { whenFailed: undefined, message: 'messaging delivery secret effect sweep failed' },
        ).pipe(MESSAGING_DELIVERY_SWEEP_LOG.annotate({ sweep: 'secret_effects' })),
      ),
    ),
  );
};

export const runMessagingDelivery = (input: {
  readonly programs: Pick<
    MessagingChannelPrograms,
    'pollTargets' | 'commitPollBatch' | 'recordConflict' | 'retryRemovals'
  >;
  readonly deliveries: MessagingDeliveryPrograms;
  readonly transport: ProviderHttpTransport;
  readonly secretEffectSweepMilliseconds?: number;
}): Effect.Effect<never> =>
  Effect.flatMap(
    Effect.all([runPollLoop(input), runDeliveryLoop(input), runSecretEffectSweepLoop(input)], {
      concurrency: 'unbounded',
    }),
    () => Effect.never,
  );
