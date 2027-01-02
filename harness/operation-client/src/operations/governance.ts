import { governanceAcknowledgmentsListContract } from '@stendar/control/governance/operations';
import {
  governanceReviewContract,
  lifecycleStatusContract,
  walletCustodyContract,
  workflowRunContract,
} from '@stendar/control/lifecycle/operations';
import { clientOperation } from '../operation.js';
import { noSubject } from './reasons.js';

const unavailable = { 'capability-unavailable': noSubject } as const;

export const governanceOperations = {
  listAcknowledgments: clientOperation(governanceAcknowledgmentsListContract, {
    acknowledgments: noSubject,
  }),
  review: clientOperation(governanceReviewContract, unavailable),
} as const;

export const lifecycleOperations = {
  readStatus: clientOperation(lifecycleStatusContract, { answer: noSubject }),
  readWalletCustody: clientOperation(walletCustodyContract, unavailable),
  readWorkflowRun: clientOperation(workflowRunContract, unavailable),
} as const;
