import { ConsoleLogger, type Logger } from '@stendar/core/logger';
import { writeDiagnosticLine } from '@stendar/core/logger-node';

export const logger: Logger = new ConsoleLogger(
  { service: 'stendar-mcp' },
  {
    write: (_level, payload) => {
      writeDiagnosticLine(payload);
    },
  },
);

const MAXIMUM_CAUSES = 8;

export const describeError = (error: unknown, seen: readonly unknown[] = []): string => {
  if (!(error instanceof Error)) return String(error);
  const own = error.stack ?? error.message;
  if (error.cause === undefined) return own;
  if (seen.length >= MAXIMUM_CAUSES || seen.includes(error.cause) || error.cause === error) {
    return `${own}\nCaused by: (cause chain stops here)`;
  }
  return `${own}\nCaused by: ${describeError(error.cause, [...seen, error])}`;
};
