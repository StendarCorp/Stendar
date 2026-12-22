import { detailsOf, type SomeUnsettled } from '../src/integration/daemon-presence.js';

export const unexpectedWarning = (unsettled: SomeUnsettled): never => {
  throw new Error(`unexpected warning: ${detailsOf(unsettled)}`);
};
