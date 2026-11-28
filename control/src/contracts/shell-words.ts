export type CommandWords = readonly [string, ...string[]];

export interface Placeholder {
  readonly kind: 'placeholder';
  readonly name: string;
}

export type AdvisedWords = readonly [string, ...(string | Placeholder)[]];

export type SplitCommand =
  | { readonly kind: 'words'; readonly words: CommandWords }
  | { readonly kind: 'unsupported'; readonly at: number };

interface ScannedWord {
  readonly text: string;
  readonly lead: string;
  readonly quoted: boolean;
}

const blanks: ReadonlySet<string> = new Set([' ', '\t']);

const posixPlainWord = /^[A-Za-z0-9_./:=@%+,-]+$/u;
const posixPlainCharacter = /^[A-Za-z0-9_./:=@%+,-]$/u;
const posixName = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const posixReservedWords: ReadonlySet<string> = new Set([
  'case',
  'coproc',
  'do',
  'done',
  'elif',
  'else',
  'esac',
  'fi',
  'for',
  'function',
  'if',
  'in',
  'select',
  'then',
  'time',
  'until',
  'while',
]);
const posixDoubleQuoteEscapes: ReadonlySet<string> = new Set(['$', '`', '"', '\\']);
const posixDoubleQuoteExpansions: ReadonlySet<string> = new Set(['$', '`', '!']);

const posixQuoted = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

const posixSpecialProgram = (word: string): boolean =>
  word.includes('=') || posixReservedWords.has(word);

export const posixWord = (word: string): string =>
  posixPlainWord.test(word) ? word : posixQuoted(word);

export const posixCommand = ([program, ...args]: CommandWords): string => {
  if (program.startsWith('%')) {
    throw new RangeError('a POSIX shell runs a program whose name starts with % as a job');
  }
  return [
    posixSpecialProgram(program) ? posixQuoted(program) : posixWord(program),
    ...args.map(posixWord),
  ].join(' ');
};

const placeholderName = /^[a-z]+(?: [a-z]+)*$/u;

export const placeholder = (name: string): Placeholder => {
  if (!placeholderName.test(name)) {
    throw new RangeError('a placeholder name is lowercase words separated by single spaces');
  }
  return { kind: 'placeholder', name };
};

export const posixAdvice = ([program, ...args]: AdvisedWords): string =>
  [
    posixCommand([program]),
    ...args.map((word) => (typeof word === 'string' ? posixWord(word) : `<${word.name}>`)),
  ].join(' ');

const posixPlainProgram = ({ text, lead, quoted }: ScannedWord): boolean => {
  if (!quoted && posixReservedWords.has(text)) return false;
  if (lead.startsWith('%')) return false;
  const equals = lead.indexOf('=');
  return equals === -1 || !posixName.test(lead.slice(0, equals));
};

const appended = (word: ScannedWord | undefined, part: string, unquoted: boolean): ScannedWord => {
  const current = word ?? { text: '', lead: '', quoted: false };
  return {
    text: current.text + part,
    lead: unquoted && !current.quoted ? current.lead + part : current.lead,
    quoted: current.quoted || !unquoted,
  };
};

const commandWords = (words: readonly ScannedWord[]): CommandWords | undefined => {
  const [program, ...args] = words;
  return program === undefined ? undefined : [program.text, ...args.map((word) => word.text)];
};

export const posixWords = (line: string): SplitCommand => {
  const characters = [...line];
  const words: ScannedWord[] = [];
  let word: ScannedWord | undefined;
  let index = 0;
  const unsupported = (): SplitCommand => ({ kind: 'unsupported', at: index });
  while (index < characters.length) {
    const character = characters[index] ?? '';
    if (blanks.has(character)) {
      if (word !== undefined) words.push(word);
      word = undefined;
      index += 1;
    } else if (character === "'") {
      const close = characters.indexOf("'", index + 1);
      if (close === -1) return unsupported();
      word = appended(word, characters.slice(index + 1, close).join(''), false);
      index = close + 1;
    } else if (character === '"') {
      let quoted = '';
      index += 1;
      while (characters[index] !== '"') {
        const inner = characters[index];
        if (inner === undefined || posixDoubleQuoteExpansions.has(inner)) return unsupported();
        const escaped = characters[index + 1];
        if (inner === '\\' && escaped === '\n') return unsupported();
        if (inner === '\\' && escaped !== undefined && posixDoubleQuoteEscapes.has(escaped)) {
          quoted += escaped;
          index += 2;
        } else {
          quoted += inner;
          index += 1;
        }
      }
      word = appended(word, quoted, false);
      index += 1;
    } else if (character === '\\') {
      const escaped = characters[index + 1];
      if (escaped === undefined || escaped === '\n') return unsupported();
      word = appended(word, escaped, false);
      index += 2;
    } else if (posixPlainCharacter.test(character)) {
      word = appended(word, character, true);
      index += 1;
    } else {
      return unsupported();
    }
  }
  if (word !== undefined) words.push(word);
  const command = commandWords(words);
  if (command === undefined || words[0] === undefined || !posixPlainProgram(words[0])) {
    return { kind: 'unsupported', at: 0 };
  }
  return { kind: 'words', words: command };
};

const powerShellPlainWord = /^(?:[A-Za-z_][A-Za-z0-9_./\\-]*|--?[A-Za-z][A-Za-z0-9-]*)$/u;
const powerShellQuotes: ReadonlySet<string> = new Set(["'", '‘', '’', '‚', '‛']);
const powerShellQuote = /['‘’‚‛]/gu;
const powerShellKeywords: ReadonlySet<string> = new Set([
  'begin',
  'break',
  'catch',
  'class',
  'clean',
  'configuration',
  'continue',
  'data',
  'define',
  'do',
  'dynamicparam',
  'else',
  'elseif',
  'end',
  'enum',
  'exit',
  'filter',
  'finally',
  'for',
  'foreach',
  'from',
  'function',
  'hidden',
  'if',
  'in',
  'inlinescript',
  'parallel',
  'param',
  'process',
  'return',
  'sequence',
  'static',
  'switch',
  'throw',
  'trap',
  'try',
  'until',
  'using',
  'var',
  'while',
  'workflow',
]);

const powerShellQuoted = (word: string): string =>
  `'${word.replaceAll(powerShellQuote, (quote) => `${quote}${quote}`)}'`;

const powerShellPlainProgram = (word: string): boolean =>
  powerShellPlainWord.test(word) && !powerShellKeywords.has(word.toLowerCase());

export const powerShellWord = (word: string): string =>
  powerShellPlainWord.test(word) ? word : powerShellQuoted(word);

export const powerShellCommand = ([program, ...args]: CommandWords): string =>
  [
    powerShellPlainProgram(program) ? program : `& ${powerShellQuoted(program)}`,
    ...args.map(powerShellWord),
  ].join(' ');

export const powerShellWords = (line: string): SplitCommand => {
  const characters = [...line];
  const words: string[] = [];
  let index = 0;
  let invoked = false;
  const unsupported = (): SplitCommand => ({ kind: 'unsupported', at: index });
  const skipBlanks = (): void => {
    while (blanks.has(characters[index] ?? '')) index += 1;
  };
  skipBlanks();
  if (characters[index] === '&' && blanks.has(characters[index + 1] ?? '')) {
    invoked = true;
    index += 1;
    skipBlanks();
  }
  while (index < characters.length) {
    const first = characters[index] ?? '';
    if (powerShellQuotes.has(first)) {
      if (words.length === 0 && !invoked) return unsupported();
      let quoted = '';
      index += 1;
      while (true) {
        const character = characters[index];
        if (character === undefined) return unsupported();
        const next = characters[index + 1];
        if (powerShellQuotes.has(character) && next === character) {
          quoted += character;
          index += 2;
        } else if (powerShellQuotes.has(character)) {
          if (next !== undefined && powerShellQuotes.has(next)) return unsupported();
          index += 1;
          break;
        } else {
          quoted += character;
          index += 1;
        }
      }
      words.push(quoted);
    } else {
      const start = index;
      while (index < characters.length && !blanks.has(characters[index] ?? '')) index += 1;
      const bare = characters.slice(start, index).join('');
      if (!powerShellPlainWord.test(bare)) return { kind: 'unsupported', at: start };
      if (words.length === 0 && !invoked && !powerShellPlainProgram(bare)) {
        return { kind: 'unsupported', at: start };
      }
      words.push(bare);
    }
    if (index < characters.length && !blanks.has(characters[index] ?? '')) return unsupported();
    skipBlanks();
  }
  const [program, ...args] = words;
  return program === undefined ? unsupported() : { kind: 'words', words: [program, ...args] };
};
