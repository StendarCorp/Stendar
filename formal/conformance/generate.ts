#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedBetween, problemWith, relevantSpecifications, runTlc, sourceOf } from '../check.ts';
import {
  isTable,
  MODELS,
  replayConfiguration,
  type Replay,
  type TableReplay,
  type WalkKeep,
} from '../drift.ts';
import { pnpmEnvironment } from '../environment.ts';
import { readIfPresent, scratchFolder } from '../files.ts';
import { readSetting } from '../settings.ts';
import { cachedJar } from '../tools.ts';

const repository = fileURLToPath(new URL('../../', import.meta.url));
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
    if (/^-?\d+$/u.test(word)) return Number(word);
    return word;
  };
  const identifier = (): string => {
    skip();
    const match = /^(?:-\d+|[A-Za-z0-9_]+)/u.exec(text.slice(at));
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
  specification: string,
  metadir: string,
  traces: string,
  config: string,
  walks: string,
): Promise<void> => {
  const run = await runTlc(jar, specification, [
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
  const problem = problemWith({ kind: 'simulation' }, run);
  if (problem !== null) throw new Error(`${problem}:\n${run.output}`);
};

const eachSimulatedTrace = async (
  jar: string,
  specification: string,
  config: string,
  walks: string,
  visit: (states: TraceState[]) => void,
): Promise<void> => {
  const scratch = await scratchFolder('stendar-traces-');
  try {
    await simulate(jar, specification, join(scratch, 'meta'), join(scratch, 'tr'), config, walks);
    const files = (await readdir(scratch)).filter((name) => name.startsWith('tr_')).sort();
    for (const name of files) visit(parseTrace(await readFile(join(scratch, name), 'utf8')));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

const coveringWalks = async (
  jar: string,
  specification: string,
  config: string,
): Promise<Walk[]> => {
  const seen = new Set<string>();
  const walks: Walk[] = [];
  await eachSimulatedTrace(jar, specification, config, WALKS, (states) => {
    if (!replayable(states)) return;
    const walk = simplify(states);
    const key = JSON.stringify(walk);
    if (seen.has(key)) return;
    seen.add(key);
    walks.push(walk);
  });
  if (walks.length === 0) throw new Error(`no simulated walk of ${specification} can be replayed`);
  return chooseCovering(walks);
};

const interruptedWalk = async (
  jar: string,
  specification: string,
  config: string,
): Promise<InterruptedEntry[]> => {
  const best: { shortest?: { readonly walk: InterruptedEntry[]; readonly key: string } } = {};
  await eachSimulatedTrace(jar, specification, config, INTERRUPTED_WALKS, (states) => {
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

const walkValue: Record<
  WalkKeep,
  (jar: string, specification: string, config: string) => Promise<object>
> = {
  'covering-walks': async (...source) => ({ seed: SEED, walks: await coveringWalks(...source) }),
  'interrupted-walk': async (...source) => ({ seed: SEED, walk: await interruptedWalk(...source) }),
};

export type Facts = Readonly<Record<string, string>>;

export interface Case {
  readonly given: Facts;
  readonly expect: Facts;
}

export const textOf = (facts: Facts): string =>
  JSON.stringify(Object.entries(facts).toSorted(([left], [right]) => (left < right ? -1 : 1)));

const CASE = '"CASE ';

interface Source {
  readonly specification: string;
  readonly violations: Readonly<Record<string, string>>;
}

const configPath = (name: string) => join(repository, `formal/configs/${name}.cfg`);

const flat = (value: TlaValue | undefined, side: string): Facts => {
  if (typeof value !== 'object' || isList(value)) throw new Error(`a case has no ${side} record`);
  const entries = Object.entries(value).map(([name, part]) => {
    const text = typeof part === 'object' ? '' : String(part);
    if (!/^[\w./-]+$/u.test(text)) throw new Error(`the fact ${name} of a case is not one word`);
    return [name, text] as const;
  });
  return Object.fromEntries(entries.toSorted(([left], [right]) => (left < right ? -1 : 1)));
};

const parseCase = (line: string): Case => {
  const printed: unknown = JSON.parse(line);
  const value = parseTlcValue(String(printed).slice(CASE.length - 1));
  return {
    given: flat(field(value, 'given'), 'given'),
    expect: flat(field(value, 'expect'), 'expect'),
  };
};

const tableCases = async (
  jar: string,
  specification: string,
  configuration: string,
): Promise<readonly Case[]> => {
  const scratch = await scratchFolder('stendar-cases-');
  try {
    const setting = await readFile(configPath(configuration), 'utf8');
    const { named } = readSetting(`formal/configs/${configuration}.cfg`, setting);
    const hidden = ['VIEW', 'SYMMETRY'].find((heading) => named.has(heading));
    if (hidden !== undefined)
      throw new Error(
        `${configuration} folds states together with ${hidden}, so its cases would depend on the order TLC finds them in`,
      );
    const config = join(scratch, `${configuration}.cfg`);
    await writeFile(config, `INVARIANT EmitCase\n${setting}`);
    const printed = new Set<string>();
    const run = await runTlc(
      jar,
      specification,
      ['-workers', 'auto', '-deadlock', '-metadir', join(scratch, 'meta'), '-config', config],
      {
        take: (line) => {
          if (!line.startsWith(CASE)) return false;
          printed.add(line);
          return true;
        },
      },
    );
    const problem = problemWith({ kind: 'pass' }, run);
    if (problem !== null)
      throw new Error(`TLC did not end ${configuration} as registered, ${problem}:\n${run.output}`);
    if (printed.size === 0) throw new Error(`${configuration} reaches no state with a case`);
    return [...printed].map(parseCase);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

const END = '"END"';

const counterexampleCases = async (
  jar: string,
  specification: string,
  name: string,
  violated: string,
): Promise<readonly Case[]> => {
  const scratch = await scratchFolder('stendar-cases-');
  try {
    const printing = [
      '---- MODULE CounterexampleEnd ----',
      `EXTENDS ${basename(specification, '.tla')}, TLC`,
      `PrintEnd == ${violated} \\/ (PrintT("END") /\\ EmitCase)`,
      '====\n',
    ].join('\n');
    const setting = await readFile(configPath(name), 'utf8');
    readSetting(`formal/configs/${name}.cfg`, setting);
    const config = join(scratch, `${name}.cfg`);
    await writeFile(config, `INVARIANT PrintEnd\n${setting}`);
    let ended = false;
    const last: string[] = [];
    const run = await runTlc(
      jar,
      'CounterexampleEnd.tla',
      ['-workers', '1', '-deadlock', '-metadir', join(scratch, 'meta'), '-config', config],
      {
        sources: {
          [specification]: await sourceOf(specification),
          'CounterexampleEnd.tla': printing,
        },
        take: (line) => {
          if (line === END) ended = true;
          else if (ended && line.startsWith(CASE)) last.push(line);
          else return false;
          return true;
        },
      },
    );
    const problem = problemWith({ kind: 'violation', property: violated }, run);
    if (problem !== null)
      throw new Error(`TLC did not end ${name} as registered, ${problem}:\n${run.output}`);
    if (last.length === 0) throw new Error(`the counterexample of ${name} ends without a case`);
    return last.map(parseCase);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

const shown = ({ given, expect }: Case): string => JSON.stringify({ given, expect });

const answersOf = (cases: readonly Case[], source: string): ReadonlyMap<string, Case> => {
  const answers = new Map<string, Case>();
  const facts = Object.keys(cases[0]?.given ?? {}).join();
  for (const row of cases) {
    if (Object.keys(row.given).join() !== facts)
      throw new Error(`${source} holds cases with different facts: ${shown(row)}`);
    const known = answers.get(textOf(row.given));
    if (known !== undefined && textOf(known.expect) !== textOf(row.expect))
      throw new Error(`${source} gives two answers to ${JSON.stringify(row.given)}`);
    answers.set(textOf(row.given), row);
  }
  return answers;
};

const tableOf = async (
  jar: string,
  { specification, violations }: Source,
  { configuration, counterexamples }: TableReplay,
) => {
  const table = answersOf(await tableCases(jar, specification, configuration), configuration);
  const required = new Map<string, { readonly row: Case; readonly names: string[] }>();
  for (const name of counterexamples) {
    const broken = await counterexampleCases(jar, specification, name, violations[name] ?? '');
    const answers = broken.map(({ given, expect }) => {
      const sound = table.get(textOf(given));
      if (sound === undefined)
        throw new Error(`the counterexample of ${name} is no case of ${configuration}`);
      return { sound, wrong: textOf(sound.expect) !== textOf(expect) };
    });
    const sound = answers.find(({ wrong }) => wrong)?.sound;
    if (sound === undefined)
      throw new Error(`the counterexample of ${name} answers as ${configuration} does`);
    const names = required.get(textOf(sound.given))?.names ?? [];
    names.push(name);
    required.set(textOf(sound.given), { row: sound, names });
  }
  const rows = [...table.entries()].toSorted(([left], [right]) => (left < right ? -1 : 1));
  return { table, required, rows: rows.map(([, row]) => row) };
};

const readCases = (text: string): readonly Case[] =>
  text.split('\n').flatMap((line) => {
    if (line === '') return [];
    const row = JSON.parse(line) as TlaValue;
    return [
      { given: flat(field(row, 'given'), 'given'), expect: flat(field(row, 'expect'), 'expect') },
    ];
  });

const SHOWN_PROBLEMS = 5;

type Table = Awaited<ReturnType<typeof tableOf>>;

const fileOf = (rows: Iterable<Case>, required: Table['required']): string => {
  const lines = [...rows].map(({ given, expect }) => {
    const counterexamples = required.get(textOf(given))?.names.toSorted();
    return JSON.stringify({ given, expect, counterexamples });
  });
  return `${[...new Set(lines)].toSorted().join('\n')}\n`;
};

const neededBy = ({ keep }: TableReplay, { required, rows }: Table): readonly Case[] =>
  keep === 'every' ? rows : [...required.values()].map(({ row }) => row);

const tableProblems = (text: string, replay: TableReplay, model: Table): readonly string[] => {
  const committed = answersOf(readCases(text), replay.cases);
  const wrong = [...committed].filter(([given, row]) => {
    const answer = model.table.get(given);
    return answer === undefined || shown(answer) !== shown(row);
  });
  const missing = neededBy(replay, model).filter(({ given }) => !committed.has(textOf(given)));
  return [
    ...wrong.map(([, row]) => `the model does not give ${shown(row)}`),
    ...missing.map((row) => `missing ${shown(row)}`),
    ...(committed.size === 0
      ? [`the file holds no case; choose some of the ${model.rows.length}, one on each line`]
      : []),
    ...(text === fileOf(committed.values(), model.required)
      ? []
      : ['the file is not laid out the way this script writes it']),
  ];
};

const committedTable = async (
  jar: string,
  source: Source,
  replay: TableReplay,
  check: boolean,
): Promise<readonly string[]> => {
  const path = join(repository, replay.cases);
  const model = await tableOf(jar, source, replay);
  const committed = (await readIfPresent(path))?.toString('utf8') ?? '';
  const total = model.rows.length;
  if (check) {
    const problems = tableProblems(committed, replay, model);
    if (problems.length === 0)
      console.log(`${replay.cases}: ${readCases(committed).length} of ${total} cases, all current`);
    return problems;
  }
  const kept = new Map(neededBy(replay, model).map((row) => [textOf(row.given), row]));
  for (const row of readCases(committed)) {
    const given = textOf(row.given);
    const answer = model.table.get(given);
    if (answer === undefined) console.log(`${replay.cases} loses ${shown(row)}: no such case now`);
    else kept.set(given, answer);
  }
  const text = fileOf(kept.values(), model.required);
  const problems = tableProblems(text, replay, model);
  if (problems.length > 0) return problems;
  await writeFile(path, text);
  console.log(`wrote ${replay.cases}: ${kept.size} of ${total} cases`);
  return [];
};

const holdsValue = (text: string, value: object): boolean => {
  try {
    const parsed: unknown = JSON.parse(text);
    return JSON.stringify(parsed) === JSON.stringify(value);
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
};

const committedWalks = async (
  replay: Exclude<Replay, TableReplay>,
  value: object,
  check: boolean,
): Promise<readonly string[]> => {
  const path = join(repository, replay.cases);
  if (check) {
    const committed = await readIfPresent(path);
    if (committed === undefined) return ['the file does not exist'];
    return holdsValue(committed.toString('utf8'), value) ? [] : ['the walks differ from the model'];
  }
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  const formatted = spawnSync('corepack', ['pnpm', 'exec', 'oxfmt', path], {
    env: pnpmEnvironment(),
    stdio: 'inherit',
  });
  if (formatted.status !== 0) return ['the repository formatter failed'];
  console.log(`wrote ${replay.cases}`);
  return [];
};

const requestedSpecifications = (args: readonly string[]): ReadonlySet<string> | null => {
  const changed = args.indexOf('--if-changed');
  if (changed === -1) {
    const named = args.filter((arg) => arg !== '--check');
    return named.length === 0 ? null : new Set(named);
  }
  const [base, head] = args.slice(changed + 1);
  if (base === undefined || head === undefined) {
    throw new Error(
      'usage: node formal/conformance/generate.ts --check --if-changed <base> <head>',
    );
  }
  return relevantSpecifications(changedBetween(base, head));
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const requested = requestedSpecifications(args);
  const known = new Set(MODELS.map(({ model }) => basename(model)));
  const unknown = [...(requested ?? [])].filter((name) => !known.has(name));
  if (unknown.length > 0) throw new Error(`unknown model: ${unknown.join(', ')}`);
  const selected = MODELS.flatMap(({ model, violations, replays }) =>
    requested === null || requested.has(basename(model))
      ? replays.map((replay) => ({ specification: basename(model), violations, replay }))
      : [],
  );
  if (selected.length === 0) {
    console.log('the change touches no model with a replay and none of its code; nothing to check');
    return;
  }
  const jar = await cachedJar();
  for (const { specification, violations, replay } of selected) {
    const path = replayConfiguration(replay);
    readSetting(path, await readFile(join(repository, path), 'utf8'));
    const problems = isTable(replay)
      ? await committedTable(jar, { specification, violations }, replay, check)
      : await committedWalks(
          replay,
          await walkValue[replay.keep](jar, specification, join(repository, path)),
          check,
        );
    if (problems.length === 0) continue;
    process.exitCode = 1;
    console.error(
      check
        ? `${replay.cases} is out of date: run node formal/conformance/generate.ts ${specification}`
        : `${replay.cases} is not ready:`,
    );
    for (const problem of problems.slice(0, SHOWN_PROBLEMS)) console.error(`  ${problem}`);
    if (problems.length > SHOWN_PROBLEMS)
      console.error(`  and ${problems.length - SHOWN_PROBLEMS} more`);
  }
  if (check && process.exitCode !== 1) console.log('conformance cases are current');
};

if (import.meta.main) {
  await main();
}
