import { doctorReadContract } from '@stendar/control/doctor/operations';
import { clientOperation } from '../operation.js';

export const doctorOperations = {
  read: clientOperation(doctorReadContract, { answer: 'asks-about-no-subject' }),
} as const;
