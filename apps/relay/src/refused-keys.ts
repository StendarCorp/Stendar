import type { Logger } from '@stendar/core';
import type { RelayRoutingKeyReading } from '@stendar/relay-protocol';

import type { RelayClock } from './clock.js';

export interface RefusedKeyLog {
  readonly record: (reading: RelayRoutingKeyReading) => void;
  readonly flush: () => void;
}

const REPORT_INTERVAL_MILLISECONDS = 60_000;

export const refusedKeyLog = (options: {
  readonly logger: Logger;
  readonly clock: RelayClock;
}): RefusedKeyLog => {
  const counts = new Map<string, number>();
  let cancelReport = (): void => {};

  const flush = (): void => {
    cancelReport();
    if (counts.size === 0) return;
    options.logger.warn('relay refused routing keys', { refused: Object.fromEntries(counts) });
    counts.clear();
  };

  return {
    record: (reading) => {
      if (counts.size === 0) {
        cancelReport = options.clock.schedule(REPORT_INTERVAL_MILLISECONDS, flush);
      }
      const label = reading.kind === 'key' ? reading.key : reading.kind;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    },
    flush,
  };
};
