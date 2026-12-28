import type { ActionId } from '@stendar/control/actions';
import {
  EMERGENCY_ACTION_NUMBER_PERSISTENCE_DEFINITION,
  EMERGENCY_PERSISTENCE_DEFINITIONS,
  stopHolding,
  type EmergencyPersistenceAccess,
  type NotStopped,
} from '@stendar/control/authority/emergency/assembly';
import type { TransactionContext } from '@stendar/control/resources';

export const createStopTables = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
): void => {
  for (const statement of [
    ...EMERGENCY_PERSISTENCE_DEFINITIONS.map((definition) => definition.createStatement),
    ...EMERGENCY_ACTION_NUMBER_PERSISTENCE_DEFINITION.statements,
  ]) {
    access.execute(context, statement);
  }
};

export const checkNotStopped = (
  context: TransactionContext,
  input: { readonly access: EmergencyPersistenceAccess; readonly actionId: ActionId },
): NotStopped => {
  const hold = stopHolding(context, input);
  if (hold.kind === 'held') throw new Error(`expected no stop to hold ${input.actionId}`);
  return hold.notStopped;
};
