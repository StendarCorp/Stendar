import type { ActiveRoute } from '@stendar/control/authority';
import type { HumanSessionPrincipalContext } from '@stendar/control/contracts/domain-envelopes';
import type { DoctorPartSource, DoctorStep } from '@stendar/control/doctor';
import { humanId } from '@stendar/control/identity';
import type { TrustedTimeObservation } from '@stendar/control/lifecycle';
import { Effect } from 'effect';

const listRequests: DoctorStep = {
  text: 'Run `stendar requests list`.',
  secret: false,
  reverses: false,
};

export const makeDoctorAuthorityParts = (input: {
  readonly countWaitingForHuman: (
    principal: HumanSessionPrincipalContext,
    time: TrustedTimeObservation,
  ) => Effect.Effect<number, unknown>;
  readonly readRoutes: () => Effect.Effect<readonly ActiveRoute[], unknown>;
}): DoctorPartSource => ({
  rows: [
    {
      partKind: 'approval_route',
      cause: 'route_set',
      needsAction: false,
      step: null,
      agent: { kind: 'none' },
    },
    {
      partKind: 'approval_route',
      cause: 'route_missing',
      needsAction: true,
      step: {
        text: 'Run `stendar routes set global --primary self`.',
        secret: true,
        reverses: false,
      },
      agent: { kind: 'none' },
    },
    {
      partKind: 'pending_requests',
      cause: 'control_changes_waiting',
      needsAction: false,
      step: listRequests,
      agent: { kind: 'none' },
    },
  ],
  notShown: { approval_route: null, pending_requests: listRequests },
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
