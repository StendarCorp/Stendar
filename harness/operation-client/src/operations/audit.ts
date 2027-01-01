import {
  auditExportContract,
  auditReadContract,
  auditVerifyContract,
} from '@stendar/control/audit/operations';
import { clientOperation } from '../operation.js';

export const auditOperations = {
  read: clientOperation(auditReadContract, 'asks-about-no-subject'),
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
