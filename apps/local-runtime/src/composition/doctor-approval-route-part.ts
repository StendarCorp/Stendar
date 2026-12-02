import {
  offHostApprovalRouteExists,
  type ApprovalRouteChannel,
  type ApprovalRouteCredential,
} from '@stendar/control/authority/proposals';
import type { RelayOperationPrograms } from '@stendar/control/authority/messaging';
import type { DoctorCauseRow, DoctorPartSource } from '@stendar/control/doctor';
import { humanId, type HumanId } from '@stendar/control/identity';
import { readTrustedTime } from '@stendar/control/lifecycle';
import type { TrustedClockResource } from '@stendar/control/resources';
import { Effect } from 'effect';

const rows: readonly DoctorCauseRow[] = [
  {
    partKind: 'approval_route',
    cause: 'no_off_host_approval_route',
    needsAction: true,
    step: {
      text: 'No off-host approval route. Decide waiting proposals at the terminal before they expire. To approve away from the terminal, set up a watched client with `sudo stendar mcp setup <client> --for-user <agent-user> --watched --ssh <agent-user>@<host>`, connect Telegram with `stendar messaging telegram connect` and allow approvals there with `stendar messaging telegram decisions --mode approve-and-reject --cap <usd>`, or pair a phone with `stendar relay pair`, register a passkey on it, and allow approvals with `stendar relay devices decisions <channelId> --mode approve-and-reject --cap <usd>`.',
      secret: true,
      reverses: false,
    },
    agent: { kind: 'none' },
  },
];

export const makeDoctorApprovalRoutePart = (input: {
  readonly systemInstall: boolean;
  readonly clock: TrustedClockResource;
  readonly readMessagingChannels: (input: {
    readonly humanId: HumanId;
  }) => Effect.Effect<readonly ApprovalRouteChannel[], unknown>;
  readonly readHumanCredentials: (human: string) => Promise<readonly ApprovalRouteCredential[]>;
  readonly readRelayStatus: RelayOperationPrograms['status'];
}): DoctorPartSource => ({
  rows,
  read: async (principal) => {
    if (!input.systemInstall || principal.kind !== 'human-session') return [];
    const time = await Effect.runPromise(readTrustedTime(input.clock));
    if (time.uncertainty !== null) return [];
    const channels = await Effect.runPromise(
      input.readMessagingChannels({ humanId: humanId(principal.humanId) }),
    );
    const credentials = await input.readHumanCredentials(principal.humanId);
    const relay = await Effect.runPromise(
      input.readRelayStatus({ humanId: humanId(principal.humanId) }),
    );
    return offHostApprovalRouteExists({
      credentials,
      channels,
      relayEnabled: relay.relay.state === 'enabled',
      nowMilliseconds: time.checkpoint.wallClockMilliseconds,
    })
      ? []
      : [{ cause: 'no_off_host_approval_route', state: 'none' }];
  },
});
