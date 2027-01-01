import {
  booksAcquisitionsListContract,
  booksBalancesListContract,
  booksFeesListContract,
  booksFillsListContract,
  booksObservationsListContract,
  booksOrdersListContract,
} from '@stendar/control/books/operations';
import { clientOperation } from '../operation.js';

const page = {
  listed: 'asks-about-no-subject',
  'invalid-request': 'asks-about-no-subject',
} as const;

export const booksOperations = {
  listAcquisitions: clientOperation(booksAcquisitionsListContract, page),
  listBalances: clientOperation(booksBalancesListContract, {
    listed: (asked, { items }) =>
      items.every(
        ({ provenance }) =>
          asked.bindingId === undefined || provenance.bindingId === asked.bindingId,
      ),
    'invalid-request': 'names-no-subject',
  }),
  listFees: clientOperation(booksFeesListContract, page),
  listFills: clientOperation(booksFillsListContract, page),
  listObservations: clientOperation(booksObservationsListContract, page),
  listOrders: clientOperation(booksOrdersListContract, page),
} as const;
