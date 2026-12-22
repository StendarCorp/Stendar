import type { Span } from './url-secrets.js';

const NAMING_MEMBER_PATTERN = /^(?:key|name)$/iu;
const VALUE_MEMBER_PATTERN = /^value$/iu;

export const hiddenMembers = (
  members: readonly (readonly [string, unknown])[],
  namesSecret: (name: string) => boolean,
): readonly boolean[] => {
  const valueIsNamed = members.some(
    ([name, value]) =>
      NAMING_MEMBER_PATTERN.test(name) && typeof value === 'string' && namesSecret(value),
  );
  return members.map(
    ([name]) => namesSecret(name) || (valueIsNamed && VALUE_MEMBER_PATTERN.test(name)),
  );
};

const CONTAINER_RUN = '(?:docker|podman) run';
const RUNS_CONTAINER_PATTERN = new RegExp(`(?<![A-Za-z0-9_-])${CONTAINER_RUN}$`, 'u');
const TAKES_PORT_OR_PATH_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])(?:ssh|mkdir|${CONTAINER_RUN})$`,
  'u',
);
const PORT_OR_PATH_PATTERN =
  /^(?:(?:[0-9.]+:)?[0-9]{1,5}(?::[0-9]{1,5})?(?:\/[a-z]{3})?(?!\S)|(?:~|\.{1,2})?\/)/u;
const USER_AND_GROUP_PATTERN = /^[0-9]{1,5}:[0-9]{1,5}(?!\S)/u;
const LOGIN_NAME_PATTERN = /^(?!(?:https?|wss?):\/\/)[^\s:=,"'`]*:/u;
const LOGIN_FLAG_PATTERN = /^(?:-[uU]|--(?:proxy-)?user)$/u;

export const flagSecretStart = (
  earlier: string,
  flag: string,
  value: string,
): number | undefined => {
  if (flag === '-p') {
    return TAKES_PORT_OR_PATH_PATTERN.test(earlier) && PORT_OR_PATH_PATTERN.test(value)
      ? undefined
      : 0;
  }
  if (!LOGIN_FLAG_PATTERN.test(flag)) return undefined;
  if (RUNS_CONTAINER_PATTERN.test(earlier) && USER_AND_GROUP_PATTERN.test(value)) return undefined;
  return LOGIN_NAME_PATTERN.exec(value)?.[0].length;
};

const NAMED_FLAG_PATTERN = /^[_0-9]*--?([A-Za-z][A-Za-z0-9_-]*)$/u;
const HEADER_NAME_PATTERN = /^(?:[A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)+|cookie|authorization)$/iu;

export const entrySecretStarts = (
  words: readonly (string | undefined)[],
  namesSecret: (name: string) => boolean,
): readonly (number | undefined)[] =>
  words.map((word, index) => {
    const before = words[index - 1];
    if (before === undefined) return undefined;
    const name =
      NAMED_FLAG_PATTERN.exec(before)?.[1] ?? HEADER_NAME_PATTERN.exec(before)?.[0] ?? '';
    if (namesSecret(name)) return 0;
    const earlier = words.slice(Math.max(0, index - 3), index - 1).join(' ');
    return flagSecretStart(earlier, before, word ?? '');
  });

interface SourceKeepingJson {
  readonly parse: (
    text: string,
    reviver: (
      this: unknown,
      name: string,
      value: unknown,
      context: { readonly source?: string },
    ) => unknown,
  ) => unknown;
  readonly rawJSON: (source: string) => unknown;
  readonly isRawJSON: (value: unknown) => boolean;
}

const keepsSource = (json: object): json is SourceKeepingJson =>
  'rawJSON' in json && 'isRawJSON' in json;

const sourceKeepingJson = (json: object): SourceKeepingJson => {
  if (keepsSource(json)) return json;
  throw new Error('This runtime cannot keep the source text of a JSON number');
};

const { parse, rawJSON, isRawJSON } = sourceKeepingJson(JSON);

export { isRawJSON };

export interface JsonPart extends Span {
  readonly kind: 'read';
  readonly value: unknown;
}

const PART_START_PATTERN = /[[{]|"(?=[[{])/gu;
const PART_MARK_PATTERN = /"(?:[^"\\\r\n]|\\[^\r\n])*"?|[[\]{}:]/gu;
const DEEPEST_PART = 64;

const readPart = (
  text: string,
  span: Span,
  members: number,
): JsonPart | { readonly kind: 'unreadable' } => {
  let distinctMembers = -1;
  try {
    const value = parse(
      text.slice(span.start, span.end),
      function keepSource(_name, entry, { source }) {
        if (!Array.isArray(this)) distinctMembers += 1;
        return typeof entry === 'number' && source !== undefined && String(entry) !== source
          ? rawJSON(source)
          : entry;
      },
    );
    return distinctMembers === members ? { kind: 'read', ...span, value } : { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  }
};

export const jsonPartsIn = (text: string): readonly JsonPart[] => {
  const parts: JsonPart[] = [];
  let end = 0;
  for (;;) {
    PART_START_PATTERN.lastIndex = end;
    const start = PART_START_PATTERN.exec(text)?.index;
    if (start === undefined) return parts;
    let depth = 0;
    let deepest = 0;
    let members = 0;
    PART_MARK_PATTERN.lastIndex = start;
    do {
      const mark = PART_MARK_PATTERN.exec(text)?.[0];
      if (mark === undefined) return parts;
      if (mark === '[' || mark === '{') depth += 1;
      else if (mark === ']' || mark === '}') depth -= 1;
      else if (mark === ':') members += 1;
      deepest = Math.max(deepest, depth);
    } while (depth > 0);
    end = PART_MARK_PATTERN.lastIndex;
    if (deepest > DEEPEST_PART) continue;
    const part = readPart(text, { start, end }, members);
    if (part.kind === 'read') parts.push(part);
  }
};
