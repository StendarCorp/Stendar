import { doctorReadContract } from '@stendar/control/doctor/operations';
import { clientOperation } from '../operation.js';
import { noSubject } from './reasons.js';

export const doctorOperations = {
  read: clientOperation(doctorReadContract, { answer: noSubject }),
} as const;
