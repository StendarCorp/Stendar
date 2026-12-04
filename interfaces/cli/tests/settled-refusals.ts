import {
  nothingReadBeforeThePrompt,
  refusedWithNothingUnread,
  type SettledRefusal,
} from '../src/integration/secret-input.ts';

export const refusedWithoutAPrompt = (message: string): SettledRefusal =>
  refusedWithNothingUnread({ nothingUnread: nothingReadBeforeThePrompt(), message });
