import { existsSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { modelPattern, runMatcher, type MatcherModel } from './regex-steps.ts';
import { METER_KINDS, type WorkMeasures } from './work-measures.ts';
import type { PathPlaceholder } from '../../src/logger.ts';

const reply = (message: WorkResponse | { readonly ready: true }): void => {
  if (process.send === undefined) {
    throw new Error('the work meter runs only as a child process with a message channel');
  }
  process.send(message);
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const { parentURL } = context;
    if (specifier.startsWith('.') && specifier.endsWith('.js') && parentURL?.endsWith('.ts')) {
      const source = new URL(`${specifier.slice(0, -'.js'.length)}.ts`, parentURL);
      if (existsSync(fileURLToPath(source))) return nextResolve(source.href, context);
    }
    return nextResolve(specifier, context);
  },
});

const sourceRoot = new URL('../../src/', import.meta.url).href;

let charging = false;
let builtins = 0;
let matching = false;
let matcherSteps = 0;

const { isArray } = Array;

const sizeOf = (value: unknown): number => {
  if (typeof value === 'string' || isArray(value)) return value.length;
  if (value instanceof Set || value instanceof Map) return value.size;
  return 0;
};

const clampedStart = (from: unknown, length: number): number =>
  Math.min(Math.max(Math.trunc(Number(from ?? 0)) || 0, 0), length);

type Charge = (receiver: unknown, args: readonly unknown[], result: unknown) => number;

const forwardScan: Charge = (receiver, args, result) => {
  const length = sizeOf(receiver);
  const start = clampedStart(args[1], length);
  return typeof result === 'number' && result >= 0
    ? result - start + sizeOf(args[0]) + 1
    : length - start + 1;
};

const backwardScan: Charge = (receiver, args, result) => {
  const length = sizeOf(receiver);
  const from = args[1] === undefined ? length : clampedStart(args[1], length);
  return typeof result === 'number' && result >= 0 ? from - result + sizeOf(args[0]) + 1 : from + 1;
};

const operands: Charge = (receiver, args, result) => {
  let size = 1 + sizeOf(receiver) + sizeOf(result);
  for (let index = 0; index < args.length; index += 1) size += sizeOf(args[index]);
  return size;
};

const wholeReceiver: Charge = (receiver) => 1 + sizeOf(receiver);

const prefix: Charge = (_receiver, args) => 1 + sizeOf(args[0]);

const CONSTANT_METHODS: ReadonlySet<PropertyKey> = new Set<PropertyKey>([
  'at',
  'charAt',
  'charCodeAt',
  'codePointAt',
  'slice',
  'substring',
  'substr',
  'push',
  'pop',
  'has',
  'get',
  'set',
  'add',
  'delete',
  'toString',
  'valueOf',
]);

const ITERATOR_METHODS: ReadonlySet<PropertyKey> = new Set<PropertyKey>([
  Symbol.iterator,
  'values',
  'keys',
  'entries',
]);

const EARLY_EXIT_METHODS: ReadonlySet<PropertyKey> = new Set<PropertyKey>([
  'some',
  'every',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
]);

const ruleFor = (key: PropertyKey): Charge => {
  if (ITERATOR_METHODS.has(key)) return wholeReceiver;
  if (key === 'indexOf') return forwardScan;
  if (key === 'lastIndexOf') return backwardScan;
  if (key === 'startsWith' || key === 'endsWith') return prefix;
  return operands;
};

class OverBudget extends Error {
  override readonly name = 'OverBudget';
}

let builtinBudget = Number.POSITIVE_INFINITY;
let matcherBudget = Number.POSITIVE_INFINITY;

const charge = (amount: number): void => {
  builtins += amount;
  if (builtins > builtinBudget) throw new OverBudget('native builtin work');
};

const stringIndexOf = String.prototype.indexOf;
const arrayIndexOf = Array.prototype.indexOf;

const meterBuiltins = (owner: object): void => {
  for (const key of Reflect.ownKeys(owner)) {
    if (key === 'constructor') continue;
    const descriptor = Reflect.getOwnPropertyDescriptor(owner, key);
    const original: unknown = descriptor?.value;
    if (descriptor === undefined || typeof original !== 'function' || CONSTANT_METHODS.has(key)) {
      continue;
    }
    const rule = ruleFor(key);
    const earlyExit = EARLY_EXIT_METHODS.has(key);
    const metered = function (this: unknown, ...args: unknown[]): unknown {
      if (!charging) return Reflect.apply(original, this, args);
      if (key === 'includes') {
        const finder = typeof this === 'string' ? stringIndexOf : arrayIndexOf;
        const found: unknown = Reflect.apply(finder, this, args);
        const result: unknown = Reflect.apply(original, this, args);
        charge(forwardScan(this, args, found));
        return result;
      }
      if (earlyExit && typeof args[0] === 'function') {
        const callback = args[0] as (...values: unknown[]) => unknown;
        let visited = 0;
        const counted = function (this: unknown, ...inner: unknown[]): unknown {
          visited += 1;
          return Reflect.apply(callback, this, inner);
        };
        const rest = args.length > 1 ? args[1] : undefined;
        const result: unknown = Reflect.apply(original, this, [counted, rest]);
        charge(visited + 1);
        return result;
      }
      const result: unknown = Reflect.apply(original, this, args);
      charge(rule(this, args, result));
      return result;
    };
    Reflect.defineProperty(owner, key, { ...descriptor, value: metered });
  }
};

for (const owner of [
  String.prototype,
  Array.prototype,
  Set.prototype,
  Map.prototype,
  Array,
  String,
]) {
  meterBuiltins(owner);
}

const nativeExec = RegExp.prototype.exec;
const models = new Map<string, MatcherModel>();

const modelFor = (pattern: RegExp): MatcherModel => {
  const key = `${pattern.flags}/${pattern.source}`;
  let model = models.get(key);
  if (model === undefined) {
    model = modelPattern(pattern.source, pattern.flags);
    models.set(key, model);
  }
  return model;
};

const sameMatch = (
  native: RegExpExecArray | null,
  modelled: ReturnType<typeof runMatcher>,
): boolean => {
  if (native === null || modelled.match === undefined) {
    return native === null && modelled.match === undefined;
  }
  return (
    native.index === modelled.index &&
    native.length === modelled.match.length &&
    modelled.match.every((group, index) => group === native[index])
  );
};

const meteredExec = function (this: RegExp, input: string): RegExpExecArray | null {
  const stepped = this.global || this.sticky;
  const from = stepped ? this.lastIndex : 0;
  const native: RegExpExecArray | null = Reflect.apply(nativeExec, this, [input]);
  if (!matching || (stepped && from > input.length)) return native;
  const resumeCharging = charging;
  matching = false;
  charging = false;
  try {
    const text = String(input);
    const modelled = runMatcher(modelFor(this), text, from, this.sticky);
    if (!sameMatch(native, modelled)) {
      throw new Error(
        `step model disagrees with the native matcher on /${this.source}/${this.flags}`,
      );
    }
    matcherSteps += modelled.steps;
    if (matcherSteps > matcherBudget) throw new OverBudget('regex matcher steps');
  } finally {
    matching = true;
    charging = resumeCharging;
  }
  return native;
};

Reflect.defineProperty(RegExp.prototype, 'exec', {
  ...Reflect.getOwnPropertyDescriptor(RegExp.prototype, 'exec'),
  value: meteredExec,
});

const kind = METER_KINDS.find((known) => known === process.argv[2]);
if (kind === undefined) throw new Error(`the work meter needs one of ${METER_KINDS.join(', ')}`);

const session = new Session();
if (kind === 'source') {
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.startPreciseCoverage', {
    callCount: true,
    detailed: true,
  });
}

const { sanitizeErrorText } = await import('../../src/errors.ts');
const { logRedactor } = await import('../../src/logger.ts');
const directories = process.argv[3];
const redact =
  directories === undefined
    ? sanitizeErrorText
    : logRedactor(JSON.parse(directories) as readonly PathPlaceholder[]).text;

interface CoveredRange {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly count: number;
}

const innermostWeighted = (ranges: readonly CoveredRange[]): number => {
  const ordered = ranges
    .map((range, order) => ({ range, order }))
    .toSorted(
      (left, right) =>
        left.range.startOffset - right.range.startOffset ||
        right.range.endOffset - left.range.endOffset ||
        left.order - right.order,
    );
  const open: { readonly range: CoveredRange; exclusive: number }[] = [];
  let weighted = 0;
  const close = (): void => {
    const done = open.pop();
    if (done !== undefined) weighted += done.range.count * done.exclusive;
  };
  for (const { range } of ordered) {
    while (open.length > 0 && (open.at(-1)?.range.endOffset ?? 0) <= range.startOffset) close();
    const parent = open.at(-1);
    const length = range.endOffset - range.startOffset;
    if (parent !== undefined) parent.exclusive -= length;
    open.push({ range, exclusive: length });
  }
  while (open.length > 0) close();
  return weighted;
};

const executedSource = async (): Promise<number> => {
  const { result } = await session.post('Profiler.takePreciseCoverage');
  let executed = 0;
  for (const script of result) {
    if (script.url.startsWith(sourceRoot)) {
      executed += innermostWeighted(script.functions.flatMap((fn) => fn.ranges));
    }
  }
  return executed;
};

export interface WorkRequest {
  readonly text: string;
  readonly budget: Partial<WorkMeasures>;
}

export type WorkResponse = { readonly measures: WorkMeasures } | { readonly failure: string };

const measureOnce = async ({ text, budget }: WorkRequest): Promise<WorkMeasures> => {
  if (kind === 'source') await executedSource();
  builtins = 0;
  matcherSteps = 0;
  builtinBudget = budget['native builtin work'] ?? Number.POSITIVE_INFINITY;
  matcherBudget = budget['regex matcher steps'] ?? Number.POSITIVE_INFINITY;
  matching = kind === 'matcher';
  charging = true;
  try {
    redact(text);
  } catch (error) {
    if (!(error instanceof OverBudget)) throw error;
  } finally {
    charging = false;
    matching = false;
  }
  return {
    'executed source': kind === 'source' ? await executedSource() : 0,
    'regex matcher steps': matcherSteps > matcherBudget ? Number.POSITIVE_INFINITY : matcherSteps,
    'native builtin work': builtins > builtinBudget ? Number.POSITIVE_INFINITY : builtins,
  };
};

process.on('message', (request: WorkRequest) => {
  measureOnce(request).then(
    (measures) => {
      reply({ measures });
    },
    (error: unknown) => {
      reply({
        failure: error instanceof Error ? error.message : String(error),
      });
    },
  );
});

reply({ ready: true });
