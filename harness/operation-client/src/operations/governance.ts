import { governanceAcknowledgmentsListContract } from '@stendar/control/governance/operations';
import {
  governanceReviewContract,
  lifecycleStatusContract,
  walletCustodyContract,
  workflowRunContract,
} from '@stendar/control/lifecycle/operations';
import { clientOperation } from '../operation.js';

const unavailable = { 'capability-unavailable': 'asks-about-no-subject' } as const;

export const governanceOperations = {
  listAcknowledgments: clientOperation(governanceAcknowledgmentsListContract, {
    acknowledgments: 'asks-about-no-subject',
  }),
  review: clientOperation(governanceReviewContract, unavailable),
} as const;

export const lifecycleOperations = {
  readStatus: clientOperation(lifecycleStatusContract, { answer: 'asks-about-no-subject' }),
  readWalletCustody: clientOperation(walletCustodyContract, unavailable),
  readWorkflowRun: clientOperation(workflowRunContract, unavailable),
} as const;
