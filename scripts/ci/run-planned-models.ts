import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Schema } from 'effect';
import { MONEY_SPECIFICATION } from '../../formal/check.ts';
import { MODELS } from '../../formal/drift.ts';
import { reviewGit, reviewGitText } from './review-git.ts';

const plan = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.Literal(1),
    base: Schema.String,
    head: Schema.String,
    models: Schema.Array(Schema.String),
    checks: Schema.Array(Schema.String),
  }),
);

const [base, head, file] = process.argv.slice(2);
if (!base || !head || !file || ![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha))) {
  throw new Error('Expected the protected base, proposed head and plan file');
}
const selected = plan(JSON.parse(readFileSync(file, 'utf8')));
const models = MODELS.filter(({ model }) => selected.models.includes(basename(model)));
const checks = selected.checks.filter((check) => check.startsWith('model:'));
const conformance = selected.models.includes(MONEY_SPECIFICATION);
if (
  selected.base !== base ||
  selected.head !== head ||
  models.length !== selected.models.length ||
  checks.length !== models.length ||
  !models.every(({ model }) => checks.includes('model:' + basename(model))) ||
  selected.checks.includes('model-conformance') !== conformance
) {
  throw new Error('The protected plan and model obligations disagree');
}
if (models.length === 0) {
  console.log('No formal models selected for these commits');
} else {
  const scratch = mkdtempSync(join(tmpdir(), 'stendar-reviewed-models-'));
  try {
    const copyBlob = (sha: string, path: string) => {
      const entry = reviewGitText(process.cwd(), 'ls-tree', sha, '--', path);
      if (!/^100(?:644|755) blob /.test(entry))
        throw new Error('Missing regular model input: ' + path);
      const target = join(scratch, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, reviewGit(process.cwd(), 'show', sha + ':' + path));
    };
    for (const driver of ['formal/check.ts', 'formal/drift.ts']) copyBlob(base, driver);
    const configs = models.flatMap(({ configurations }) => [...configurations]);
    for (const { model } of models) copyBlob(head, model);
    for (const config of configs) copyBlob(head, 'formal/configs/' + config + '.cfg');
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
    runDriver('formal/check.ts', ...configs);
    if (conformance) {
      copyBlob(base, 'formal/conformance/generate.ts');
      for (const name of ['replay.cfg', 'traces.json'])
        copyBlob(head, 'formal/conformance/' + name);
      runDriver('formal/conformance/generate.ts', '--check');
    }
    console.log('Passed protected model checks for ' + selected.models.join(', '));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
