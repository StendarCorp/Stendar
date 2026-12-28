import {
  EMERGENCY_ACTION_NUMBER_PERSISTENCE_DEFINITION,
  EMERGENCY_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/emergency/assembly';

export const EMERGENCY_TABLE_STATEMENTS: readonly string[] = [
  ...EMERGENCY_PERSISTENCE_DEFINITIONS.map(({ createStatement }) => createStatement),
  ...EMERGENCY_ACTION_NUMBER_PERSISTENCE_DEFINITION.statements,
];
