#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cachedJar, MONEY_SPECIFICATION, modelRelevant, runTlc } from '../check.ts';

const directory = dirname(fileURLToPath(import.meta.url));
const output = join(directory, 'traces.json');
const interruptedOutput = join(directory, 'interrupted.json');
const SEED = '20261123';
const WALKS = '6000';
const INTERRUPTED_WALKS = '100000';
const DEPTH = '24';
const KEEP = 24;

export type TlaValue = string | number | boolean | readonly TlaValue[] | TlaRecord;
export interface TlaRecord {
  readonly [key: string]: TlaValue;
}

type TraceState = Partial<Record<'step' | 'st' | 'rsv' | 'creq', TlaValue>>;

interface WalkEntry {
  readonly step: readonly TlaValue[];
  readonly state: TlaValue | undefined;
  readonly grant: TlaValue | undefined;
  readonly cancellation: TlaValue | undefined;
}

type Walk = readonly WalkEntry[];

interface InterruptedEntry {
  readonly step: readonly TlaValue[];
  readonly state: TlaValue | undefined;
  readonly budget: TlaValue | undefined;
}

const isList = (value: TlaValue | undefined): value is readonly TlaValue[] => Array.isArray(value);

const asList = (value: TlaValue | undefined): readonly TlaValue[] => {
  if (!isList(value)) throw new Error(`expected a sequence: ${JSON.stringify(value)}`);
  return value;
};

const tlaText = (value: TlaValue | undefined): string => {
  if (typeof value !== 'object') return String(value);
  if (isList(value)) return value.map(tlaText).join(',');
  return '[object Object]';
};

const field = (value: TlaValue | undefined, name: string): TlaValue | undefined => {
  if (value === undefined) throw new TypeError(`the trace state has no value to read ${name} from`);
  return typeof value === 'object' && !isList(value) ? value[name] : undefined;
};

export const parseTlcValue = (text: string): TlaValue => {
  let at = 0;
  const skip = () => {
    while (at < text.length && /\s/u.test(text.charAt(at))) at += 1;
  };
  const expect = (token: string): void => {
    skip();
    if (!text.startsWith(token, at))
      throw new Error(`expected ${token} at ${at}: ${text.slice(at, at + 40)}`);
    at += token.length;
  };
  const list = <Item>(close: string, item: () => Item): Item[] => {
    const items: Item[] = [];
    skip();
    if (text.startsWith(close, at)) {
      at += close.length;
      return items;
    }
    for (;;) {
      items.push(item());
      skip();
      if (text.startsWith(close, at)) {
        at += close.length;
        return items;
      }
      expect(',');
    }
  };
  const value = (): TlaValue => {
    skip();
    if (text.startsWith('<<', at)) {
      at += 2;
      return list('>>', value);
    }
    if (text.charAt(at) === '{') {
      at += 1;
      return { set: list('}', value) };
    }
    if (text.charAt(at) === '[') {
      at += 1;
      return Object.fromEntries(
        list(']', () => {
          const key = identifier();
          expect('|->');
          return [key, value()] as const;
        }),
      );
    }
    if (text.charAt(at) === '(') {
      at += 1;
      const entries: Record<string, TlaValue> = {};
      for (;;) {
        const key = value();
        expect(':>');
        entries[tlaText(key)] = value();
        skip();
        if (text.charAt(at) === ')') {
          at += 1;
          return entries;
        }
        expect('@@');
      }
    }
    if (text.charAt(at) === '"') {
      const end = text.indexOf('"', at + 1);
      const string = text.slice(at + 1, end);
      at = end + 1;
      return string;
    }
    const word = identifier();
    if (word === 'TRUE') return true;
    if (word === 'FALSE') return false;
    if (/^\d+$/u.test(word)) return Number(word);
    return word;
  };
  const identifier = (): string => {
    skip();
    const match = /^[A-Za-z0-9_]+/u.exec(text.slice(at));
    if (match === null) throw new Error(`expected a name at ${at}: ${text.slice(at, at + 40)}`);
    at += match[0].length;
    return match[0];
  };
  const result = value();
  skip();
  if (at !== text.length) throw new Error(`unread input: ${text.slice(at, at + 40)}`);
  return result;
};

export const parseTrace = (module: string): TraceState[] =>
  module
    .split(/^STATE_\d+ == *$/mu)
    .slice(1)
    .map((block) => {
      const state: TraceState = {};
      for (const conjunct of block.split(/^\/\\ /mu).slice(1)) {
        const equals = conjunct.indexOf(' = ');
        const name = conjunct.slice(0, equals).trim();
        const body = conjunct
          .slice(equals + 3)
          .replace(/\n=+\s*$/u, '')
          .trim();
        if (name === 'step' || name === 'st' || name === 'rsv' || name === 'creq') {
          state[name] = parseTlcValue(body);
        }
      }
      return state;
    });

const VENUE_STEPS_FOLDED_INTO_PORT_REPORTS = new Set<TlaValue | undefined>([
  'VenueLands',
  'VenueDrops',
  'VenueFills',
  'VenueCloses',
  'AcceptanceCloses',
]);

const WORKER_PASSES = [
  ['Start', 'Commit', 'Submit', 'SubmitReturns'],
  ['CancelAttempt', 'CancelReturns'],
];

const harnessCannotScript = (label: readonly TlaValue[]): boolean =>
  (label[0] === 'Lookup' &&
    isList(label[1]) &&
    label[1][0] === 'found' &&
    label[1][1] === 'uncertain') ||
  (label[0] === 'Start' && label[1] !== 'reserved') ||
  (label[0] === 'Commit' && label[1] !== 'committed');

export const replayable = (states: readonly TraceState[]): boolean => {
  const steps = states.slice(1).map((state) => asList(state.step).filter((part) => part !== 'a1'));
  if (steps.some(harnessCannotScript)) return false;
  const kernel = steps
    .map((step) => step[0])
    .filter((label) => !VENUE_STEPS_FOLDED_INTO_PORT_REPORTS.has(label));
  for (let index = 0; index < kernel.length; index += 1) {
    for (const group of WORKER_PASSES) {
      if (kernel[index] !== group[0]) continue;
      const run = kernel.slice(index, index + group.length);
      if (run.length < group.length) return false;
      if (run.some((label, offset) => label !== group[offset])) return false;
    }
  }
  return kernel.includes('Start') && kernel.length > 4;
};

const simplify = (states: readonly TraceState[]): Walk =>
  states.slice(1).map((state) => ({
    step: asList(state.step).filter((part) => part !== 'a1'),
    state: field(state.st, 'a1'),
    grant: field(field(state.rsv, 'a1'), 'grant'),
    cancellation: field(state.creq, 'a1'),
  }));

const exercisedSteps = (walk: Walk): Set<string> =>
  new Set(
    walk
      .filter((entry) => !VENUE_STEPS_FOLDED_INTO_PORT_REPORTS.has(entry.step[0]))
      .map(
        (entry) =>
          `${JSON.stringify(entry.step)} -> ${tlaText(entry.state)}/${tlaText(entry.cancellation)}`,
      ),
  );

export const chooseCovering = (walks: readonly Walk[]): Walk[] => {
  const candidates = walks
    .map((walk) => ({ walk, key: JSON.stringify(walk), features: exercisedSteps(walk) }))
    .sort((left, right) => left.key.length - right.key.length || left.key.localeCompare(right.key));
  const covered = new Set<string>();
  const chosen: Walk[] = [];
  while (chosen.length < KEEP) {
    let best: (typeof candidates)[number] | null = null;
    let gain = 0;
    for (const candidate of candidates) {
      const added = [...candidate.features].filter((feature) => !covered.has(feature)).length;
      if (added > gain) {
        best = candidate;
        gain = added;
      }
    }
    if (best === null) break;
    for (const feature of best.features) covered.add(feature);
    chosen.push(best.walk);
  }
  return chosen;
};

const label = (state: TraceState): string =>
  JSON.stringify(asList(state.step).filter((part) => part !== 'a1'));

const DECIDED = JSON.stringify(['Decide', 'approve', 'terminal']);
const SUBMITTED = JSON.stringify(['Submit']);
const RESTARTED = JSON.stringify(['Restart']);
const SETTLED = JSON.stringify(['Lookup', ['found', 'partially_succeeded']]);

const UNCONFIRMED = new Set([
  JSON.stringify(['Lookup', ['found', 'uncertain']]),
  JSON.stringify(['Lookup', ['not_found', 'open']]),
]);

export const interruptedPrefix = (states: readonly TraceState[]): TraceState[] | null => {
  const labels = states.slice(1).map(label);
  const submitted = labels.indexOf(SUBMITTED);
  const restarted = labels.indexOf(RESTARTED);
  const settled = labels.indexOf(SETTLED);
  if (!labels.slice(0, submitted).includes(DECIDED) || restarted < submitted) return null;
  if (labels.slice(submitted, restarted).some((step) => step.startsWith('["SubmitReturns"'))) {
    return null;
  }
  const lookups = labels.slice(restarted, settled).filter((step) => step.startsWith('["Lookup"'));
  if (
    settled < restarted ||
    lookups.length === 0 ||
    !lookups.every((step) => UNCONFIRMED.has(step))
  ) {
    return null;
  }
  const prefix = states.slice(0, settled + 2);
  const scriptable = prefix.slice(1).every((state) => {
    const step = asList(state.step).filter((part) => part !== 'a1');
    return UNCONFIRMED.has(JSON.stringify(step)) || !harnessCannotScript(step);
  });
  return scriptable ? prefix : null;
};

const simulate = async (
  jar: string,
  metadir: string,
  traces: string,
  config: string,
  walks: string,
): Promise<void> => {
  const { status, output } = await runTlc(jar, MONEY_SPECIFICATION, [
    '-workers',
    '1',
    '-deadlock',
    '-metadir',
    metadir,
    '-config',
    config,
    '-simulate',
    `file=${traces},num=${walks}`,
    '-depth',
    DEPTH,
    '-seed',
    SEED,
  ]);
  if (status !== 0) throw new Error(`TLC simulation failed:\n${output}`);
};

const eachSimulatedTrace = async (
  jar: string,
  config: string,
  walks: string,
  visit: (states: TraceState[]) => void,
): Promise<void> => {
  const scratch = await mkdtemp(join(tmpdir(), 'stendar-traces-'));
  try {
    await simulate(jar, join(scratch, 'meta'), join(scratch, 'tr'), config, walks);
    const files = (await readdir(scratch)).filter((name) => name.startsWith('tr_')).sort();
    for (const name of files) visit(parseTrace(await readFile(join(scratch, name), 'utf8')));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

export const generate = async (jar: string): Promise<Walk[]> => {
  const seen = new Set<string>();
  const walks: Walk[] = [];
  await eachSimulatedTrace(jar, join(directory, 'replay.cfg'), WALKS, (states) => {
    if (!replayable(states)) return;
    const walk = simplify(states);
    const key = JSON.stringify(walk);
    if (seen.has(key)) return;
    seen.add(key);
    walks.push(walk);
  });
  return chooseCovering(walks);
};

export const generateInterrupted = async (jar: string): Promise<InterruptedEntry[]> => {
  const best: { shortest?: { readonly walk: InterruptedEntry[]; readonly key: string } } = {};
  await eachSimulatedTrace(jar, join(directory, 'interrupted.cfg'), INTERRUPTED_WALKS, (states) => {
    const prefix = interruptedPrefix(states);
    if (prefix === null) return;
    const walk = prefix.slice(1).map((state) => ({
      step: asList(state.step).filter((part) => part !== 'a1'),
      state: field(state.st, 'a1'),
      budget: field(field(state.rsv, 'a1'), 'budget'),
    }));
    const key = JSON.stringify(walk);
    const { shortest } = best;
    if (
      shortest === undefined ||
      walk.length < shortest.walk.length ||
      (walk.length === shortest.walk.length && key.localeCompare(shortest.key) < 0)
    ) {
      best.shortest = { walk, key };
    }
  });
  const { shortest } = best;
  if (shortest === undefined) {
    throw new Error(
      'no simulated walk approves, submits, restarts with the submission outstanding, and settles after only unconfirmed lookups',
    );
  }
  return shortest.walk;
};

const main = async (): Promise<void> => {
  const changed = process.argv.indexOf('--if-changed');
  if (changed !== -1) {
    const [base, head] = process.argv.slice(changed + 1);
    if (base === undefined || head === undefined) {
      throw new Error(
        'usage: node formal/conformance/generate.ts --check --if-changed <base> <head>',
      );
    }
    if (!modelRelevant(base, head)) {
      console.log('the change touches neither the model nor modelled code; nothing to check');
      return;
    }
  }
  const jar = await cachedJar();
  const generated = [
    { path: output, value: { seed: SEED, walks: await generate(jar) } },
    { path: interruptedOutput, value: { seed: SEED, walk: await generateInterrupted(jar) } },
  ];
  if (process.argv.includes('--check')) {
    for (const { path, value } of generated) {
      const committed = await readFile(path, 'utf8')
        .then((text) => {
          const parsed: unknown = JSON.parse(text);
          return JSON.stringify(parsed);
        })
        .catch(() => '');
      if (committed !== JSON.stringify(value)) {
        console.error(`${path} is out of date: run node formal/conformance/generate.ts`);
        process.exitCode = 1;
      }
    }
    if (process.exitCode !== 1) console.log('conformance traces are current');
    return;
  }
  for (const { path, value } of generated) {
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
    const formatted = spawnSync('corepack', ['pnpm', 'exec', 'oxfmt', path], { stdio: 'inherit' });
    if (formatted.status !== 0) {
      console.error(`the repository formatter failed on ${path}`);
      process.exitCode = 1;
    }
    console.log(`wrote ${path}`);
  }
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
