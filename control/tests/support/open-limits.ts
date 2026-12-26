import { areClosedLimits, type ClosedLimits } from '@stendar/control/authority/reservations';

export const whileOpen = <Value extends object | null>(value: Value | ClosedLimits): Value => {
  if (value !== null && areClosedLimits(value)) {
    throw new Error(`expected open limits, and ${JSON.stringify(value.unreadable)} is unreadable`);
  }
  return value;
};
