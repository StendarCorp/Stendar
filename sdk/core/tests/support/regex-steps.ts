const nativeExec = RegExp.prototype.exec;

const nativeMatches = (pattern: RegExp, text: string): boolean =>
  nativeExec.call(pattern, text) !== null;

class UnmodelledPattern extends Error {
  override readonly name = 'UnmodelledPattern';
}

type PatternNode =
  | { readonly kind: 'character'; readonly atom: number }
  | { readonly kind: 'reference'; readonly group: number }
  | { readonly kind: 'sequence'; readonly items: readonly PatternNode[] }
  | { readonly kind: 'choice'; readonly options: readonly PatternNode[] }
  | { readonly kind: 'group'; readonly index: number | undefined; readonly body: PatternNode }
  | {
      readonly kind: 'repeat';
      readonly body: PatternNode;
      readonly min: number;
      readonly max: number;
      readonly greedy: boolean;
      readonly firstGroup: number;
      readonly groupCount: number;
    }
  | { readonly kind: 'assertion'; readonly assertion: Assertion }
  | {
      readonly kind: 'look';
      readonly behind: boolean;
      readonly negated: boolean;
      readonly body: PatternNode;
    };

const ASSERTIONS = ['start', 'end', 'boundary', 'notBoundary'] as const;
type Assertion = (typeof ASSERTIONS)[number];

const LOOKAROUNDS = [
  { lead: '(?=', behind: false, negated: false },
  { lead: '(?!', behind: false, negated: true },
  { lead: '(?<=', behind: true, negated: false },
  { lead: '(?<!', behind: true, negated: true },
] as const;

const QUANTIFIER = /^(?:\*|\+|\?|\{(\d+)(?:(,)(\d*))?\})/u;
const DIGITS = /^\d+/u;
const HEX_FOUR = /^[0-9A-Fa-f]{4}$/u;
const HEX_TWO = /^[0-9A-Fa-f]{2}$/u;
const CONTROL_LETTER = /^[A-Za-z]$/u;
const LONE_BRACE_QUANTIFIER = /^\{\d+(?:,\d*)?\}/u;

interface PatternAtom {
  readonly text: string;
  readonly inEitherCase: boolean;
}

interface ParsedPattern {
  readonly tree: PatternNode;
  readonly atoms: readonly PatternAtom[];
  readonly groups: number;
}

const parsePattern = (source: string, unicode: boolean): ParsedPattern => {
  let at = 0;
  let groups = 0;
  let inEitherCase = false;
  const atoms: PatternAtom[] = [];
  const atom = (text: string): PatternNode => ({
    kind: 'character',
    atom: atoms.push({ text, inEitherCase }) - 1,
  });
  const ahead = (text: string): boolean => source.startsWith(text, at);
  const escapeEnd = (start: number): number => {
    const next = source[start + 1];
    if (next === undefined) throw new UnmodelledPattern(`trailing backslash in ${source}`);
    if (unicode && (next === 'p' || next === 'P' || (next === 'u' && source[start + 2] === '{'))) {
      const close = source.indexOf('}', start);
      if (close === -1) throw new UnmodelledPattern(`unclosed escape in ${source}`);
      return close + 1;
    }
    if (next === 'u' && HEX_FOUR.test(source.slice(start + 2, start + 6))) return start + 6;
    if (next === 'x' && HEX_TWO.test(source.slice(start + 2, start + 4))) return start + 4;
    if (next === 'c' && CONTROL_LETTER.test(source[start + 2] ?? '')) return start + 3;
    return start + 2;
  };
  const choice = (): PatternNode => {
    const options = [sequence()];
    while (ahead('|')) {
      at += 1;
      options.push(sequence());
    }
    const [only] = options;
    return options.length === 1 && only !== undefined ? only : { kind: 'choice', options };
  };
  const closeGroup = (): void => {
    if (!ahead(')')) throw new UnmodelledPattern(`unclosed group in ${source}`);
    at += 1;
  };
  const sequence = (): PatternNode => {
    const items: PatternNode[] = [];
    while (at < source.length && !ahead('|') && !ahead(')')) items.push(term());
    return { kind: 'sequence', items };
  };
  const characterClass = (): PatternNode => {
    const start = at;
    at += 1;
    if (ahead('^')) at += 1;
    if (!unicode && ahead(']')) at += 1;
    while (at < source.length && !ahead(']')) at = ahead('\\') ? escapeEnd(at) : at + 1;
    if (!ahead(']')) throw new UnmodelledPattern(`unclosed class in ${source}`);
    at += 1;
    return atom(source.slice(start, at));
  };
  const escape = (): PatternNode => {
    const next = source[at + 1] ?? '';
    if (next === 'k') throw new UnmodelledPattern(`named backreference in ${source}`);
    if (next >= '1' && next <= '9') {
      if (inEitherCase) throw new UnmodelledPattern(`backreference in either case in ${source}`);
      const digits = DIGITS.exec(source.slice(at + 1))?.[0] ?? next;
      at += 1 + digits.length;
      return { kind: 'reference', group: Number(digits) };
    }
    const end = escapeEnd(at);
    const node = atom(source.slice(at, end));
    at = end;
    return node;
  };
  const group = (): PatternNode => {
    let index: number | undefined;
    const outerCase = inEitherCase;
    if (ahead('(?:')) at += 3;
    else if (ahead('(?i:')) {
      at += 4;
      inEitherCase = true;
    } else if (ahead('(?<')) {
      const close = source.indexOf('>', at);
      if (close === -1) throw new UnmodelledPattern(`unclosed group name in ${source}`);
      at = close + 1;
      groups += 1;
      index = groups;
    } else if (ahead('(?')) throw new UnmodelledPattern(`group modifier in ${source}`);
    else {
      at += 1;
      groups += 1;
      index = groups;
    }
    const body = choice();
    closeGroup();
    inEitherCase = outerCase;
    return { kind: 'group', index, body };
  };
  const literal = (): PatternNode => {
    const character = source[at] ?? '';
    const quantifierLike =
      '*+?'.includes(character) ||
      (character === '{' && (unicode || LONE_BRACE_QUANTIFIER.test(source.slice(at)))) ||
      (unicode && (character === '}' || character === ']'));
    if (quantifierLike) throw new UnmodelledPattern(`nothing to repeat in ${source}`);
    const point = source.codePointAt(at) ?? 0;
    const width = unicode && point > 0xffff ? 2 : 1;
    const node = atom(source.slice(at, at + width));
    at += width;
    return node;
  };
  const term = (): PatternNode => {
    if (ahead('^')) {
      at += 1;
      return { kind: 'assertion', assertion: 'start' };
    }
    if (ahead('$')) {
      at += 1;
      return { kind: 'assertion', assertion: 'end' };
    }
    if (ahead('\\b') || ahead('\\B')) {
      const assertion = ahead('\\b') ? 'boundary' : 'notBoundary';
      at += 2;
      return { kind: 'assertion', assertion };
    }
    for (const { lead, behind, negated } of LOOKAROUNDS) {
      if (!ahead(lead)) continue;
      at += lead.length;
      const body = choice();
      closeGroup();
      if (QUANTIFIER.test(source.slice(at))) {
        throw new UnmodelledPattern(`repeated lookaround in ${source}`);
      }
      return { kind: 'look', behind, negated, body };
    }
    const groupsBefore = groups;
    let body: PatternNode;
    if (ahead('(')) body = group();
    else if (ahead('[')) body = characterClass();
    else if (ahead('\\')) body = escape();
    else body = literal();
    const quantifier = QUANTIFIER.exec(source.slice(at));
    if (quantifier === null) return body;
    at += quantifier[0].length;
    const [text, low, comma, high] = quantifier;
    let min = 0;
    let max = Number.POSITIVE_INFINITY;
    if (text === '+') min = 1;
    else if (text === '?') max = 1;
    else if (low !== undefined) {
      min = Number(low);
      if (comma === undefined) max = min;
      else if (high !== undefined && high !== '') max = Number(high);
    }
    const greedy = !ahead('?');
    if (!greedy) at += 1;
    return {
      kind: 'repeat',
      body,
      min,
      max,
      greedy,
      firstGroup: groupsBefore + 1,
      groupCount: groups - groupsBefore,
    };
  };
  const tree = choice();
  if (at !== source.length)
    throw new UnmodelledPattern(`unparsed ${source.slice(at)} in ${source}`);
  return { tree, atoms, groups };
};

const OPERATIONS = {
  character: 0,
  characterBack: 1,
  branch: 2,
  jump: 3,
  save: 4,
  assert: 5,
  look: 6,
  accept: 7,
  mark: 8,
  progress: 9,
  clear: 10,
  reference: 11,
  referenceBack: 12,
} as const;

const ASCII_LIMIT = 128;

class CharacterSet {
  readonly #pattern: RegExp;
  readonly #ascii = new Uint8Array(ASCII_LIMIT);
  readonly #others = new Map<number, boolean>();

  constructor(source: string, flags: string) {
    this.#pattern = new RegExp(`^(?:${source})$`, flags);
    for (let point = 0; point < ASCII_LIMIT; point += 1) {
      this.#ascii[point] = nativeMatches(this.#pattern, String.fromCodePoint(point)) ? 1 : 0;
    }
  }

  has(point: number): boolean {
    if (point < ASCII_LIMIT) return this.#ascii[point] === 1;
    let found = this.#others.get(point);
    if (found === undefined) {
      found = nativeMatches(this.#pattern, String.fromCodePoint(point));
      this.#others.set(point, found);
    }
    return found;
  }
}

class CaseFold {
  readonly #flags: string;
  readonly #unicode: boolean;
  readonly #known = new Map<number, boolean>();

  constructor(flags: string) {
    this.#unicode = flags.includes('u');
    this.#flags = flags;
  }

  same(left: number, right: number): boolean {
    if (left === right) return true;
    if (!this.#flags.includes('i')) return false;
    const key = left * 0x110000 + right;
    let found = this.#known.get(key);
    if (found === undefined) {
      const escaped = this.#unicode
        ? `\\u{${left.toString(16)}}`
        : `\\u${left.toString(16).padStart(4, '0')}`;
      found = nativeMatches(new RegExp(`^${escaped}$`, this.#flags), String.fromCodePoint(right));
      this.#known.set(key, found);
    }
    return found;
  }
}

export interface MatcherModel {
  readonly operations: Int32Array;
  readonly firsts: Int32Array;
  readonly seconds: Int32Array;
  readonly thirds: Int32Array;
  readonly characters: readonly CharacterSet[];
  readonly groups: number;
  readonly registers: number;
  readonly unicode: boolean;
  readonly multiline: boolean;
  readonly anchored: boolean;
  readonly word: CharacterSet;
  readonly fold: CaseFold;
}

const startsAnchored = (node: PatternNode): boolean => {
  switch (node.kind) {
    case 'assertion':
      return node.assertion === 'start';
    case 'sequence': {
      const [first] = node.items;
      return first !== undefined && startsAnchored(first);
    }
    case 'choice':
      return node.options.every(startsAnchored);
    case 'group':
      return startsAnchored(node.body);
    case 'character':
    case 'reference':
    case 'repeat':
    case 'look':
      return false;
  }
};

const MODELLED_FLAGS = /^[gimsuy]*$/u;

export const modelPattern = (source: string, flags: string): MatcherModel => {
  if (!MODELLED_FLAGS.test(flags)) throw new UnmodelledPattern(`flags ${flags} on ${source}`);
  const unicode = flags.includes('u');
  const { tree, atoms, groups } = parsePattern(source, unicode);
  const characterFlags = [...flags].filter((flag) => 'isu'.includes(flag)).join('');
  const caseFlags = [...flags].filter((flag) => 'iu'.includes(flag)).join('');
  const program: [number, number, number, number][] = [];
  const emit = (operation: number, first = 0, second = 0, third = 0): number =>
    program.push([operation, first, second, third]) - 1;
  const patch = (at: number, first: number, second: number): void => {
    const instruction = program[at];
    if (instruction === undefined) throw new UnmodelledPattern(`lost instruction in ${source}`);
    instruction[1] = first;
    instruction[2] = second;
  };
  const lookBodies: { node: PatternNode; at: number; backward: boolean }[] = [];
  let registers = 0;
  const generate = (node: PatternNode, backward: boolean): void => {
    switch (node.kind) {
      case 'character':
        emit(backward ? OPERATIONS.characterBack : OPERATIONS.character, node.atom);
        return;
      case 'reference':
        emit(backward ? OPERATIONS.referenceBack : OPERATIONS.reference, node.group);
        return;
      case 'sequence':
        for (const item of backward ? node.items.toReversed() : node.items)
          generate(item, backward);
        return;
      case 'choice': {
        const exits: number[] = [];
        node.options.forEach((option, index) => {
          if (index === node.options.length - 1) {
            generate(option, backward);
            return;
          }
          const branch = emit(OPERATIONS.branch);
          generate(option, backward);
          exits.push(emit(OPERATIONS.jump));
          patch(branch, branch + 1, program.length);
        });
        for (const exit of exits) patch(exit, program.length, 0);
        return;
      }
      case 'group':
        if (node.index === undefined) {
          generate(node.body, backward);
          return;
        }
        emit(OPERATIONS.save, node.index * 2 + (backward ? 1 : 0));
        generate(node.body, backward);
        emit(OPERATIONS.save, node.index * 2 + (backward ? 0 : 1));
        return;
      case 'assertion':
        emit(OPERATIONS.assert, ASSERTIONS.indexOf(node.assertion));
        return;
      case 'look':
        lookBodies.push({
          node: node.body,
          at: emit(OPERATIONS.look, 0, node.behind ? 1 : 0, node.negated ? 1 : 0),
          backward: node.behind,
        });
        return;
      case 'repeat': {
        const once = (): void => {
          if (node.groupCount > 0) {
            emit(OPERATIONS.clear, node.firstGroup * 2, (node.firstGroup + node.groupCount) * 2);
          }
          generate(node.body, backward);
        };
        for (let copy = 0; copy < node.min; copy += 1) once();
        if (node.max === Number.POSITIVE_INFINITY) {
          const register = registers;
          registers += 1;
          const loop = emit(OPERATIONS.branch);
          emit(OPERATIONS.mark, register);
          once();
          emit(OPERATIONS.progress, register);
          emit(OPERATIONS.jump, loop);
          const exit = program.length;
          patch(loop, node.greedy ? loop + 1 : exit, node.greedy ? exit : loop + 1);
          return;
        }
        const branches: number[] = [];
        for (let copy = node.min; copy < node.max; copy += 1) {
          branches.push(emit(OPERATIONS.branch));
          once();
        }
        const exit = program.length;
        for (const branch of branches) {
          patch(branch, node.greedy ? branch + 1 : exit, node.greedy ? exit : branch + 1);
        }
        return;
      }
    }
  };
  generate(tree, false);
  emit(OPERATIONS.accept);
  for (let next = lookBodies.shift(); next !== undefined; next = lookBodies.shift()) {
    const instruction = program[next.at];
    if (instruction === undefined) throw new UnmodelledPattern(`lost lookaround in ${source}`);
    instruction[1] = program.length;
    generate(next.node, next.backward);
    emit(OPERATIONS.accept);
  }
  const column = (index: number): Int32Array =>
    Int32Array.from(program, (instruction) => instruction[index] ?? 0);
  return {
    operations: column(0),
    firsts: column(1),
    seconds: column(2),
    thirds: column(3),
    characters: atoms.map(
      ({ text, inEitherCase }) =>
        new CharacterSet(
          text,
          inEitherCase && !characterFlags.includes('i') ? `${characterFlags}i` : characterFlags,
        ),
    ),
    groups,
    registers,
    unicode,
    multiline: flags.includes('m'),
    anchored: !flags.includes('m') && startsAnchored(tree),
    word: new CharacterSet(String.raw`\w`, caseFlags),
    fold: new CaseFold(caseFlags),
  };
};

const LINE_TERMINATORS: ReadonlySet<number> = new Set([0x0a, 0x0d, 0x2028, 0x2029]);

class BacktrackStack {
  #entries = new Int32Array(3 * 1024);
  #top = 0;

  get size(): number {
    return this.#top;
  }

  push(kind: number, first: number, second: number): void {
    if (this.#top + 3 > this.#entries.length) {
      const grown = new Int32Array(this.#entries.length * 2);
      grown.set(this.#entries);
      this.#entries = grown;
    }
    this.#entries[this.#top] = kind;
    this.#entries[this.#top + 1] = first;
    this.#entries[this.#top + 2] = second;
    this.#top += 3;
  }

  kind = 0;
  first = 0;
  second = 0;

  pop(): void {
    this.#top -= 3;
    this.kind = this.#entries[this.#top] ?? 0;
    this.first = this.#entries[this.#top + 1] ?? 0;
    this.second = this.#entries[this.#top + 2] ?? 0;
  }

  truncate(size: number): void {
    this.#top = size;
  }
}

const BACKTRACK_BRANCH = 0;
const BACKTRACK_SLOT = 1;
const BACKTRACK_REGISTER = 2;

export interface MatcherRun {
  readonly steps: number;
  readonly match: readonly (string | undefined)[] | undefined;
  readonly index: number;
}

const NO_MATCH = -1;

const stack = new BacktrackStack();

export const runMatcher = (
  model: MatcherModel,
  input: string,
  from: number,
  sticky: boolean,
): MatcherRun => {
  const { operations, firsts, seconds, thirds, characters, unicode, multiline, word, fold } = model;
  const slots = new Int32Array((model.groups + 1) * 2);
  const registers = new Int32Array(model.registers);
  stack.truncate(0);
  const { length } = input;
  let steps = 0;
  const widthAhead = (position: number): number => {
    if (position >= length) return 0;
    const unit = input.charCodeAt(position);
    if (unicode && unit >= 0xd800 && unit <= 0xdbff && position + 1 < length) {
      const low = input.charCodeAt(position + 1);
      if (low >= 0xdc00 && low <= 0xdfff) return 2;
    }
    return 1;
  };
  const widthBehind = (position: number): number => {
    if (position <= 0) return 0;
    const unit = input.charCodeAt(position - 1);
    if (unicode && unit >= 0xdc00 && unit <= 0xdfff && position >= 2) {
      const high = input.charCodeAt(position - 2);
      if (high >= 0xd800 && high <= 0xdbff) return 2;
    }
    return 1;
  };
  const pointAt = (position: number, width: number): number =>
    width === 2 ? (input.codePointAt(position) ?? 0) : input.charCodeAt(position);
  const isWord = (position: number): boolean =>
    position >= 0 && position < length && word.has(input.charCodeAt(position));
  const holds = (index: number, position: number): boolean => {
    const assertion: Assertion | undefined = ASSERTIONS[index];
    switch (assertion) {
      case 'start':
        return (
          position === 0 || (multiline && LINE_TERMINATORS.has(input.charCodeAt(position - 1)))
        );
      case 'end':
        return (
          position === length || (multiline && LINE_TERMINATORS.has(input.charCodeAt(position)))
        );
      case 'boundary':
        return isWord(position - 1) !== isWord(position);
      case 'notBoundary':
        return isWord(position - 1) === isWord(position);
      case undefined:
        throw new UnmodelledPattern(`unknown assertion ${index}`);
    }
  };
  const run = (entry: number, start: number): number => {
    const base = stack.size;
    let at = entry;
    let position = start;
    for (;;) {
      steps += 1;
      const first = firsts[at] ?? 0;
      let failed = false;
      switch (operations[at]) {
        case OPERATIONS.character: {
          const width = widthAhead(position);
          const member = characters[first];
          if (width === 0 || member === undefined || !member.has(pointAt(position, width))) {
            failed = true;
          } else {
            position += width;
            at += 1;
          }
          break;
        }
        case OPERATIONS.characterBack: {
          const width = widthBehind(position);
          const member = characters[first];
          if (width === 0 || member === undefined) failed = true;
          else if (!member.has(pointAt(position - width, width))) failed = true;
          else {
            position -= width;
            at += 1;
          }
          break;
        }
        case OPERATIONS.branch:
          stack.push(BACKTRACK_BRANCH, seconds[at] ?? 0, position);
          at = first;
          break;
        case OPERATIONS.jump:
          at = first;
          break;
        case OPERATIONS.save:
          stack.push(BACKTRACK_SLOT, first, slots[first] ?? NO_MATCH);
          slots[first] = position;
          at += 1;
          break;
        case OPERATIONS.clear:
          for (let slot = first; slot < (seconds[at] ?? 0); slot += 1) {
            const previous = slots[slot] ?? NO_MATCH;
            if (previous === NO_MATCH) continue;
            stack.push(BACKTRACK_SLOT, slot, previous);
            slots[slot] = NO_MATCH;
          }
          at += 1;
          break;
        case OPERATIONS.mark:
          stack.push(BACKTRACK_REGISTER, first, registers[first] ?? NO_MATCH);
          registers[first] = position;
          at += 1;
          break;
        case OPERATIONS.progress:
          if (registers[first] === position) failed = true;
          else at += 1;
          break;
        case OPERATIONS.assert:
          if (holds(first, position)) at += 1;
          else failed = true;
          break;
        case OPERATIONS.look: {
          const negated = thirds[at] === 1;
          const before = slots.slice();
          const found = run(first, position) !== NO_MATCH;
          if (found === negated) {
            slots.set(before);
            failed = true;
            break;
          }
          if (negated) slots.set(before);
          else {
            for (let slot = 0; slot < slots.length; slot += 1) {
              const previous = before[slot] ?? NO_MATCH;
              if (slots[slot] !== previous) stack.push(BACKTRACK_SLOT, slot, previous);
            }
          }
          at += 1;
          break;
        }
        case OPERATIONS.accept:
          stack.truncate(base);
          return position;
        case OPERATIONS.reference:
        case OPERATIONS.referenceBack: {
          const begin = slots[first * 2] ?? NO_MATCH;
          const end = slots[first * 2 + 1] ?? NO_MATCH;
          const size = begin === NO_MATCH || end === NO_MATCH ? 0 : end - begin;
          const backward = operations[at] === OPERATIONS.referenceBack;
          const compared = backward ? position - size : position;
          if (compared < 0 || compared + size > length) {
            failed = true;
            break;
          }
          for (let offset = 0; offset < size && !failed; offset += 1) {
            steps += 1;
            failed = !fold.same(
              input.charCodeAt(begin + offset),
              input.charCodeAt(compared + offset),
            );
          }
          if (!failed) {
            position = backward ? compared : compared + size;
            at += 1;
          }
          break;
        }
        case undefined:
        default:
          throw new UnmodelledPattern(`unknown operation ${operations[at]}`);
      }
      if (!failed) continue;
      let resumed = false;
      while (!resumed) {
        if (stack.size <= base) return NO_MATCH;
        steps += 1;
        stack.pop();
        const { kind, first: saved, second: value } = stack;
        if (kind === BACKTRACK_BRANCH) {
          at = saved;
          position = value;
          resumed = true;
        } else if (kind === BACKTRACK_SLOT) slots[saved] = value;
        else registers[saved] = value;
      }
    }
  };
  if (model.anchored && from > 0) return { steps: 1, match: undefined, index: NO_MATCH };
  for (let start = from; start <= length; start += Math.max(1, unicode ? widthAhead(start) : 1)) {
    slots.fill(NO_MATCH);
    registers.fill(NO_MATCH);
    const end = run(0, start);
    if (end !== NO_MATCH) {
      slots[0] = start;
      slots[1] = end;
      const match = Array.from({ length: model.groups + 1 }, (_, group) => {
        const begin = slots[group * 2] ?? NO_MATCH;
        const finish = slots[group * 2 + 1] ?? NO_MATCH;
        return begin === NO_MATCH || finish === NO_MATCH ? undefined : input.slice(begin, finish);
      });
      return { steps, match, index: start };
    }
    if (sticky || model.anchored) break;
  }
  return { steps, match: undefined, index: NO_MATCH };
};
