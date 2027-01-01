import { emergencyResumeContract } from '@stendar/control/authority/financial-operations';
import { clientOperation } from '../../../src/operation.js';

export const resume = clientOperation(emergencyResumeContract, {
  resumed: () => true,
  not_stopped: 'names-no-subject',
  forbidden: 'names-no-subject',
  unknown: 'names-no-subject',
});
