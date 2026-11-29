import type { RelayOperationPrograms, RelayStatusView } from '@stendar/control/authority/messaging';
import type {
  DoctorCauseRow,
  DoctorPartObservation,
  DoctorPartSource,
} from '@stendar/control/doctor';
import { humanId } from '@stendar/control/identity';
import { readTrustedTime } from '@stendar/control/lifecycle';
import type { TrustedClockResource } from '@stendar/control/resources';
import { Effect } from 'effect';

const stepNeedingLogin = (text: string): DoctorCauseRow['step'] => ({
  text,
  secret: true,
  reverses: false,
});

const row = (
  partKind: 'relay' | 'paired_phone',
  cause: string,
  needsAction: boolean,
  step: DoctorCauseRow['step'],
): DoctorCauseRow => ({ partKind, cause, needsAction, step, agent: { kind: 'none' } });

const rows: readonly DoctorCauseRow[] = [
  row('relay', 'relay_off', false, null),
  row('relay', 'relay_idle', false, null),
  row('relay', 'relay_connected', false, null),
  row(
    'relay',
    'relay_connecting',
    true,
    stepNeedingLogin(
      "Check this machine's network and the relay address that `stendar relay status` shows, then run `stendar doctor` again.",
    ),
  ),
  row(
    'relay',
    'relay_refused',
    true,
    stepNeedingLogin(
      'Run `stendar relay status` to see why the relay refused the daemon. For an admission refusal, run `stendar relay enable` again with the relay shared secret or admission token.',
    ),
  ),
  row('paired_phone', 'phone_contacted', false, null),
  row(
    'paired_phone',
    'phone_never_contacted',
    false,
    stepNeedingLogin(
      'Open the phone page on the phone while the relay is on. If it was paired on a browser whose storage was cleared, revoke it with `stendar relay devices revoke <channelId>` and pair it again with `stendar relay pair`.',
    ),
  ),
];

const relayObservation = (relay: RelayStatusView['relay']): DoctorPartObservation => {
  if (relay.state === 'disabled') return { cause: 'relay_off', state: 'disabled' };
  const subjectLabel = relay.endpoint.kind;
  if (relay.lastRefusal !== null && relay.connection !== 'connected') {
    return { cause: 'relay_refused', state: relay.lastRefusal.code.toLowerCase(), subjectLabel };
  }
  return { cause: `relay_${relay.connection}`, state: relay.connection, subjectLabel };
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
  readonly clock: TrustedClockResource;
  readonly readRelayStatus: RelayOperationPrograms['status'];
}): DoctorPartSource => ({
  rows,
  read: async (principal) => {
    if (principal.kind !== 'human-session') return [];
    const status = await Effect.runPromise(
      input.readRelayStatus({ humanId: humanId(principal.humanId) }),
    );
    const time = await Effect.runPromise(readTrustedTime(input.clock));
    const nowMilliseconds =
      time.uncertainty === null ? time.checkpoint.wallClockMilliseconds : null;
    return [
      relayObservation(status.relay),
      ...status.phones.map((phone) => phoneObservation(phone, nowMilliseconds)),
    ];
  },
});
