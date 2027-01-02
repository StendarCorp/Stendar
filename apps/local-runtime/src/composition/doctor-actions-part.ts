import { ACTIONS_READ_SCOPE } from '@stendar/control/actions/operations';
import type { VerifiedPrincipalContext } from '@stendar/control/contracts/domain-envelopes';
import type { DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts } from '@stendar/control/doctor/parts';
import { Effect } from 'effect';

export const makeDoctorActionsPart = (input: {
  readonly countAwaitingReconciliation: (
    principal: VerifiedPrincipalContext,
  ) => Effect.Effect<number, unknown>;
}): DoctorPartSource => ({
  ...doctorParts.actions,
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
