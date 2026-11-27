#!/usr/bin/env node
import { holdTermination } from '@stendar/control/resources/termination';
import { ConsoleLogger } from '@stendar/core';
import { writeDiagnosticLine } from '@stendar/core/logger-node';

import { RelayConfigError, parseRelayConfig } from './config.js';
import { startRelay } from './relay.js';

const logger = new ConsoleLogger(
  { service: 'stendar-relay' },
  {
    write: (_level, payload) => {
      writeDiagnosticLine(payload);
    },
  },
);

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
