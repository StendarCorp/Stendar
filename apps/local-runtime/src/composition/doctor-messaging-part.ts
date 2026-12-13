import {
  MESSAGING_CONFLICT_NEXT_STEP,
  MESSAGING_CONFLICT_REASONS,
  MESSAGING_DECISION_MODE_FLAGS,
  messagingPollIsRecent,
  type TelegramChannelView,
  type MessagingOperationPrograms,
  type MessagingConflictReason,
} from '@stendar/control/authority/messaging';
import type {
  DoctorCauseRow,
  DoctorPartObservation,
  DoctorPartSource,
} from '@stendar/control/doctor';
import { humanId } from '@stendar/control/identity';
import { readTrustedTime } from '@stendar/control/lifecycle';
import type { TrustedClockResource } from '@stendar/control/resources';
import { Effect } from 'effect';

const messagingRow = (
  cause: string,
  needsAction: boolean,
  step: DoctorCauseRow['step'],
): DoctorCauseRow => ({
  partKind: 'messaging_channel',
  cause,
  needsAction,
  step,
  agent: { kind: 'none' },
});

const stepNeedingLogin = (text: string): DoctorCauseRow['step'] => ({
  text,
  secret: true,
  reverses: false,
});

const conflictStep = stepNeedingLogin(MESSAGING_CONFLICT_NEXT_STEP);

const conflictCause = (reason: MessagingConflictReason): string => `messaging_conflict_${reason}`;

const rows = [
  messagingRow(
    'messaging_awaiting_start',
    false,
    stepNeedingLogin(
      'Open the link that `stendar messaging telegram connect` printed and tap Start, or run that command again.',
    ),
  ),
  messagingRow(
    'messaging_awaiting_confirmation',
    false,
    stepNeedingLogin(
      'Run `stendar messaging telegram connect` again to confirm the Telegram account.',
    ),
  ),
  messagingRow(
    'messaging_active',
    false,
    stepNeedingLogin('Run `stendar messaging status` to see the decision mode.'),
  ),
  messagingRow(
    'messaging_poll_stale',
    true,
    stepNeedingLogin("Check this machine's network, then run `stendar doctor` again."),
  ),
  messagingRow('messaging_clock_uncertain', false, {
    text: 'The clock part gives the step.',
    secret: false,
    reverses: false,
  }),
  ...MESSAGING_CONFLICT_REASONS.map((reason) =>
    messagingRow(conflictCause(reason), true, conflictStep),
  ),
];

const activeCause = (
  channel: Extract<TelegramChannelView, { readonly state: 'active' }>,
  nowMilliseconds: number | null,
): string => {
  if (channel.conflict.kind === 'detected') {
    return conflictCause(channel.conflict.reason);
  }
  if (nowMilliseconds === null) return 'messaging_clock_uncertain';
  return messagingPollIsRecent({
    lastSuccessfulPollAt: channel.lastSuccessfulPollAt,
    nowMilliseconds,
  })
    ? 'messaging_active'
    : 'messaging_poll_stale';
};

const observationOf = (
  channel: TelegramChannelView,
  nowMilliseconds: number | null,
): DoctorPartObservation | null => {
  const age =
    nowMilliseconds === null || channel.lastSuccessfulPollAt === null
      ? {}
      : {
          ageSeconds: Math.max(
            0,
            Math.floor((nowMilliseconds - Date.parse(channel.lastSuccessfulPollAt)) / 1_000),
          ),
        };
  switch (channel.state) {
    case 'awaiting_start':
    case 'awaiting_confirmation':
      return {
        cause: `messaging_${channel.state}`,
        state: channel.state,
        subjectLabel: channel.channelKind,
        ...age,
      };
    case 'active':
      return {
        cause: activeCause(channel, nowMilliseconds),
        state: channel.state,
        subjectLabel:
          channel.decisionSettings === null
            ? channel.channelKind
            : `${channel.channelKind} ${MESSAGING_DECISION_MODE_FLAGS[channel.decisionSettings.kind]}`,
        ...age,
      };
    case 'disconnected':
      return null;
  }
};

export const makeDoctorMessagingPart = (input: {
  readonly clock: TrustedClockResource;
  readonly readMessagingChannels: MessagingOperationPrograms['read'];
}): DoctorPartSource => ({
  rows,
  notShown: {
    messaging_channel: {
      text: 'Run `stendar messaging status` to see every messaging channel.',
      secret: false,
      reverses: false,
    },
  },
  read: async (principal) => {
    if (principal.kind !== 'human-session') return [];
    const channels = await Effect.runPromise(
      input.readMessagingChannels({ humanId: humanId(principal.humanId) }),
    );
    const time = await Effect.runPromise(readTrustedTime(input.clock));
    const nowMilliseconds =
      time.uncertainty === null ? time.checkpoint.wallClockMilliseconds : null;
    return channels.flatMap((channel) => {
      if (channel.channelKind !== 'telegram') return [];
      const observation = observationOf(channel, nowMilliseconds);
      return observation === null ? [] : [observation];
    });
  },
});
