import { dirname } from 'node:path';
import {
  readEnrollmentClient,
  type EnrollmentClientFields,
  type ReadEnrollmentClient,
} from '@stendar/client-protocol/installation';
import { humanId, type HumanId } from '@stendar/control/identity';

export const isValidHumanId = (value: string): value is HumanId => {
  try {
    humanId(value);
    return true;
  } catch {
    return false;
  }
};

export const withoutRejectedHumanId = <F extends EnrollmentClientFields>(
  fields: F,
): F | Omit<F, 'humanId'> => {
  if (fields.humanId === undefined || isValidHumanId(fields.humanId)) return fields;
  const { humanId: _rejected, ...kept } = fields;
  return kept;
};

export const readValidatedEnrollmentClient = (configDirectory: string): ReadEnrollmentClient => {
  const stored = readEnrollmentClient(configDirectory);
  switch (stored.kind) {
    case 'absent':
      return stored;
    case 'present':
      return { kind: 'present', record: withoutRejectedHumanId(stored.record) };
    case 'unreadable':
      return { kind: 'unreadable', fields: withoutRejectedHumanId(stored.fields) };
    default: {
      const unhandled: never = stored;
      return unhandled;
    }
  }
};

export const readValidatedStoredHumanId = (endpoint: {
  readonly trustRecordPath: string;
}): ReadEnrollmentClient => readValidatedEnrollmentClient(dirname(endpoint.trustRecordPath));
