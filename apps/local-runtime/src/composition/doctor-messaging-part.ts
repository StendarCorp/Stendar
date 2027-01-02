import {
  MESSAGING_DECISION_MODE_FLAGS,
  messagingPollIsRecent,
  type TelegramChannelView,
  type MessagingOperationPrograms,
} from '@stendar/control/authority/messaging';
import type { DoctorPartObservation, DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts, messagingConflictCause } from '@stendar/control/doctor/parts';
import { humanId } from '@stendar/control/identity';
import { Effect } from 'effect';

const activeCause = (
  channel: Extract<TelegramChannelView, { readonly state: 'active' }>,
  nowMilliseconds: number | null,
): string => {
  if (channel.conflict.kind === 'detected') {
    return messagingConflictCause(channel.conflict.reason);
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
  readonly readMessagingChannels: MessagingOperationPrograms['read'];
}): DoctorPartSource => ({
  ...doctorParts.messaging,
  read: async (principal, _time, nowMilliseconds) => {
    if (principal.kind !== 'human-session') return [];
    const channels = await Effect.runPromise(
      input.readMessagingChannels({ humanId: humanId(principal.humanId) }),
    );
    return channels.flatMap((channel) => {
      if (channel.channelKind !== 'telegram') return [];
      const observation = observationOf(channel, nowMilliseconds);
      return observation === null ? [] : [observation];
    });
  },
});
