import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Schema } from 'effect';
import { MONEY_SPECIFICATION, relevantSpecifications } from '../../formal/check.ts';
import { networkSettingsOf } from '../security/network-settings.ts';
import { decodeModelRegistry, MODELS } from '../../formal/drift.ts';
import { reviewGit, reviewGitText } from './review-git.ts';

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

function readBlob(commit: string, path: string) {
  const entry = reviewGitText(process.cwd(), 'ls-tree', commit, '--', path);
  if (!entry) return undefined;
  if (!/^100(?:644|755) blob /.test(entry))
    throw new Error('Expected a regular model input: ' + path);
  return reviewGit(process.cwd(), 'show', commit + ':' + path);
}

function registryFor(head: string) {
  const proposedBlob = readBlob(head, registryPath);
  const proposed = proposedBlob ? decodeModelRegistry(proposedBlob.toString('utf8')) : [];
  const registry = new Map(MODELS.map((entry) => [entry.model, entry]));
  const owners = new Map(
    MODELS.flatMap(({ model, configurations }) =>
      configurations.map((name) => [name, model] as const),
    ),
  );
  const extended = new Set<string>();
  for (const entry of proposed) {
    const existing = registry.get(entry.model);
    for (const name of entry.configurations) {
      const owner = owners.get(name);
      if (owner !== undefined && owner !== entry.model)
        throw new Error(`Conflicting specification for model configuration ${name}`);
      if (
        owner !== undefined &&
        Object.hasOwn(entry.violations, name) &&
        existing?.violations[name] !== entry.violations[name]
      )
        throw new Error('Changed protected expectation for ' + name);
      if (owner === undefined) extended.add(entry.model);
      owners.set(name, entry.model);
    }
    registry.set(entry.model, {
      model: entry.model,
      violations: { ...entry.violations, ...existing?.violations },
      paths: [...new Set([...(existing?.paths ?? []), ...entry.paths])],
      configurations: [...new Set([...(existing?.configurations ?? []), ...entry.configurations])],
    });
  }
  const tracked = reviewGitText(
    process.cwd(),
    'ls-tree',
    '-rz',
    '--name-only',
    head,
    '--',
    'formal/configs',
  );
  const configs = new Set([...owners.keys()].map((name) => `formal/configs/${name}.cfg`));
  for (const path of tracked.split('\0'))
    if (path.endsWith('.cfg') && !configs.has(path))
      throw new Error(`Unregistered model configuration: ${JSON.stringify(path)}`);
  return { registry: [...registry.values()], extended };
}

const [base, head, file] = process.argv.slice(2);
if (!base || !head || !file || ![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha))) {
  throw new Error('Expected the protected base, proposed head and plan file');
}
const selected = plan(JSON.parse(readFileSync(file, 'utf8')));
const planned = MODELS.filter(({ model }) => selected.models.includes(basename(model)));
const checks = selected.checks.filter((check) => check.startsWith('model:'));
if (
  selected.base !== base ||
  selected.head !== head ||
  planned.length !== selected.models.length ||
  checks.length !== planned.length ||
  !planned.every(({ model }) => checks.includes('model:' + basename(model))) ||
  selected.checks.includes('model-conformance') !== selected.models.includes(MONEY_SPECIFICATION)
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
for (const model of relevantSpecifications(changed)) {
  if (!selected.models.includes(model)) throw new Error('Missing required model: ' + model);
}
const { registry, extended } = registryFor(head);
const models = registry.filter(
  ({ model }) => selected.models.includes(basename(model)) || extended.has(model),
);
if (models.length === 0) {
  console.log('No formal models selected for these commits');
} else {
  const scratch = mkdtempSync(join(tmpdir(), 'stendar-reviewed-models-'));
  try {
    const copyBlob = (sha: string, path: string) => {
      const blob = readBlob(sha, path);
      if (blob === undefined) throw new Error('Missing regular model input: ' + path);
      const target = join(scratch, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, blob);
    };
    for (const driver of [
      'formal/check.ts',
      'formal/drift.ts',
      'scripts/security/download-attempt.ts',
      'scripts/security/network-settings.ts',
      'scripts/security/pinned-download.ts',
      'scripts/security/download-limits.json',
    ])
      copyBlob(base, driver);
    writeFileSync(join(scratch, registryPath), JSON.stringify(registry));
    const configs = models.flatMap(({ configurations }) => configurations);
    for (const { model } of models) copyBlob(head, model);
    for (const config of configs) copyBlob(head, 'formal/configs/' + config + '.cfg');
    const runDriver = (file: string, ...args: string[]) =>
      execFileSync(process.execPath, [join(scratch, file), ...args], {
        env: {
          ...networkSettingsOf(process.env),
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: tmpdir(),
          XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
          STENDAR_TLA2TOOLS_JAR: process.env.STENDAR_TLA2TOOLS_JAR,
        },
        stdio: 'inherit',
      });
    runDriver('formal/check.ts', ...configs);
    if (models.some(({ model }) => basename(model) === MONEY_SPECIFICATION)) {
      copyBlob(base, 'formal/conformance/generate.ts');
      for (const name of ['replay.cfg', 'traces.json', 'interrupted.cfg', 'interrupted.json'])
        copyBlob(head, 'formal/conformance/' + name);
      runDriver('formal/conformance/generate.ts', '--check');
    }
    console.log(
      'Passed protected model checks for ' + models.map(({ model }) => basename(model)).join(', '),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
