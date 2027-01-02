import type { ActiveRoute } from '@stendar/control/authority';
import type { HumanSessionPrincipalContext } from '@stendar/control/contracts/domain-envelopes';
import type { DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts } from '@stendar/control/doctor/parts';
import { humanId } from '@stendar/control/identity';
import type { TrustedTimeObservation } from '@stendar/control/lifecycle';
import { Effect } from 'effect';

export const makeDoctorAuthorityParts = (input: {
  readonly countWaitingForHuman: (
    principal: HumanSessionPrincipalContext,
    time: TrustedTimeObservation,
  ) => Effect.Effect<number, unknown>;
  readonly readRoutes: () => Effect.Effect<readonly ActiveRoute[], unknown>;
}): DoctorPartSource => ({
  ...doctorParts.authority,
  read: async (principal, time) => {
    if (principal.kind !== 'human-session') return [];
    const viewer = humanId(principal.humanId);
    const routes = await Effect.runPromise(input.readRoutes());
    const reachesHuman = routes.some(
      (route) => route.selector.kind === 'global' && route.primaryHumanId === viewer,
    );
    const route = reachesHuman
      ? { cause: 'route_set', state: 'set' }
      : { cause: 'route_missing', state: 'missing' };
    const count = await Effect.runPromise(input.countWaitingForHuman(principal, time));
    return count === 0
      ? [route]
      : [route, { cause: 'control_changes_waiting', state: 'waiting', count }];
  },
});
