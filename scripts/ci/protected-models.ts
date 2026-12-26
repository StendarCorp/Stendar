import type { Declarations } from '../../formal/declarations.ts';
import {
  isTable,
  settingNames,
  type ModelRegistration,
  type Replay,
  type Retirement,
} from '../../formal/drift.ts';
import { readSetting } from '../../formal/settings.ts';

const instead = 'register a new configuration and retire this one instead';
const rules = new Set(['INVARIANT', 'PROPERTY']);

export interface SettingFile {
  readonly path: string;
  readonly source: string;
  readonly model: Declarations;
}

export function requireDeclaredNames({ path, source, model }: SettingFile) {
  const { constants, named } = readSetting(path, source);
  for (const name of constants.keys())
    if (!model.constants.has(name))
      throw new Error(`${path} gives ${name} a value, but its model declares no such constant`);
  for (const [kind, entries] of named)
    for (const entry of entries)
      if (!model.operators.has(entry))
        throw new Error(
          `${path} names ${kind} ${entry}, but its model defines no such operator without parameters`,
        );
}

export function requireKeptSetting(before: SettingFile, { path, source }: SettingFile) {
  const was = readSetting(before.path, before.source);
  const now = readSetting(path, source);
  for (const [name, value] of was.constants)
    if (now.constants.get(name) !== value)
      throw new Error(`${path} no longer sets CONSTANT ${name} = ${value}; ${instead}`);
  for (const [kind, entries] of was.named)
    for (const entry of entries)
      if (now.named.get(kind)?.includes(entry) !== true)
        throw new Error(`${path} no longer sets ${kind} ${entry}; ${instead}`);
  for (const [kind, entries] of now.named)
    for (const entry of entries)
      if (!rules.has(kind) && was.named.get(kind)?.includes(entry) !== true)
        throw new Error(`${path} adds ${kind} ${entry}, which can hide a broken rule; ${instead}`);
  for (const name of now.constants.keys())
    if (!was.constants.has(name) && before.model.names.has(name))
      throw new Error(
        `${path} gives ${name} a value, but the model on main has that name already; ${instead}`,
      );
}

const sameRetirement = (left: Retirement, right: Retirement | undefined) =>
  left.reason === right?.reason && left.replacedBy === right.replacedBy;

function requireKeptReplay(replay: Replay, landing: ModelRegistration) {
  const kept = landing.replays.find(({ configuration }) => configuration === replay.configuration);
  const name = `the replay ${replay.configuration} of ${landing.model}`;
  if (kept === undefined) throw new Error('Removed ' + name);
  if (kept.cases !== replay.cases) throw new Error(`Moved the cases of ${name}`);
  if (kept.test !== replay.test) throw new Error(`Moved the test of ${name}`);
  if (kept.keep !== replay.keep && kept.keep !== 'every')
    throw new Error(`Keeps fewer cases for ${name}`);
  const held = isTable(kept) ? kept.counterexamples : [];
  for (const counterexample of isTable(replay) ? replay.counterexamples : [])
    if (
      !held.includes(counterexample) &&
      !landing.retired.some(({ configuration }) => configuration === counterexample)
    )
      throw new Error(`Removed the counterexample ${counterexample} from ${name}`);
}

export interface NewRetirement extends Retirement {
  readonly model: string;
  readonly losesReplay: boolean;
}

function newRetirements(
  before: ModelRegistration | undefined,
  landing: ModelRegistration,
): readonly NewRetirement[] {
  const { model } = landing;
  const known = new Set(before?.retired.map(({ configuration }) => configuration));
  const existed = new Set(before === undefined ? [] : settingNames(before));
  const registered = new Set(settingNames(landing));
  return landing.retired.flatMap((entry) => {
    const { configuration, replacedBy } = entry;
    if (known.has(configuration)) return [];
    if (!existed.has(configuration))
      throw new Error(`Retires ${configuration}, which ${model} doesn't register on main`);
    if (replacedBy !== undefined && !registered.has(replacedBy))
      throw new Error(`${replacedBy} replaces ${configuration} but ${model} does not register it`);
    const replayed = (registration: ModelRegistration | undefined, name: string | undefined) =>
      registration?.replays.some((replay) => replay.configuration === name) === true;
    const losesReplay = replayed(before, configuration) && !replayed(landing, replacedBy);
    return [{ model, ...entry, losesReplay }];
  });
}

export function requireProtectedModels(
  protectedModels: readonly ModelRegistration[],
  landingModels: readonly ModelRegistration[],
): readonly NewRetirement[] {
  const owners = new Map(
    protectedModels.flatMap((entry) =>
      settingNames(entry).map((name) => [name, entry.model] as const),
    ),
  );
  for (const entry of landingModels)
    for (const name of settingNames(entry))
      if ((owners.get(name) ?? entry.model) !== entry.model)
        throw new Error(`Conflicting specification for model configuration ${name}`);
  for (const before of protectedModels) {
    const { model } = before;
    const landing = landingModels.find((candidate) => candidate.model === model);
    if (landing === undefined) throw new Error('Removed the registered model ' + model);
    const retired = new Map(landing.retired.map((entry) => [entry.configuration, entry]));
    for (const entry of before.retired)
      if (!sameRetirement(entry, retired.get(entry.configuration)))
        throw new Error(`Changed the retirement of ${entry.configuration} from ${model}`);
    for (const name of before.configurations) {
      if (retired.has(name)) continue;
      if (!landing.configurations.includes(name))
        throw new Error(`Removed the registered configuration ${name} of ${model}`);
      if (landing.violations[name] !== before.violations[name])
        throw new Error('Changed protected expectation for ' + name);
    }
    for (const replay of before.replays)
      if (!retired.has(replay.configuration)) requireKeptReplay(replay, landing);
  }
  return landingModels.flatMap((landing) =>
    newRetirements(
      protectedModels.find(({ model }) => model === landing.model),
      landing,
    ),
  );
}
