import type { ProvenAbsence } from '@stendar/control/actions/assembly';

declare const absence: ProvenAbsence;

export const literal: ProvenAbsence = {
  actionId: absence.actionId,
  attemptId: absence.attemptId,
};
