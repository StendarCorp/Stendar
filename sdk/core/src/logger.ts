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

const WINDOWS_DIRECTORY = /^(?:[A-Za-z]:[\\/]|\\\\)/u;
const DRIVE_ROOT = /^[a-z]:$/u;
const LETTER_WITH_MARKS = /\P{M}\p{M}*|\p{M}+/uy;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const DRIVE = String.raw`[A-Za-z]:(?=[\\/])`;
const HOST = String.raw`\[[\dA-Fa-f:.]*\]|[\p{L}\p{N}._-]*`;
const ADDRESS = String.raw`(?<![\p{L}\p{N}+.-])([A-Za-z][A-Za-z0-9+.-]+):(\/\/(${HOST})(?::\d+)?)(?=[\\/])`;
const FIRST_OR_LAST_SEPARATOR = String.raw`[\\/](?:(?<![\\/]{2})|(?![\\/]))`;
const PATH_START = new RegExp(
  String.raw`${ADDRESS}|(?<!${PATH_NAME_CHARACTER})(?:${FIRST_OR_LAST_SEPARATOR}|[^\\/\p{M}])`,
  'gu',
);
const REMOTE_PATH = new RegExp(
  String.raw`(?:[\\/](?![\\/])(?:${DRIVE})?|${PATH_NAME_CHARACTER})*`,
  'uy',
);
const FIRST_NAME_CHARACTER = new RegExp(PATH_NAME_CHARACTER, 'uy');
const ENCODED_CHARACTER = new RegExp(
  [
    '%[0-7][0-9A-F]',
    '%(?:C[2-9A-F]|D[0-9A-F])%[89AB][0-9A-F]',
    '%(?:E0%[AB]|ED%[89]|E[1-9A-CEF]%[89AB])[0-9A-F]%[89AB][0-9A-F]',
    '%(?:F0%[9AB]|F4%8|F[1-3]%[89AB])[0-9A-F](?:%[89AB][0-9A-F]){2}',
  ].join('|'),
  'giu',
);

const endOfMatch = (pattern: RegExp, text: string, at: number): number => {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
};

const DOTLESS_I = '\u0131';

const foldedCase = (character: string): string => {
  const upper = character.toUpperCase();
  const hasOneUpperCase = [...upper].length === 1 && character !== DOTLESS_I;
  return (hasOneUpperCase ? upper : character).toLowerCase();
};

const canonical = (text: string, ignoresCase: boolean): string => {
  const decomposed = text.normalize('NFD');
  return ignoresCase ? [...decomposed].map(foldedCase).join('') : decomposed;
};

interface Reading {
  readonly text: string;
  readonly origins: readonly number[];
}

const decodedReading = (written: string): Reading => {
  const origins: number[] = [];
  let text = '';
  let read = 0;
  const readAsWritten = (end: number): void => {
    text += written.slice(read, end);
    for (; read < end; read += 1) origins.push(read);
  };
  for (const encoded of written.matchAll(ENCODED_CHARACTER)) {
    readAsWritten(encoded.index);
    const character = decodeURIComponent(encoded[0]);
    text += character;
    for (let unit = 0; unit < character.length; unit += 1) origins.push(read);
    read += encoded[0].length;
  }
  readAsWritten(written.length);
  origins.push(read);
  return { text, origins };
};

type SpellingChoice = 'as-written-first' | 'decoded';

interface Folder {
  readonly placeholder: string;
  readonly path: string;
  readonly depth: number;
  readonly isWindows: boolean;
  readonly separators: RegExp;
  readonly choices: readonly SpellingChoice[];
}

const folderOf = ({ prefix, placeholder }: PathPlaceholder): readonly Folder[] => {
  const isWindows = WINDOWS_DIRECTORY.test(prefix);
  const separators = isWindows ? /[\\/]+/uy : /\/+/uy;
  const segments = prefix.split(isWindows ? /[\\/]+/u : /\/+/u);
  if (segments.at(-1) === '') segments.pop();
  const path = canonical(segments.join('/'), isWindows);
  if (path === '' || DRIVE_ROOT.test(path)) return [];
  const choices: readonly SpellingChoice[] = path.includes('%')
    ? ['as-written-first', 'decoded']
    : ['decoded'];
  return [{ placeholder, path, depth: segments.length, isWindows, separators, choices }];
};

const endOfFolder = (
  written: string,
  { text, origins }: Reading,
  start: number,
  { path, isWindows, separators }: Folder,
  choice: SpellingChoice,
): number | undefined => {
  const isDrivePath = isWindows && !path.startsWith('/');
  let at = isDrivePath && text[start] === '/' ? start + 1 : start;
  let matched = 0;
  while (matched < path.length) {
    const isSeparator = path[matched] === '/';
    const end = endOfMatch(isSeparator ? separators : LETTER_WITH_MARKS, text, at);
    if (end === at) return undefined;
    if (isSeparator) {
      matched += 1;
    } else {
      const decoded = text.slice(at, end);
      const spellings =
        choice === 'decoded' ? [decoded] : [written.slice(origins[at], origins[end]), decoded];
      const spelling = spellings
        .map((letter) => canonical(letter, isWindows))
        .find((letter) => path.startsWith(letter, matched));
      if (spelling === undefined) return undefined;
      matched += spelling.length;
    }
    at = end;
  }
  if (at === text.length || endOfMatch(separators, text, at) > at) return at;
  const isEncoded = origins[at + 1] !== origins[at]! + 1;
  const continuesTheName = isEncoded || endOfMatch(FIRST_NAME_CHARACTER, text, at) > at;
  return continuesTheName ? undefined : at;
};

interface PathStart {
  readonly from: number;
  readonly resumeAt: number;
  readonly mayName: (folder: Folder) => boolean;
}

const nextPathStart = (text: string, at: number): PathStart | undefined => {
  PATH_START.lastIndex = at;
  const found = PATH_START.exec(text);
  if (found === null) return undefined;
  const end = PATH_START.lastIndex;
  const [, scheme = '', authority, host = ''] = found;
  if (authority === undefined) return { from: found.index, resumeAt: end, mayName: () => true };
  if (host === '' || LOOPBACK_HOSTS.has(host.toLowerCase()))
    return { from: end, resumeAt: end, mayName: () => true };
  const isFile = scheme.toLowerCase() === 'file';
  return {
    from: end - authority.length,
    resumeAt: endOfMatch(REMOTE_PATH, text, end),
    mayName: ({ path, isWindows }) => isFile && isWindows && path.startsWith('/'),
  };
};

const pathPlaceholderReplacer = (
  placeholders: readonly PathPlaceholder[],
): ((text: string) => string) => {
  const deepestFirst = placeholders
    .flatMap(folderOf)
    .toReversed()
    .toSorted((left, right) => right.depth - left.depth);
  if (deepestFirst.length === 0) return (text) => text;
  return (written) => {
    const reading = decodedReading(written);
    const { text, origins } = reading;
    let replaced = '';
    let kept = 0;
    let start = nextPathStart(text, 0);
    while (start !== undefined) {
      const { from, resumeAt, mayName } = start;
      let next = resumeAt;
      for (const folder of deepestFirst.filter(mayName)) {
        const end = folder.choices
          .map((choice) => endOfFolder(written, reading, from, folder, choice))
          .find((found) => found !== undefined);
        if (end === undefined) continue;
        replaced += written.slice(kept, origins[from]) + folder.placeholder;
        kept = origins[end]!;
        next = end;
        break;
      }
      start = nextPathStart(text, next);
    }
    return replaced + written.slice(kept);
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
