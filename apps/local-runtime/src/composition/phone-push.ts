import type { MessagingChannelId } from '@stendar/control/authority/messaging';
import type {
  PairedPhonePrograms,
  ProposalToNotify,
} from '@stendar/control/coordination/paired-phone';
import type { PhonePushSubscription } from '@stendar/control/contracts/paired-phone';
import { relayPageUrl } from '@stendar/control/contracts/relay-wire';
import {
  annotateLog,
  type ProviderHttpTransport,
  type ResourceUnavailable,
  type StorageTransactionError,
} from '@stendar/control/resources';
import { Cause, Effect } from 'effect';
import type { WebPushKey } from '@stendar/control/resources/protected-secret-custody';
import { sendProposalWaitingPush } from '../adapters/web-push.js';

const PHONE_PUSH_PASS_MILLISECONDS = 2_000;
export const PHONE_PUSH_RETRY_BASE_MILLISECONDS = 30_000;
const PHONE_PUSH_RETRY_CAP_MILLISECONDS = 900_000;

export interface PhonePushDependencies {
  readonly programs: Pick<
    PairedPhonePrograms,
    'readRelaySettings' | 'listActiveLinks' | 'listProposalsToNotify' | 'dropRefusedPush'
  >;
  readonly transport: ProviderHttpTransport;
  readonly loadKey: () => Effect.Effect<WebPushKey, ResourceUnavailable>;
  readonly now: () => number;
  readonly logWarning: (message: string) => void;
}

interface PhoneWatch {
  readonly endpoint: string;
  notified: ReadonlySet<string>;
  reported: Set<string>;
  failures: number;
  retryAt: number;
}

export interface PhonePush {
  readonly pass: Effect.Effect<void, StorageTransactionError>;
  readonly run: Effect.Effect<never>;
}

const retryDelay = (failures: number): number =>
  Math.min(
    PHONE_PUSH_RETRY_CAP_MILLISECONDS,
    PHONE_PUSH_RETRY_BASE_MILLISECONDS * 2 ** (failures - 1),
  );

type Notices = ReadonlyMap<string, ProposalToNotify>;

const entryOf = ({ actionId, assignedAt }: ProposalToNotify): string => `${actionId} ${assignedAt}`;

const entriesWhere = (
  notices: Notices,
  matches: (listed: ProposalToNotify, entry: string) => boolean,
): readonly string[] =>
  [...notices].filter(([entry, listed]) => matches(listed, entry)).map(([entry]) => entry);

const dueNotices = (notices: Notices, watch: PhoneWatch): readonly string[] =>
  entriesWhere(notices, ({ notice }, entry) => notice.kind === 'due' && !watch.notified.has(entry));

const stillListed = (notices: Notices, entries: ReadonlySet<string>): readonly string[] =>
  entriesWhere(notices, (_listed, entry) => entries.has(entry));

export const makePhonePush = (dependencies: PhonePushDependencies): PhonePush => {
  const { programs, transport, loadKey, now, logWarning } = dependencies;
  const watches = new Map<MessagingChannelId, PhoneWatch>();

  const backOff = (watch: PhoneWatch, reason: string): void => {
    watch.failures += 1;
    watch.retryAt = now() + retryDelay(watch.failures);
    logWarning(`a push to a paired phone did not go through (${reason})`);
  };

  const readNotices = (channelId: MessagingChannelId) =>
    Effect.map(programs.listProposalsToNotify({ channelId }), (read) =>
      read.kind === 'read' ? new Map(read.value.map((listed) => [entryOf(listed), listed])) : null,
    );

  const pushTo = (input: {
    readonly channelId: MessagingChannelId;
    readonly watch: PhoneWatch;
    readonly subscription: PhonePushSubscription;
    readonly contact: string;
  }): Effect.Effect<void, StorageTransactionError> =>
    Effect.gen(function* () {
      const { channelId, watch, subscription, contact } = input;
      const loaded = yield* loadKey().pipe(
        Effect.map((key) => ({ kind: 'loaded', key }) as const),
        Effect.catchTag('ResourceUnavailable', (error) =>
          Effect.succeed({ kind: 'unavailable', error } as const),
        ),
      );
      if (loaded.kind === 'unavailable') {
        backOff(watch, `the web push key could not be read: ${loaded.error._tag}`);
        return;
      }
      const notices = yield* readNotices(channelId);
      if (notices === null) return;
      const due = dueNotices(notices, watch);
      if (due.length === 0) return;
      const outcome = yield* sendProposalWaitingPush({
        transport,
        key: loaded.key,
        subscription,
        contact,
        nowSeconds: Math.floor(now() / 1_000),
      });
      switch (outcome.kind) {
        case 'sent':
          watch.notified = new Set([...stillListed(notices, watch.notified), ...due]);
          watch.failures = 0;
          watch.retryAt = 0;
          return;
        case 'gone':
        case 'unusable-keys': {
          const refusal =
            outcome.kind === 'gone' ? `status ${String(outcome.status)}` : 'unusable keys';
          backOff(watch, `the push service refused the subscription: ${refusal}`);
          yield* programs.dropRefusedPush({ channelId, endpoint: subscription.endpoint });
          watches.delete(channelId);
          logWarning(
            'Stendar deleted the subscription of a paired phone that its push service refused',
          );
          return;
        }
        case 'retry':
          backOff(watch, outcome.reason);
          return;
      }
    });

  const pass: PhonePush['pass'] = Effect.gen(function* () {
    const settings = yield* programs.readRelaySettings();
    if (settings.state !== 'enabled') {
      watches.clear();
      return;
    }
    const contact = new URL(relayPageUrl(settings.endpoint.url)).origin;
    const links = yield* programs.listActiveLinks();
    const subscribed = new Set<MessagingChannelId>();
    for (const link of links) {
      const subscription = link.push;
      if (subscription === null) continue;
      subscribed.add(link.channelId);
      const notices = yield* readNotices(link.channelId);
      if (notices === null) continue;
      const known = watches.get(link.channelId);
      const watch =
        known?.endpoint === subscription.endpoint
          ? known
          : {
              endpoint: subscription.endpoint,
              notified: new Set(
                entriesWhere(
                  notices,
                  ({ assignedAt }) => Date.parse(assignedAt) < Date.parse(subscription.enabledAt),
                ),
              ),
              reported: new Set<string>(),
              failures: 0,
              retryAt: 0,
            };
      watches.set(link.channelId, watch);
      watch.notified = new Set(stillListed(notices, watch.notified));
      watch.reported = new Set(stillListed(notices, watch.reported));
      for (const [entry, { actionId, notice }] of notices) {
        if (notice.kind !== 'unreadable' || watch.reported.has(entry)) continue;
        yield* Effect.logWarning(
          'a phone gets no notification of a proposal, because what it needs cannot be read',
          Cause.fail(notice.cause),
        ).pipe(annotateLog({ actionId }));
        watch.reported.add(entry);
      }
      if (dueNotices(notices, watch).length === 0) continue;
      if (now() < watch.retryAt) continue;
      yield* pushTo({ channelId: link.channelId, watch, subscription, contact });
    }
    for (const channelId of watches.keys()) {
      if (!subscribed.has(channelId)) watches.delete(channelId);
    }
  });

  const run: PhonePush['run'] = Effect.forever(
    pass.pipe(
      Effect.catchTag('StorageTransactionError', (error) =>
        Effect.sync(() => {
          logWarning(
            `the paired phone push pass failed (${error._tag} ${error.kind}); the next pass retries`,
          );
        }),
      ),
      Effect.andThen(Effect.sleep(PHONE_PUSH_PASS_MILLISECONDS)),
    ),
  );

  return { pass, run };
};
