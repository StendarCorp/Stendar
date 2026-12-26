const lists: Readonly<Record<string, string>> = {
  ACTION_CONSTRAINT: 'ACTION_CONSTRAINT',
  ACTION_CONSTRAINTS: 'ACTION_CONSTRAINT',
  CONSTRAINT: 'CONSTRAINT',
  CONSTRAINTS: 'CONSTRAINT',
  INVARIANT: 'INVARIANT',
  INVARIANTS: 'INVARIANT',
  PROPERTIES: 'PROPERTY',
  PROPERTY: 'PROPERTY',
};
const singles = new Set(['INIT', 'NEXT', 'SPECIFICATION', 'SYMMETRY', 'VIEW']);
const unread = new Set(['ALIAS', 'CHECK_DEADLOCK', 'POSTCONDITION', 'TYPE', 'TYPE_CONSTRAINT']);
const constantHeadings = new Set(['CONSTANT', 'CONSTANTS']);
const isTruth = (token: string) => token === 'TRUE' || token === 'FALSE';

const isHeading = (token: string) =>
  Object.hasOwn(lists, token) || singles.has(token) || constantHeadings.has(token);
const isName = (token: string) =>
  /^[A-Za-z_]\w*$/u.test(token) && !isHeading(token) && !isTruth(token);
const isWord = (token: string) =>
  isName(token) || isTruth(token) || /^(?:-?\d+|"[^"]*")$/u.test(token);

export interface Setting {
  readonly constants: ReadonlyMap<string, string>;
  readonly named: ReadonlyMap<string, readonly string[]>;
}

function tokensOf(source: string): readonly string[] {
  const parts = source.matchAll(
    /([ \t\r\n]+)|([A-Za-z_]\w*|-?\d+(?!\w)|"[\w ./-]*"|[={},])|([^])/gu,
  );
  return [...parts].flatMap(([, space, token, other]) => {
    const useless = other ?? (token !== undefined && unread.has(token) ? token : undefined);
    if (useless !== undefined)
      throw new Error(`holds ${JSON.stringify(useless)}, which no setting needs`);
    return space === undefined && token !== undefined ? [token] : [];
  });
}

export function parseSetting(source: string): Setting {
  const tokens = tokensOf(source);
  const constants = new Map<string, string>();
  const named = new Map<string, readonly string[]>();
  let at = 0;
  const next = () => tokens[at] ?? '';
  const take = () => {
    at += 1;
    return tokens[at - 1] ?? '';
  };
  const valueOf = (name: string): string => {
    const token = take();
    if (isWord(token)) return token;
    if (token !== '{') throw new Error(`gives ${name} no value`);
    if (next() === '}') return token + take();
    const members = [valueOf(name)];
    while (next() === ',') {
      take();
      members.push(valueOf(name));
    }
    if (take() !== '}') throw new Error(`gives ${name} a set that doesn't close`);
    return `{${members.join(', ')}}`;
  };
  const constant = () => {
    const name = take();
    if (take() !== '=') throw new Error(`gives ${name} no value`);
    if (constants.has(name)) throw new Error(`gives ${name} two values`);
    constants.set(name, valueOf(name));
  };
  const entry = (kind: string) => {
    const known = named.get(kind) ?? [];
    const name = take();
    if (known.includes(name)) throw new Error(`names ${kind} ${name} twice`);
    if (known.length > 0 && singles.has(kind)) throw new Error(`names more than one ${kind}`);
    named.set(kind, [...known, name]);
  };
  if (tokens.length === 0) throw new Error('is empty');
  while (at < tokens.length) {
    const heading = take();
    if (!isHeading(heading))
      throw new Error(`holds ${JSON.stringify(heading)} where a heading belongs`);
    if (!isName(next())) throw new Error(`names nothing under ${heading}`);
    while (isName(next()))
      if (constantHeadings.has(heading)) constant();
      else entry(lists[heading] ?? heading);
  }
  if (!named.has('INVARIANT') && !named.has('PROPERTY'))
    throw new Error('names neither an INVARIANT nor a PROPERTY');
  return { constants, named };
}

export function readSetting(path: string, source: string): Setting {
  try {
    return parseSetting(source);
  } catch (error) {
    throw new Error(`${path} ${error instanceof Error ? error.message : 'cannot be read'}`, {
      cause: error,
    });
  }
}
