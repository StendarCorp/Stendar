import { isSensitiveContextKey, sanitizeErrorText, type ContextKeyHolder } from './errors.js';

export type LogContext = Record<string, unknown>;

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LineOutcome = 'written' | 'lost';

export interface Logger {
  debug(msg: string, context?: LogContext): LineOutcome;
  info(msg: string, context?: LogContext): LineOutcome;
  warn(msg: string, context?: LogContext): LineOutcome;
  error(msg: string, context?: LogContext): LineOutcome;
  child(bindings: LogContext): Logger;
}

export interface PathPlaceholder {
  readonly prefix: string;
  readonly placeholder: string;
}

export interface ConsoleLoggerOptions {
  readonly level?: LogLevel;
  readonly write?: (level: LogLevel, payload: string) => LineOutcome | void;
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

const WINDOWS_DIRECTORY_PATTERN = /^(?:[A-Za-z]:[\\/]|\\\\)/u;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/u;
const WINDOWS_SEPARATOR_PATTERN = /[\\/]+/u;
const WINDOWS_SEPARATOR = String.raw`(?:\\+|\/)`;
const URL_UNRESERVED_CHARACTER = /^[A-Za-z0-9._~-]$/u;
const utf8 = new TextEncoder();

const inEitherCase = (text: string): string =>
  text.replace(/[a-z]/gu, (letter) => `[${letter}${letter.toUpperCase()}]`);

const LOCAL_FILE_URL = `(?<![A-Za-z0-9+.-])${inEitherCase('file://localhost')}`;
const PATH_START = `(?:(?<!${PATH_NAME_CHARACTER})|(?<=${LOCAL_FILE_URL})(?=\\/))`;
const PATH_END = `(?!${PATH_NAME_CHARACTER})`;

const percentEncodedSource = (character: string): string =>
  [...utf8.encode(character)]
    .map((byte) => inEitherCase(`%${byte.toString(16).padStart(2, '0')}`))
    .join('');

const segmentSource = (segment: string): string =>
  [...segment]
    .map((character) =>
      URL_UNRESERVED_CHARACTER.test(character)
        ? escapedForPattern(character)
        : `(?:${escapedForPattern(character)}|${percentEncodedSource(character)})`,
    )
    .join('');

const spellingSource = (directory: string): string => {
  if (!WINDOWS_DIRECTORY_PATTERN.test(directory)) {
    return directory
      .split('/')
      .map(segmentSource)
      .join(String.raw`\/`);
  }
  const separated = directory
    .split(WINDOWS_SEPARATOR_PATTERN)
    .map(segmentSource)
    .join(WINDOWS_SEPARATOR);
  const source = WINDOWS_DRIVE_PATTERN.test(directory) ? String.raw`\/?${separated}` : separated;
  return `(?i:${source})`;
};

interface Directory {
  readonly name: string;
  readonly source: string;
  readonly placeholder: string;
}

const directoryOf = ({ prefix, placeholder }: PathPlaceholder): Directory => {
  const name = prefix.normalize('NFD');
  const spellings = new Set([prefix.normalize('NFC'), name, prefix]);
  return { name, source: [...spellings].map(spellingSource).join('|'), placeholder };
};

const byLongerName = ({ name: left }: Directory, { name: right }: Directory): number =>
  right.length - left.length || Number(left > right) - Number(left < right);

const pathPlaceholderReplacer = (
  placeholders: readonly PathPlaceholder[],
): ((text: string) => string) => {
  const directories = placeholders
    .filter(({ prefix }) => prefix.length > 0)
    .map(directoryOf)
    .toReversed()
    .toSorted(byLongerName);
  if (directories.length === 0) return (text) => text;
  const anyDirectory = directories.map(({ source }) => source).join('|');
  const eachDirectory = directories.map(({ source }) => `(?=(?:(${source})${PATH_END})?)`).join('');
  const directoryStart = new RegExp(
    `${PATH_START}(?=(?:${anyDirectory})${PATH_END})${eachDirectory}`,
    'gu',
  );
  const startFrom = (text: string, position: number): RegExpExecArray | null => {
    directoryStart.lastIndex = position;
    return directoryStart.exec(text);
  };
  const longestAt = (start: RegExpExecArray): { placeholder: string; length: number } =>
    directories
      .map(({ placeholder }, order) => ({ placeholder, length: start[order + 1]?.length ?? 0 }))
      .reduce((longest, other) => (other.length > longest.length ? other : longest));
  return (text) => {
    let replaced = '';
    let end = 0;
    for (let start = startFrom(text, end); start !== null; start = startFrom(text, end)) {
      const { placeholder, length } = longestAt(start);
      replaced += text.slice(end, start.index) + placeholder;
      end = start.index + length;
    }
    return replaced + text.slice(end);
  };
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

const distinctKey = (key: string, nextCopy: Map<string, number>): string => {
  let copy = nextCopy.get(key);
  if (copy === undefined) {
    nextCopy.set(key, 2);
    return key;
  }
  let candidate = `${key} (${copy})`;
  while (nextCopy.has(candidate)) {
    copy += 1;
    candidate = `${key} (${copy})`;
  }
  nextCopy.set(key, copy + 1);
  nextCopy.set(candidate, 2);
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
      const nextCopy = new Map<string, number>();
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
          distinctKey(redactText(key), nextCopy),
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

  public debug(msg: string, context?: LogContext): LineOutcome {
    return this.log('debug', msg, context);
  }

  public info(msg: string, context?: LogContext): LineOutcome {
    return this.log('info', msg, context);
  }

  public warn(msg: string, context?: LogContext): LineOutcome {
    return this.log('warn', msg, context);
  }

  public error(msg: string, context?: LogContext): LineOutcome {
    return this.log('error', msg, context);
  }

  public child(bindings: LogContext): Logger {
    return new ConsoleLogger(
      { ...this.bindings, ...bindings },
      { level: this.level, write: this.write, pathPlaceholders: this.pathPlaceholders },
    );
  }

  private log(level: LogLevel, msg: string, context?: LogContext): LineOutcome {
    if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[this.level]) {
      return 'written';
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

    return this.write(level, payload) ?? 'written';
  }
}
