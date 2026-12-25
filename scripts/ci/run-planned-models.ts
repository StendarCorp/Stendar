import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Schema } from 'effect';
import {
  decodeModelRegistry,
  replayConfiguration,
  touchedModels,
  type ModelRegistration,
} from '../../formal/drift.ts';
import { requireKeptSettings, requireProtectedModels } from './protected-models.ts';
import { mergedTree, reviewGit, reviewGitText } from './review-git.ts';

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

function readBlob(tree: string, path: string) {
  const entry = reviewGitText(process.cwd(), 'ls-tree', tree, '--', path);
  if (!entry) return undefined;
  if (!/^100(?:644|755) blob /.test(entry))
    throw new Error('Expected a regular model input: ' + path);
  return reviewGit(process.cwd(), 'show', tree + ':' + path);
}

function requireBlob(tree: string, path: string) {
  const blob = readBlob(tree, path);
  if (blob === undefined) throw new Error('Missing regular model input: ' + path);
  return blob;
}

const registryOf = (tree: string) =>
  decodeModelRegistry(requireBlob(tree, registryPath).toString('utf8'));

const configPath = (name: string) => `formal/configs/${name}.cfg`;

const settingPaths = ({ configurations, replays }: ModelRegistration): readonly string[] => [
  ...new Set([...configurations.map(configPath), ...replays.map(replayConfiguration)]),
];

function requireRegisteredFiles(tree: string, registry: readonly ModelRegistration[]) {
  const tracked = reviewGitText(
    process.cwd(),
    'ls-tree',
    '-rz',
    '--name-only',
    tree,
    '--',
    'formal/configs',
  );
  const registered = new Set(
    registry.flatMap(({ configurations }) => configurations.map(configPath)),
  );
  for (const path of tracked.split('\0'))
    if (path.endsWith('.cfg') && !registered.has(path))
      throw new Error(`Unregistered model configuration: ${JSON.stringify(path)}`);
}

function requireReadableModels(
  trees: { readonly base: string; readonly landing: string },
  registries: {
    readonly before: readonly ModelRegistration[];
    readonly after: readonly ModelRegistration[];
  },
) {
  const protectedSettings = new Set(registries.before.flatMap(settingPaths));
  const text = (tree: string, path: string) => requireBlob(tree, path).toString('utf8');
  for (const registration of registries.after) {
    for (const { test } of registration.replays) requireBlob(trees.landing, test);
    const paths = settingPaths(registration);
    if (paths.length === 0) continue;
    const specification = text(trees.landing, registration.model);
    for (const path of paths) {
      requireKeptSettings({
        path,
        before: protectedSettings.has(path) ? text(trees.base, path) : undefined,
        after: text(trees.landing, path),
        specification,
      });
    }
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
requireReadableModels({ base, landing }, { before: protectedModels, after: registry });
const models = registry.filter(
  ({ model, configurations, replays }) =>
    configurations.length + replays.length > 0 &&
    (planned.some((entry) => entry.model === model) ||
      !protectedModels.some((entry) => entry.model === model)),
);
for (const { model, configuration, replacedBy, reason, losesReplay } of retirements)
  console.log(
    `Retires ${configuration} of ${basename(model)}, ${
      replacedBy === undefined ? 'without a replacement' : `replaced by ${replacedBy}`
    }${losesReplay ? ', and its replay with it' : ''}: ${JSON.stringify(reason)}`,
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
    for (const driver of ['formal/check.ts', 'formal/drift.ts']) copyBlob(base, driver);
    writeFileSync(join(scratch, registryPath), JSON.stringify(registry));
    const configs = models.flatMap(({ configurations }) => configurations);
    for (const { model } of models) copyBlob(landing, model);
    for (const config of configs) copyBlob(landing, configPath(config));
    const runDriver = (file: string, ...args: string[]) =>
      execFileSync(process.execPath, [join(scratch, file), ...args], {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: tmpdir(),
          XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
          STENDAR_TLA2TOOLS_JAR: process.env.STENDAR_TLA2TOOLS_JAR,
        },
        stdio: 'inherit',
      });
    if (configs.length > 0) runDriver('formal/check.ts', ...configs);
    const replayed = models.filter(({ replays }) => replays.length > 0);
    if (replayed.length > 0) {
      for (const driver of ['generate.ts', 'boundaries.ts'])
        copyBlob(base, 'formal/conformance/' + driver);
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
