import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';

import { ConsoleLogger, type Logger, type PathPlaceholder } from '@stendar/core/logger';
import { queuedStderr } from '@stendar/core/logger-node';

const spellingsOfHome = (): readonly string[] => {
  const spellings = [];
  try {
    spellings.push(homedir());
    spellings.push(...spellings.map((home) => realpathSync(home)));
  } catch {
    return spellings;
  }
  return spellings;
};

const homePlaceholders: readonly PathPlaceholder[] = spellingsOfHome().map((prefix) => ({
  prefix,
  placeholder: '<home>',
}));

const writeLine = queuedStderr((lines) => {
  logger.warn('Log lines were dropped because they did not fit in the log queue', { lines });
});

export const logger: Logger = new ConsoleLogger(
  { service: 'stendar-mcp' },
  {
    pathPlaceholders: homePlaceholders,
    write: (_level, payload) => {
      writeLine(payload);
    },
  },
);

const MAXIMUM_CAUSES = 8;

export const describeError = (error: unknown, seen: readonly unknown[] = []): string => {
  try {
    if (!(error instanceof Error)) return String(error);
    const own = String(error.stack ?? error.message);
    if (error.cause === undefined) return own;
    if (seen.length >= MAXIMUM_CAUSES || seen.includes(error.cause) || error.cause === error) {
      return `${own}\nCaused by: (cause chain stops here)`;
    }
    return `${own}\nCaused by: ${describeError(error.cause, [...seen, error])}`;
  } catch {
    return '(an error that cannot be turned into text)';
  }
};
