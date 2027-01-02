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
import { page } from './reasons.js';

const aboutAction = {
  asked: {
    actionId: (actionId: string, { action }: { readonly action: { readonly id: string } }) =>
      action.id === actionId,
  },
};

const currentHold = { asked: { expectedVersion: 'guards-the-change' } } as const;

const holdIs = (held: boolean) => ({
  ...currentHold,
  itself: ({ hold }: { readonly hold: { readonly held: boolean } }) => hold.held === held,
});

export const actionOperations = {
  propose: clientOperation(actionProposeContract, {
    accepted: {
      asked: {
        planId: (planId, { action }) => action.planId === planId,
        planDigest: (planDigest, { action }) => action.planDigest === planDigest,
        explanation: 'not-repeated',
      },
      itself: ({ record, version, action }) =>
        record.recordId === action.id && version.value === action.version,
    },
    rejected: 'names-no-subject',
  }),
  read: clientOperation(actionReadContract, {
    visible: aboutAction,
    unknown: 'names-no-subject',
  }),
  list: clientOperation(actionListContract, {
    listed: {
      asked: {
        ...page,
        states: (states, { actions }) =>
          isOneOf(
            states,
            actions.map(({ state }) => state),
          ),
      },
    },
    'invalid-request': 'names-no-subject',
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
    set: holdIs(true),
    version_conflict: currentHold,
  }),
  clearRestartHold: clientOperation(actionRestartHoldClearContract, {
    cleared: holdIs(false),
    version_conflict: currentHold,
  }),
} as const;
