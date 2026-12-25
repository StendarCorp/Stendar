import {
  isTable,
  type ModelRegistration,
  type Replay,
  type Retirement,
} from '../../formal/drift.ts';

type Settings = ReadonlyMap<string, readonly string[]>;

const headers: ReadonlyMap<string, string> = new Map([
  ['ACTION_CONSTRAINT', 'ACTION_CONSTRAINT'],
  ['ACTION_CONSTRAINTS', 'ACTION_CONSTRAINT'],
  ['ALIAS', 'ALIAS'],
  ['CHECK_DEADLOCK', 'CHECK_DEADLOCK'],
  ['CONSTANT', 'CONSTANT'],
  ['CONSTANTS', 'CONSTANT'],
  ['CONSTRAINT', 'CONSTRAINT'],
  ['CONSTRAINTS', 'CONSTRAINT'],
  ['INIT', 'INIT'],
  ['INVARIANT', 'INVARIANT'],
  ['INVARIANTS', 'INVARIANT'],
  ['NEXT', 'NEXT'],
  ['POSTCONDITION', 'POSTCONDITION'],
  ['PROPERTIES', 'PROPERTY'],
  ['PROPERTY', 'PROPERTY'],
  ['SPECIFICATION', 'SPECIFICATION'],
  ['SYMMETRY', 'SYMMETRY'],
  ['TYPE', 'TYPE'],
  ['TYPE_CONSTRAINT', 'TYPE_CONSTRAINT'],
  ['VIEW', 'VIEW'],
]);

const rules = new Set(['INVARIANT', 'PROPERTY']);
const lists = new Set([...rules, 'CONSTRAINT', 'ACTION_CONSTRAINT']);

const isName = (token: string) => /^[A-Za-z_]\w*$/u.test(token);

function tokensOf(source: string): readonly string[] {
  const parts = source.matchAll(
    /([ \t\r\n]+)|([A-Za-z_]\w*|-?\d+(?!\w)|"[\w ./-]*"|<-|[={},])|([^])/gu,
  );
  return [...parts].flatMap(([, space, token, other]) => {
    if (other !== undefined)
      throw new Error(`holds ${JSON.stringify(other)}, which no setting needs`);
    return space === undefined && token !== undefined ? [token] : [];
  });
}

function requireValue(name: string, value: readonly string[]) {
  let depth = 0;
  const closes = value.findIndex((token) => {
    if (token === '{') depth += 1;
    if (token === '}') depth -= 1;
    return depth <= 0;
  });
  if (depth !== 0 || closes !== value.length - 1 || value[0] === ',')
    throw new Error(`gives ${name} no single value`);
}

function constantsOf(body: readonly string[]): readonly (readonly [string, string])[] {
  const starts = body.flatMap((token, index) =>
    isName(token) && ['=', '<-'].includes(body[index + 1] ?? '') ? [index] : [],
  );
  if (body.length > 0 && starts[0] !== 0) throw new Error('starts a constant without a name');
  return starts.map((start, position) => {
    const [name = '', sign = '', ...value] = body.slice(start, starts[position + 1]);
    requireValue(name, value);
    return [`CONSTANT ${name}`, `${sign} ${value.join(' ')}`];
  });
}

function settingsOf(source: string): Settings {
  const tokens = tokensOf(source);
  const starts = tokens.flatMap((token, index) => (headers.has(token) ? [index] : []));
  if (tokens.length > 0 && starts[0] !== 0) throw new Error('starts without a heading');
  const settings = new Map<string, readonly string[]>();
  const add = (name: string, value: string) =>
    settings.set(name, [...(settings.get(name) ?? []), value]);
  for (const [position, start] of starts.entries()) {
    const kind = headers.get(tokens[start] ?? '') ?? '';
    const body = tokens.slice(start + 1, starts[position + 1]);
    if (kind === 'CONSTANT') for (const [name, value] of constantsOf(body)) add(name, value);
    else if (!body.every(isName)) throw new Error(`gives ${kind} something other than names`);
    else if (lists.has(kind)) for (const name of body) add(kind, name);
    else add(kind, body.join(' '));
  }
  return settings;
}

const readSettings = (path: string, source: string): Settings => {
  try {
    return settingsOf(source);
  } catch (error) {
    throw new Error(`${path} ${error instanceof Error ? error.message : 'cannot be read'}`, {
      cause: error,
    });
  }
};

function lostSetting(before: Settings, after: Settings): string | undefined {
  for (const [name, values] of before) {
    const now = after.get(name) ?? [];
    if (lists.has(name)) {
      const gone = values.find((value) => !now.includes(value));
      if (gone !== undefined) return `${name} ${gone}`;
    } else if (now.join('\n') !== values.join('\n')) return `${name} ${values.join(' ')}`;
  }
  return undefined;
}

function declaredConstants(specification: string): ReadonlySet<string> {
  const code = specification.replaceAll(/\\\*.*|\(\*[^]*?\*\)/gu, ' ');
  const lines = code.matchAll(/\bCONSTANTS?\s+(\w+(?:\s*,\s*\w+)*)/gu);
  return new Set([...lines].flatMap(([, names = '']) => names.split(/\s*,\s*/u)));
}

export interface SettingFile {
  readonly path: string;
  readonly before: string | undefined;
  readonly after: string;
  readonly specification: string;
}

export function requireKeptSettings({ path, before, after, specification }: SettingFile) {
  const now = readSettings(path, after);
  if (before === undefined) return;
  const was = readSettings(path, before);
  const instead = 'register a new configuration and retire this one instead';
  const lost = lostSetting(was, now);
  if (lost !== undefined) throw new Error(`${path} no longer sets ${lost}; ${instead}`);
  const declared = declaredConstants(specification);
  for (const [name, values] of now) {
    if (rules.has(name)) continue;
    const known = was.get(name);
    const constant = /^CONSTANT (.*)$/u.exec(name)?.[1];
    if (known === undefined && constant !== undefined) {
      if (declared.has(constant)) continue;
      throw new Error(`${path} replaces ${constant}, which the model defines; ${instead}`);
    }
    const added = values.find((value) => known?.includes(value) !== true);
    if (added !== undefined)
      throw new Error(`${path} adds ${name} ${added}, which can hide a broken rule; ${instead}`);
  }
}

const sameRetirement = (left: Retirement, right: Retirement | undefined) =>
  left.reason === right?.reason && left.replacedBy === right.replacedBy;

function requireKeptReplay(replay: Replay, landing: ModelRegistration) {
  const kept = landing.replays.find(({ configuration }) => configuration === replay.configuration);
  const name = `the replay ${replay.configuration} of ${landing.model}`;
  if (kept === undefined) throw new Error('Removed ' + name);
  if (kept.cases !== replay.cases) throw new Error(`Moved the cases of ${name}`);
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

export function requireProtectedModels(
  protectedModels: readonly ModelRegistration[],
  landingModels: readonly ModelRegistration[],
): readonly NewRetirement[] {
  const owners = new Map(
    protectedModels.flatMap(({ model, configurations }) =>
      configurations.map((name) => [name, model] as const),
    ),
  );
  for (const { model, configurations } of landingModels)
    for (const name of configurations)
      if ((owners.get(name) ?? model) !== model)
        throw new Error(`Conflicting specification for model configuration ${name}`);
  return protectedModels.flatMap((before) => {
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
    const known = new Set(before.retired.map(({ configuration }) => configuration));
    return landing.retired
      .filter(({ configuration }) => !known.has(configuration))
      .map((entry) => ({
        model,
        ...entry,
        losesReplay:
          before.replays.some(({ configuration }) => configuration === entry.configuration) &&
          !landing.replays.some(({ configuration }) => configuration === entry.replacedBy),
      }));
  });
}
