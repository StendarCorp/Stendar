import type {
  RelayConnectionState,
  RelayOperationPrograms,
  RelayStatusView,
} from '@stendar/control/authority/messaging';
import type { DoctorPartObservation, DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts } from '@stendar/control/doctor/parts';
import { humanId } from '@stendar/control/identity';
import { Effect } from 'effect';

const relayConnectionCause: Readonly<Record<RelayConnectionState, string>> = {
  idle: 'relay_idle',
  connecting: 'relay_connecting',
  connected: 'relay_connected',
};

const relayObservation = (relay: RelayStatusView['relay']): DoctorPartObservation => {
  if (relay.state === 'disabled') return { cause: 'relay_off', state: 'disabled' };
  const subjectLabel = relay.endpoint.kind;
  if (relay.lastRefusal !== null && relay.connection !== 'connected') {
    return { cause: 'relay_refused', state: relay.lastRefusal.code.toLowerCase(), subjectLabel };
  }
  return { cause: relayConnectionCause[relay.connection], state: relay.connection, subjectLabel };
};

const phoneObservation = (
  phone: RelayStatusView['phones'][number],
  nowMilliseconds: number | null,
): DoctorPartObservation => {
  const identity = { subjectId: phone.channelId, subjectLabel: phone.name };
  if (phone.lastContactAt === null) {
    return { cause: 'phone_never_contacted', state: 'never', ...identity };
  }
  const state = phone.connected ? 'online' : 'offline';
  return nowMilliseconds === null
    ? { cause: 'phone_contacted', state, ...identity }
    : {
        cause: 'phone_contacted',
        state,
        ...identity,
        ageSeconds: Math.max(
          0,
          Math.floor((nowMilliseconds - Date.parse(phone.lastContactAt)) / 1_000),
        ),
      };
};

export const makeDoctorRelayPart = (input: {
  readonly readRelayStatus: RelayOperationPrograms['status'];
}): DoctorPartSource => ({
  ...doctorParts.relay,
  read: async (principal, _time, nowMilliseconds) => {
    if (principal.kind !== 'human-session') return [];
    const status = await Effect.runPromise(
      input.readRelayStatus({ humanId: humanId(principal.humanId) }),
    );
    return [
      relayObservation(status.relay),
      ...status.phones.map((phone) => phoneObservation(phone, nowMilliseconds)),
    ];
  },
});
