import {
  auditExportContract,
  auditReadContract,
  auditVerifyContract,
} from '@stendar/control/audit/operations';
import { clientOperation } from '../operation.js';
import { noSubject, page } from './reasons.js';

export const auditOperations = {
  read: clientOperation(auditReadContract, {
    answer: { asked: page, itself: 'states-no-fact-twice' },
  }),
  verify: clientOperation(auditVerifyContract, {
    verified: noSubject,
    broken: noSubject,
    'verification-unavailable': noSubject,
  }),
  export: clientOperation(auditExportContract, {
    exported: noSubject,
    'export-failed': noSubject,
  }),
} as const;
