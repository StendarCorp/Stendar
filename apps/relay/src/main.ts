#!/usr/bin/env node
import { holdTermination } from '@stendar/control/resources/termination';
import { queuedStderr } from '@stendar/core/logger-node';

import { RelayConfigError, parseRelayConfig } from './config.js';
import { relayLogger, startRelay } from './relay.js';

const writeLine = queuedStderr((lines) => {
  logger.warn('relay dropped log lines that did not fit in its log queue', { lines });
});
const logger = relayLogger((_level, payload) => {
  writeLine(payload);
});

const failureReason = (cause: unknown): string => {
  if (cause instanceof RelayConfigError) return cause.message;
  if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string') {
    return cause.code;
  }
  return 'unexpected failure';
};

try {
  const relay = await startRelay({ config: parseRelayConfig(process.env), logger });
  const hold = holdTermination(() => {
    relay.stop().then(
      () => {
        hold.release(0);
      },
      (cause: unknown) => {
        logger.error('relay could not stop cleanly', { reason: failureReason(cause) });
        hold.release(1);
      },
    );
  });
} catch (cause) {
  logger.error('relay could not start', { reason: failureReason(cause) });
  process.exitCode = 1;
}
