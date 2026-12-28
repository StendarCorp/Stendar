import type { ActionId } from '@stendar/control/actions';
import type { NotStopped } from '@stendar/control/authority/emergency/assembly';

export const assumeNotStopped = (actionId: ActionId): NotStopped =>
  ({ actionId }) as unknown as NotStopped;
