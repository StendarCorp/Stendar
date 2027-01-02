import {
  auditExportContract,
  auditReadContract,
  auditVerifyContract,
} from '@stendar/control/audit/operations';
import { clientOperation } from '../operation.js';
import { page } from './reasons.js';

export const auditOperations = {
  read: clientOperation(auditReadContract, { answer: { asked: page } }),
  verify: clientOperation(auditVerifyContract, {
    verified: 'asks-about-no-subject',
    broken: 'asks-about-no-subject',
    'verification-unavailable': 'asks-about-no-subject',
  }),
  export: clientOperation(auditExportContract, {
    exported: 'asks-about-no-subject',
    'export-failed': 'asks-about-no-subject',
  }),
} as const;
