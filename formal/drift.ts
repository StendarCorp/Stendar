#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((part: unknown) => typeof part === 'string');
}

const tableKeeps = ['every', 'boundaries'] as const;
const walkKeeps = ['covering-walks', 'interrupted-walk'] as const;
export type WalkKeep = (typeof walkKeeps)[number];
export type TableKeep = (typeof tableKeeps)[number];

interface CommittedReplay {
  readonly configuration: string;
  readonly cases: string;
  readonly test: string;
}

export interface WalkReplay extends CommittedReplay {
  readonly keep: WalkKeep;
}

export interface TableReplay extends CommittedReplay {
  readonly keep: TableKeep;
  readonly counterexamples: readonly string[];
}

export type Replay = WalkReplay | TableReplay;

export interface Retirement {
  readonly configuration: string;
  readonly reason: string;
  readonly replacedBy?: string;
}

export interface ModelRegistration {
  readonly model: string;
  readonly paths: readonly string[];
  readonly configurations: readonly string[];
  readonly violations: Readonly<Record<string, string>>;
  readonly replays: readonly Replay[];
  readonly retired: readonly Retirement[];
}

const configurationName = /^[a-z0-9][a-z0-9-]*$/u;

const read = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, name) : undefined;

export const isTable = (replay: Replay): replay is TableReplay =>
  tableKeeps.some((keep) => keep === replay.keep);

export const replayConfiguration = (replay: Replay): string =>
  `formal/${isTable(replay) ? 'configs' : 'conformance'}/${replay.configuration}.cfg`;

function decodeReplay(value: unknown, model: string): Replay {
  const configuration = read(value, 'configuration');
  const cases = read(value, 'cases');
  const test = read(value, 'test');
  const counterexamples = read(value, 'counterexamples') ?? [];
  if (
    typeof configuration !== 'string' ||
    !configurationName.test(configuration) ||
    typeof cases !== 'string' ||
    typeof test !== 'string' ||
    !/^(?:[\w-][\w.-]*\/)+[\w-][\w.-]*\.test\.ts$/u.test(test) ||
    !strings(counterexamples)
  )
    throw new Error('Invalid replay registration for ' + model);
  const committed = { configuration, cases, test };
  const table = tableKeeps.find((keep) => keep === read(value, 'keep'));
  if (table !== undefined && /^formal\/conformance\/[a-z0-9-]+\.jsonl$/u.test(cases))
    return { ...committed, keep: table, counterexamples };
  const walk = walkKeeps.find((keep) => keep === read(value, 'keep'));
  if (
    walk !== undefined &&
    counterexamples.length === 0 &&
    /^formal\/conformance\/[a-z0-9-]+\.json$/u.test(cases)
  )
    return { ...committed, keep: walk };
  throw new Error(`Invalid cases to keep for the replay ${configuration} of ${model}`);
}

function decodeRetirement(value: unknown, model: string): Retirement {
  const configuration = read(value, 'configuration');
  const reason = read(value, 'reason');
  const replacedBy = read(value, 'replacedBy');
  if (
    typeof configuration !== 'string' ||
    !configurationName.test(configuration) ||
    typeof reason !== 'string' ||
    !/\S/u.test(reason) ||
    (replacedBy !== undefined && typeof replacedBy !== 'string')
  )
    throw new Error('Invalid retired configuration for ' + model);
  return { configuration, reason, ...(replacedBy === undefined ? {} : { replacedBy }) };
}

function requireConsistentReplays({
  model,
  configurations,
  violations,
  replays,
  retired,
}: ModelRegistration) {
  if (new Set(replays.map(({ configuration }) => configuration)).size < replays.length)
    throw new Error(`${model} lists two replays of one configuration`);
  const tables = replays.filter(isTable);
  const held = new Set(tables.flatMap(({ counterexamples }) => counterexamples));
  for (const { configuration, counterexamples } of tables) {
    if (!configurations.includes(configuration) || Object.hasOwn(violations, configuration))
      throw new Error(`The replay ${configuration} names no passing configuration of ${model}`);
    for (const name of counterexamples)
      if (!Object.hasOwn(violations, name))
        throw new Error(`The replay ${configuration} names no counterexample ${name} of ${model}`);
  }
  if (tables.length > 0)
    for (const name of Object.keys(violations))
      if (!held.has(name)) throw new Error('No replay holds the counterexample of ' + name);
  const live = new Set([...configurations, ...replays.map(({ configuration }) => configuration)]);
  const successors = new Map(retired.map((entry) => [entry.configuration, entry.replacedBy]));
  for (const { configuration } of retired) {
    if (live.has(configuration))
      throw new Error(`The retired configuration ${configuration} is registered again`);
    const passed = new Set<string>();
    let next: string | undefined = configuration;
    while (next !== undefined && !live.has(next)) {
      if (passed.has(next) || !successors.has(next))
        throw new Error(`${next} replaces ${configuration} but ${model} does not register it`);
      passed.add(next);
      next = successors.get(next);
    }
  }
}

export function decodeModelRegistry(source: string): ModelRegistration[] {
  const entries: unknown = JSON.parse(source);
  if (!Array.isArray(entries)) throw new Error('Expected an array of formal model registrations');
  const models = new Set<string>();
  const registered = new Set<string>();
  const committed = new Set<string>();
  const registrations = entries.map((entry: unknown): ModelRegistration => {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      !('model' in entry) ||
      typeof entry.model !== 'string' ||
      !/^formal\/[A-Za-z][A-Za-z0-9_]*\.tla$/u.test(entry.model) ||
      !('paths' in entry) ||
      !strings(entry.paths) ||
      !('configurations' in entry) ||
      !strings(entry.configurations) ||
      !entry.configurations.every((name) => configurationName.test(name))
    )
      throw new Error('Invalid formal model registration');
    for (const name of entry.configurations) {
      if (registered.has(name)) throw new Error('Duplicate model configuration: ' + name);
      registered.add(name);
    }
    const expected = 'violations' in entry ? entry.violations : {};
    if (expected === null || typeof expected !== 'object' || Array.isArray(expected))
      throw new Error('Expected a map of reproduced violations');
    const violations: Record<string, string> = {};
    for (const [name, property] of Object.entries(expected)) {
      if (
        !entry.configurations.includes(name) ||
        !name.startsWith('repro-') ||
        typeof property !== 'string' ||
        !/^[A-Za-z][A-Za-z0-9_]*$/u.test(property)
      )
        throw new Error('Invalid expected violation for ' + name);
      violations[name] = property;
    }
    for (const name of entry.configurations)
      if (name.startsWith('repro-') && !Object.hasOwn(violations, name))
        throw new Error('Missing expected violation for ' + name);
    const { model, paths, configurations } = entry;
    if (models.has(model)) throw new Error('Duplicate formal model registration: ' + model);
    models.add(model);
    const replays = read(entry, 'replays');
    if (!Array.isArray(replays))
      throw new Error(
        `List the replays of ${model}, or [] when nothing replays it against the code`,
      );
    const retired = read(entry, 'retired') ?? [];
    if (!Array.isArray(retired)) throw new Error('Expected a list of retired configurations');
    const registration = {
      model,
      paths,
      configurations,
      violations,
      replays: replays.map((replay: unknown) => decodeReplay(replay, model)),
      retired: retired.map((retirement: unknown) => decodeRetirement(retirement, model)),
    };
    for (const { cases } of registration.replays) {
      if (committed.has(cases)) throw new Error('Two replays keep their cases in ' + cases);
      committed.add(cases);
    }
    requireConsistentReplays(registration);
    return registration;
  });
  const gone = new Set<string>();
  for (const { configuration } of registrations.flatMap(({ retired }) => retired)) {
    if (gone.has(configuration) || registered.has(configuration))
      throw new Error(`The retired configuration ${configuration} is registered again`);
    gone.add(configuration);
  }
  return registrations;
}

export const MODELS = decodeModelRegistry(
  readFileSync(new URL('models.json', import.meta.url), 'utf8'),
);

export const touchedModels = (
  changed: readonly string[],
  registry: readonly ModelRegistration[] = MODELS,
): readonly ModelRegistration[] =>
  changed.some((path) => path.startsWith('formal/'))
    ? registry
    : registry.filter(({ paths }) => paths.some((path) => changed.includes(path)));

export const MODELLED_PATHS: readonly string[] = MODELS.flatMap((entry) => entry.paths);

export const MODEL_PATHS: readonly string[] = MODELS.map((entry) => entry.model);

const TRAILER = /^Model-Unchanged:\s*\S/mu;

const git = (args: readonly string[]): string => execFileSync('git', args, { encoding: 'utf8' });

export const driftProblem = ({
  changedPaths,
  commitMessages,
}: {
  readonly changedPaths: readonly string[];
  readonly commitMessages: readonly string[];
}): string | null => {
  if (commitMessages.some((message) => TRAILER.test(message))) return null;
  const stale = MODELS.flatMap(({ model, paths }) => {
    const modelled = changedPaths.filter((path) =>
      paths.some((modelledPath) => modelledPath === path),
    );
    return modelled.length === 0 || changedPaths.includes(model) ? [] : [{ model, modelled }];
  });
  if (stale.length === 0) return null;
  return [
    ...stale.flatMap(({ model, modelled }) => [
      `This change touches modelled code but not ${model}:`,
      ...modelled.map((path) => `  ${path}`),
    ]),
    `Update the model in the same change, or add a "Model-Unchanged: <reason>"`,
    `trailer to a commit when the model still describes the code.`,
  ].join('\n');
};

const main = () => {
  const [base, head] = process.argv.slice(2);
  if (base === undefined || head === undefined) {
    throw new Error('usage: node formal/drift.ts <base> <head>');
  }
  const missing = [...MODELLED_PATHS, ...MODEL_PATHS].filter((path) => !existsSync(path));
  if (missing.length > 0) {
    console.error(`formal/drift.ts names files that no longer exist: ${missing.join(', ')}`);
    process.exitCode = 1;
    return;
  }
  const changedPaths = git(['diff', '--name-only', `${base}...${head}`])
    .split('\n')
    .filter((path) => path.length > 0);
  const commitMessages = git(['log', '--format=%B%x00', `${base}..${head}`])
    .split('\0')
    .map((message) => message.trim())
    .filter((message) => message.length > 0);
  const problem = driftProblem({ changedPaths, commitMessages });
  if (problem !== null) {
    console.error(problem);
    process.exitCode = 1;
    return;
  }
  console.log('model drift check passed');
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
