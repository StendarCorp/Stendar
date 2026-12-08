import type { OperationContract } from '@stendar/control/contracts';

export const grant: OperationContract['authorityEffect'] = { kind: 'grants', reversals: [] };
