import { isSensitiveContextKey, sanitizeErrorText, type ContextKeyHolder } from './errors.js';

export type LogContext = Record<string, unknown>;

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(msg: string, context?: LogContext): void;
  info(msg: string, context?: LogContext): void;
  warn(msg: string, context?: LogContext): void;
  error(msg: string, context?: LogContext): void;
  child(bindings: LogContext): Logger;
}

export interface PathPlaceholder {
  readonly prefix: string;
  readonly placeholder: string;
}

export interface ConsoleLoggerOptions {
  readonly level?: LogLevel;
  readonly write?: (level: LogLevel, payload: string) => void;
  readonly pathPlaceholders?: readonly PathPlaceholder[];
}

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  error: 3,
  info: 1,
  warn: 2,
};

const REDACTED_VALUE = '[REDACTED]';
const PATH_NAME_CHARACTER = String.raw`[\p{L}\p{N}._~%+-]`;

const escapedForPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&');

const pathPlaceholderReplacer = (
  placeholders: readonly PathPlaceholder[],
): ((text: string) => string) => {
  const byPrefix = new Map(
    placeholders
      .filter(({ prefix }) => prefix.length > 0)
      .map(({ prefix, placeholder }) => [prefix, placeholder] as const),
  );
  if (byPrefix.size === 0) return (text) => text;
  const alternatives = [...byPrefix.keys()]
    .toSorted((left, right) => right.length - left.length)
    .map(escapedForPattern)
    .join('|');
  const pattern = new RegExp(
    `(?<!${PATH_NAME_CHARACTER})(?:${alternatives})(?!${PATH_NAME_CHARACTER})`,
    'gu',
  );
  return (text) => text.replace(pattern, (prefix) => byPrefix.get(prefix) ?? prefix);
};

const writeToConsole = (level: LogLevel, payload: string): void => {
  switch (level) {
    case 'debug': {
      console.debug(payload);
      break;
    }
    case 'info': {
      console.info(payload);
      break;
    }
    case 'warn': {
      console.warn(payload);
      break;
    }
    case 'error': {
      console.error(payload);
      break;
    }
  }
};

export interface LogRedactor {
  readonly text: (text: string) => string;
  readonly value: (value: unknown) => unknown;
}

const distinctKey = (key: string, taken: Set<string>): string => {
  let candidate = key;
  for (let copy = 2; taken.has(candidate); copy += 1) candidate = `${key} (${copy})`;
  taken.add(candidate);
  return candidate;
};

export const logRedactor = (pathPlaceholders: readonly PathPlaceholder[] = []): LogRedactor => {
  const withPlaceholders = pathPlaceholderReplacer(pathPlaceholders);
  const redactText = (text: string): string => withPlaceholders(sanitizeErrorText(text));
  const redactValue = (value: unknown, visiting: WeakSet<object>): unknown => {
    if (typeof value === 'string') return redactText(value);

    if (Array.isArray(value)) {
      if (visiting.has(value)) {
        throw new TypeError('Circular log context');
      }
      visiting.add(value);
      const sanitized: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        sanitized.push(redactValue(value[index], visiting));
      }
      visiting.delete(value);
      return sanitized;
    }

    if (typeof value === 'object' && value !== null) {
      if (value instanceof Date) return Date.prototype.toISOString.call(value);
      if (visiting.has(value)) {
        throw new TypeError('Circular log context');
      }
      visiting.add(value);
      const holder: ContextKeyHolder = 'kty' in value ? 'json-web-key' : 'plain';
      const keys = new Set<string>();
      const sanitized = Object.fromEntries(
        Object.entries(
          value instanceof Error
            ? {
                ...value,
                name: value.name,
                message: value.message,
                stack: value.stack,
                cause: value.cause,
              }
            : value,
        ).map(([key, entryValue]) => [
          distinctKey(redactText(key), keys),
          isSensitiveContextKey(key, holder) ? REDACTED_VALUE : redactValue(entryValue, visiting),
        ]),
      );
      visiting.delete(value);
      return sanitized;
    }

    return typeof value === 'function' ? undefined : value;
  };
  return {
    text: redactText,
    value: (value) => redactValue(value, new WeakSet()),
  };
};

export class ConsoleLogger implements Logger {
  private readonly bindings: LogContext;
  private readonly level: LogLevel;
  private readonly write: NonNullable<ConsoleLoggerOptions['write']>;
  private readonly pathPlaceholders: readonly PathPlaceholder[];
  private readonly redactor: LogRedactor;

  public constructor(bindings: LogContext = {}, options: ConsoleLoggerOptions = {}) {
    this.bindings = { ...bindings };
    this.level = options.level ?? 'info';
    this.write = options.write ?? writeToConsole;
    this.pathPlaceholders = options.pathPlaceholders ?? [];
    this.redactor = logRedactor(this.pathPlaceholders);
  }

  public debug(msg: string, context?: LogContext): void {
    this.log('debug', msg, context);
  }

  public info(msg: string, context?: LogContext): void {
    this.log('info', msg, context);
  }

  public warn(msg: string, context?: LogContext): void {
    this.log('warn', msg, context);
  }

  public error(msg: string, context?: LogContext): void {
    this.log('error', msg, context);
  }

  public child(bindings: LogContext): Logger {
    return new ConsoleLogger(
      { ...this.bindings, ...bindings },
      { level: this.level, write: this.write, pathPlaceholders: this.pathPlaceholders },
    );
  }

  private log(level: LogLevel, msg: string, context?: LogContext): void {
    if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[this.level]) {
      return;
    }

    const safeMsg = this.redactor.text(msg);
    const timestamp = new Date().toISOString();
    let payload: string;
    try {
      const mergedContext = this.redactor.value({ ...this.bindings, ...context });
      payload = JSON.stringify({
        context: mergedContext,
        level,
        msg: safeMsg,
        timestamp,
      });
    } catch {
      payload = JSON.stringify({
        context: { serializationFailed: true },
        level,
        msg: safeMsg,
        timestamp,
      });
    }

    this.write(level, payload);
  }
}
