import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as Schema from 'effect/Schema';
import { declarationsOf } from '../../formal/declarations.ts';
import {
  decodeModelRegistry,
  replayConfiguration,
  touchedModels,
  type ModelRegistration,
} from '../../formal/drift.ts';
import { javaEnvironment } from '../../formal/environment.ts';
import { readSetting } from '../../formal/settings.ts';
import { cachedJar } from '../../formal/tools.ts';
import {
  coverageOf,
  requireDeclaredNames,
  requireKeptSetting,
  requireProtectedModels,
} from './protected-models.ts';
import { mergedTree, reviewGit, reviewGitText, reviewReader } from './review-git.ts';

const plan = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.Literal(2),
    base: Schema.String,
    head: Schema.String,
    models: Schema.Array(Schema.String),
    checks: Schema.Array(Schema.String),
  }),
);

const registryPath = 'formal/models.json';

const reader = reviewReader(process.cwd());
const blobs = new Map<string, Buffer>();

function requireBlob(tree: string, path: string) {
  const entry = reader.entries(tree).get(path);
  if (!entry) throw new Error('Missing regular model input: ' + path);
  const oid = /^100(?:644|755) blob ([a-f0-9]+)$/u.exec(entry)?.[1];
  if (!oid) throw new Error('Expected a regular model input: ' + path);
  const blob = blobs.get(oid) ?? reviewGit(process.cwd(), 'cat-file', 'blob', oid);
  blobs.set(oid, blob);
  return blob;
}

const registryOf = (tree: string) =>
  decodeModelRegistry(requireBlob(tree, registryPath).toString('utf8'));

const configPath = (name: string) => `formal/configs/${name}.cfg`;

const settingFiles = ({ configurations, replays }: ModelRegistration) =>
  new Map([
    ...configurations.map((name) => [name, configPath(name)] as const),
    ...replays.map((replay) => [replay.configuration, replayConfiguration(replay)] as const),
  ]);

const settingPaths = (registration: ModelRegistration) => [...settingFiles(registration).values()];

const filesUnder = (tree: string, path: string): readonly string[] =>
  reviewGitText(process.cwd(), 'ls-tree', '-rz', '--name-only', tree, '--', path)
    .split('\0')
    .filter(Boolean);

function requireRegisteredFiles(tree: string, registry: readonly ModelRegistration[]) {
  const registered = new Set(
    registry.flatMap(({ configurations }) => configurations.map(configPath)),
  );
  for (const path of filesUnder(tree, 'formal/configs'))
    if (path.endsWith('.cfg') && !registered.has(path))
      throw new Error(`Unregistered model configuration: ${JSON.stringify(path)}`);
}

let located: Promise<string> | undefined;
const toolJar = () => (located ??= cachedJar());

const textIn = (tree: string, path: string) => requireBlob(tree, path).toString('utf8');

const declaredIn = async (jar: string, tree: string, { model }: ModelRegistration) => {
  const module = basename(model, '.tla');
  try {
    return await declarationsOf(jar, module, { [module]: textIn(tree, model) });
  } catch (error) {
    throw new Error(`Cannot read what ${model} declares`, { cause: error });
  }
};

async function requireSoundSettings(
  trees: { readonly base: string; readonly landing: string },
  before: ModelRegistration | undefined,
  after: ModelRegistration,
) {
  for (const { test } of after.replays) requireBlob(trees.landing, test);
  const paths = settingPaths(after);
  for (const path of paths) readSetting(path, textIn(trees.landing, path));
  const protectedPaths = before === undefined ? [] : settingPaths(before);
  const same = (path: string) => textIn(trees.base, path) === textIn(trees.landing, path);
  if (paths.length === 0) return;
  const sameModel = before !== undefined && same(after.model);
  if (sameModel && paths.every((path) => protectedPaths.includes(path) && same(path))) return;
  const jar = await toolJar();
  const proposed = declaredIn(jar, trees.landing, after);
  const [model, modelBefore] = await Promise.all([
    proposed,
    before === undefined ? undefined : sameModel ? proposed : declaredIn(jar, trees.base, before),
  ]);
  for (const path of paths) {
    const setting = { path, source: textIn(trees.landing, path), model };
    if (modelBefore !== undefined && protectedPaths.includes(path))
      requireKeptSetting({ path, source: textIn(trees.base, path), model: modelBefore }, setting);
    requireDeclaredNames(setting);
  }
}

const [base, head, file] = process.argv.slice(2);
if (!base || !head || !file || ![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha))) {
  throw new Error('Expected the protected base, proposed head and plan file');
}
const selected = plan(JSON.parse(readFileSync(file, 'utf8')));
const protectedModels = registryOf(base);
const planned = protectedModels.filter(({ model }) => selected.models.includes(basename(model)));
const checks = selected.checks.filter((check) => check.startsWith('model:'));
if (
  selected.base !== base ||
  selected.head !== head ||
  planned.length !== selected.models.length ||
  checks.length !== planned.length ||
  !planned.every(({ model }) => checks.includes('model:' + basename(model))) ||
  selected.checks.includes('model-conformance') !==
    planned.some(({ replays }) => replays.length > 0)
) {
  throw new Error('The protected plan and model obligations disagree');
}
const changed = reviewGitText(
  process.cwd(),
  'diff',
  '--no-renames',
  '--name-only',
  '-z',
  base + '...' + head,
  '--',
).split('\0');
for (const { model } of touchedModels(changed, protectedModels))
  if (!planned.some((entry) => entry.model === model))
    throw new Error('Missing required model: ' + basename(model));
const landing = mergedTree(process.cwd(), base, head);
if (landing === undefined) throw new Error('The proposed head conflicts with the protected base');
const registry = registryOf(landing);
const retirements = requireProtectedModels(protectedModels, registry);
requireRegisteredFiles(landing, registry);
for (const after of registry)
  await requireSoundSettings(
    { base, landing },
    protectedModels.find(({ model }) => model === after.model),
    after,
  );
const models = registry.filter(
  ({ model, configurations, replays }) =>
    configurations.length + replays.length > 0 &&
    (planned.some((entry) => entry.model === model) ||
      !protectedModels.some((entry) => entry.model === model)),
);
const coveredBy = (tree: string, models: readonly ModelRegistration[], name: string) => {
  for (const model of models) {
    const path = settingFiles(model).get(name);
    if (path !== undefined) return coverageOf(name, readSetting(path, textIn(tree, path)), model);
  }
  throw new Error(`Expected the model configuration ${name}`);
};
const quoted = (text: string) =>
  JSON.stringify(text).replace(
    /#|[^ -~]/gu,
    (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`,
  );
const retired = retirements.flatMap(({ model, configuration, replacedBy, reason }) => {
  const before = coveredBy(base, protectedModels, configuration);
  const after = replacedBy === undefined ? [] : coveredBy(landing, registry, replacedBy);
  return [
    `Retires ${configuration} of ${basename(model)}, ${
      replacedBy === undefined ? 'without a replacement' : `replaced by ${replacedBy}`
    }: ${quoted(reason)}`,
    ...before.filter((line) => !after.includes(line)).map((line) => `  loses ${line}`),
    ...after.filter((line) => !before.includes(line)).map((line) => `  gains ${line}`),
  ];
});
for (const line of retired) console.log(line);
const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary && retired.length > 0)
  appendFileSync(
    summary,
    `### Retired model settings\n\n${retired.map((line) => `    ${line}\n`).join('')}\n`,
  );
if (models.length === 0) {
  console.log('No formal models selected for these commits');
} else {
  const scratch = mkdtempSync(join(tmpdir(), 'stendar-reviewed-models-'));
  try {
    const copyBlob = (tree: string, path: string) => {
      const target = join(scratch, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, requireBlob(tree, path));
    };
    for (const path of filesUnder(base, 'formal')) if (path.endsWith('.ts')) copyBlob(base, path);
    writeFileSync(join(scratch, registryPath), JSON.stringify(registry));
    const configs = models.flatMap(({ configurations }) => configurations);
    for (const { model } of models) copyBlob(landing, model);
    for (const config of configs) copyBlob(landing, configPath(config));
    const jar = await toolJar();
    const runDriver = (file: string, ...args: string[]) =>
      execFileSync(process.execPath, [join(scratch, file), ...args], {
        env: {
          ...javaEnvironment(),
          TMPDIR: tmpdir(),
          STENDAR_TLA2TOOLS_JAR: jar,
        },
        stdio: 'inherit',
      });
    if (configs.length > 0) runDriver('formal/check.ts', ...configs);
    const replayed = models.filter(({ replays }) => replays.length > 0);
    if (replayed.length > 0) {
      for (const replay of replayed.flatMap(({ replays }) => replays)) {
        copyBlob(landing, replay.cases);
        copyBlob(landing, replayConfiguration(replay));
      }
      runDriver(
        'formal/conformance/generate.ts',
        '--check',
        ...replayed.map(({ model }) => basename(model)),
      );
    }
    console.log(
      'Passed protected model checks for ' + models.map(({ model }) => basename(model)).join(', '),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
