import { ACTIONS_READ_SCOPE } from '@stendar/control/actions/operations';
import type { VerifiedPrincipalContext } from '@stendar/control/contracts/domain-envelopes';
import type { DoctorPartSource, DoctorStep } from '@stendar/control/doctor';
import { Effect } from 'effect';

const listActions: DoctorStep = {
  text: 'Run `stendar actions list`.',
  secret: false,
  reverses: false,
};

export const makeDoctorActionsPart = (input: {
  readonly countAwaitingReconciliation: (
    principal: VerifiedPrincipalContext,
  ) => Effect.Effect<number, unknown>;
}): DoctorPartSource => ({
  rows: [
    {
      partKind: 'actions',
      cause: 'actions_awaiting_reconciliation',
      needsAction: true,
      step: listActions,
      agent: { kind: 'scope', scope: ACTIONS_READ_SCOPE },
    },
  ],
  notShown: { actions: listActions },
  read: async (principal) => {
    if (
      principal.kind !== 'human-session' &&
      !principal.scopes.some((scope) => scope === ACTIONS_READ_SCOPE)
    )
      return [];
    const count = await Effect.runPromise(input.countAwaitingReconciliation(principal));
    return count === 0
      ? []
      : [{ cause: 'actions_awaiting_reconciliation', state: 'awaiting_reconciliation', count }];
  },
});
