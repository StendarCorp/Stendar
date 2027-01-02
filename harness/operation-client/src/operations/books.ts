import {
  booksAcquisitionsListContract,
  booksBalancesListContract,
  booksFeesListContract,
  booksFillsListContract,
  booksObservationsListContract,
  booksOrdersListContract,
} from '@stendar/control/books/operations';
import { clientOperation } from '../operation.js';
import { page } from './reasons.js';

const pages = {
  listed: { asked: page, itself: 'states-no-fact-twice' },
  'invalid-request': 'names-no-subject',
} as const;

export const booksOperations = {
  listAcquisitions: clientOperation(booksAcquisitionsListContract, pages),
  listBalances: clientOperation(booksBalancesListContract, {
    listed: {
      asked: {
        ...page,
        bindingId: (bindingId, { items }) =>
          items.every(
            ({ provenance }) => bindingId === undefined || provenance.bindingId === bindingId,
          ),
      },
      itself: 'states-no-fact-twice',
    },
    'invalid-request': 'names-no-subject',
  }),
  listFees: clientOperation(booksFeesListContract, pages),
  listFills: clientOperation(booksFillsListContract, pages),
  listObservations: clientOperation(booksObservationsListContract, pages),
  listOrders: clientOperation(booksOrdersListContract, pages),
} as const;
