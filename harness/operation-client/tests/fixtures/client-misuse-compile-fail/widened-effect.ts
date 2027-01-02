import type { OperationContract } from '@stendar/control/contracts';
import { clientOperation } from '../../../src/operation.js';

export const undecided = (contract: OperationContract) =>
  clientOperation(contract, 'names-no-subject');
