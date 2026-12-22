import { entrySecretStart } from './command-secrets.js';
import { isSensitiveContextKey, sanitizedText, type ContextKeyHolder } from './errors.js';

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
const PATH_NAME_CHARACTER = String.raw`[\p{L}\p{M}\p{N}._~%+-]`;

const PATH_START = String.raw`(?:(?<!${PATH_NAME_CHARACTER})|(?=\/)(?<=[Ff][Ii][Ll][Ee]:\/\/[^\s\/]*))`;

const escapedForPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&');

const WINDOWS_DIRECTORY_PATTERN = /^(?:[A-Za-z]:[\\/]|\\\\)/u;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/u;
const WINDOWS_SEPARATOR_PATTERN = /[\\/]+/u;
const WINDOWS_SEPARATOR = String.raw`(?:\\+|\/)`;
const URL_UNRESERVED_CHARACTER = /^[A-Za-z0-9._~-]$/u;
const utf8 = new TextEncoder();

const percentEncodedSource = (character: string): string =>
  [...utf8.encode(character)]
    .map((byte) =>
      `%${byte.toString(16).padStart(2, '0')}`.replace(
        /[a-f]/gu,
        (digit) => `[${digit}${digit.toUpperCase()}]`,
      ),
    )
    .join('');

const characterSource = (character: string): string =>
  URL_UNRESERVED_CHARACTER.test(character)
    ? escapedForPattern(character)
    : `(?:${escapedForPattern(character)}|${percentEncodedSource(character)})`;

const anyOf = (sources: readonly string[]): string => {
  const distinct = [...new Set(sources)];
  return distinct.length === 1 ? distinct.join('') : `(?:${distinct.join('|')})`;
};

const spelledSource = (text: string): string => [...text].map(characterSource).join('');

const segmentSource = (segment: string): string =>
  anyOf([
    spelledSource(segment),
    [...segment.normalize('NFC')]
      .map((character) =>
        anyOf([spelledSource(character), spelledSource(character.normalize('NFD'))]),
      )
      .join(''),
  ]);

interface Spelling {
  readonly prefix: string;
  readonly source: string;
  readonly placeholder: string;
}

interface Spellings {
  readonly exact: readonly Spelling[];
  readonly anyCase: readonly Spelling[];
}

const spellingsOf = ({ prefix, placeholder }: PathPlaceholder): Spellings => {
  if (!WINDOWS_DIRECTORY_PATTERN.test(prefix)) {
    const source = prefix
      .split('/')
      .map(segmentSource)
      .join(String.raw`\/`);
    return { exact: [{ prefix, source, placeholder }], anyCase: [] };
  }
  const separated = prefix
    .split(WINDOWS_SEPARATOR_PATTERN)
    .map(segmentSource)
    .join(WINDOWS_SEPARATOR);
  const source = WINDOWS_DRIVE_PATTERN.test(prefix) ? String.raw`\/?${separated}` : separated;
  return { exact: [], anyCase: [{ prefix, source, placeholder }] };
};

const spellingReplacer = (
  spellings: readonly Spelling[],
  flags: string,
): ((text: string) => string) => {
  const ordered = [
    ...new Map(spellings.map((spelling) => [spelling.source, spelling] as const)).values(),
  ].toSorted((left, right) => right.prefix.length - left.prefix.length);
  if (ordered.length === 0) return (text) => text;
  const alternatives = ordered.map(({ source }) => `(${source})`).join('|');
  const pattern = new RegExp(`${PATH_START}(?:${alternatives})(?!${PATH_NAME_CHARACTER})`, flags);
  return (text) =>
    text.replace(pattern, (found: string, ...groups: unknown[]) => {
      const matched = groups.slice(0, ordered.length).findIndex((group) => group !== undefined);
      return ordered[matched]?.placeholder ?? found;
    });
};

const pathPlaceholderReplacer = (
  placeholders: readonly PathPlaceholder[],
): ((text: string) => string) => {
  const spellings = placeholders.filter(({ prefix }) => prefix.length > 0).map(spellingsOf);
  const anyCase = spellingReplacer(
    spellings.flatMap((spelling) => spelling.anyCase),
    'giu',
  );
  const exact = spellingReplacer(
    spellings.flatMap((spelling) => spelling.exact),
    'gu',
  );
  return (text) => exact(anyCase(text));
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

const LONGEST_COMMAND_WORDS = 3;

const wordOf = (entry: unknown): string =>
  typeof entry === 'string' || typeof entry === 'number' ? String(entry) : '';

const secretStartAt = (list: readonly unknown[], index: number): number | undefined =>
  entrySecretStart(
    list.slice(Math.max(0, index - LONGEST_COMMAND_WORDS), index).map(wordOf),
    wordOf(list[index]),
    isSensitiveContextKey,
  );

const VALUE_MEMBER_PATTERN = /^value$/iu;
const NAMING_MEMBER_PATTERN = /^(?:key|name)$/iu;

const namesItsValue = (members: readonly (readonly [string, unknown])[]): boolean =>
  members.some(
    ([member, name]) =>
      NAMING_MEMBER_PATTERN.test(member) && typeof name === 'string' && isSensitiveContextKey(name),
  );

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
  const redactText = (text: string, secretStart = text.length): string =>
    withPlaceholders(sanitizedText(text, [{ start: secretStart, end: text.length }]));
  const redactValue = (
    value: unknown,
    visiting: WeakSet<object>,
    outer: ContextKeyHolder = 'plain',
  ): unknown => {
    if (typeof value === 'string') return redactText(value);

    if (Array.isArray(value)) {
      if (visiting.has(value)) {
        throw new TypeError('Circular log context');
      }
      visiting.add(value);
      const sanitized: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const secretStart = secretStartAt(value, index);
        if (secretStart === 0) sanitized.push(REDACTED_VALUE);
        else if (secretStart === undefined) {
          sanitized.push(redactValue(value[index], visiting, outer));
        } else sanitized.push(redactText(String(value[index]), secretStart));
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
      const holder: ContextKeyHolder = 'kty' in value ? 'json-web-key' : outer;
      const nextCopy = new Map<string, number>();
      const members = Object.entries(
        value instanceof Error
          ? {
              ...value,
              name: value.name,
              message: value.message,
              stack: value.stack,
              cause: value.cause,
            }
          : value,
      );
      const valueIsNamed = namesItsValue(members);
      const sanitized = Object.fromEntries(
        members.map(([key, entryValue]) => [
          distinctKey(redactText(key), nextCopy),
          isSensitiveContextKey(key, holder) || (valueIsNamed && VALUE_MEMBER_PATTERN.test(key))
            ? REDACTED_VALUE
            : redactValue(entryValue, visiting, holder),
        ]),
      );
      visiting.delete(value);
      return sanitized;
    }

    return typeof value === 'function' ? undefined : value;
  };
  return {
    text: (text) => redactText(text),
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
