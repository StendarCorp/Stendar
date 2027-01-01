import {
  actionCancelContract,
  actionListContract,
  actionProposeContract,
  actionReadContract,
  actionRestartHoldClearContract,
  actionRestartHoldReadContract,
  actionRestartHoldSetContract,
  actionWithdrawContract,
} from '@stendar/control/actions/operations';
import { clientOperation } from '../operation.js';
import { isOneOf } from './comparisons.js';

const aboutAction = (
  asked: { readonly actionId: string },
  { action }: { readonly action: { readonly id: string } },
): boolean => action.id === asked.actionId;

export const actionOperations = {
  propose: clientOperation(actionProposeContract, {
    accepted: (asked, { record, version, action }) =>
      action.planId === asked.planId &&
      action.planDigest === asked.planDigest &&
      record.recordId === action.id &&
      version.value === action.version,
    rejected: 'names-no-subject',
  }),
  read: clientOperation(actionReadContract, {
    visible: aboutAction,
    unknown: 'names-no-subject',
  }),
  list: clientOperation(actionListContract, {
    listed: ({ states }, { actions }) =>
      isOneOf(
        states,
        actions.map(({ state }) => state),
      ),
    'invalid-request': 'asks-about-no-subject',
  }),
  cancel: clientOperation(actionCancelContract, {
    stopped: aboutAction,
    requested: aboutAction,
    already_open: aboutAction,
    terminal: aboutAction,
    unknown: 'names-no-subject',
    rejected: 'names-no-subject',
  }),
  withdraw: clientOperation(actionWithdrawContract, {
    withdrawn: aboutAction,
    not_withdrawable: aboutAction,
    unknown: 'names-no-subject',
    rejected: 'names-no-subject',
  }),
  readRestartHold: clientOperation(actionRestartHoldReadContract, {
    hold: 'asks-about-no-subject',
  }),
  setRestartHold: clientOperation(actionRestartHoldSetContract, {
    set: (_asked, { hold }) => hold.held,
    version_conflict: 'asks-about-no-subject',
  }),
  clearRestartHold: clientOperation(actionRestartHoldClearContract, {
    cleared: (_asked, { hold }) => !hold.held,
    version_conflict: 'asks-about-no-subject',
  }),
} as const;
