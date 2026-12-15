import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

import { Schema } from 'effect';
import { afterAll } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '..');

type LintScript = 'lint' | 'lint:types';

interface WorkspaceFixture {
  readonly parent: string;
  readonly files: Readonly<Record<string, string>>;
}

interface LintResult {
  readonly status: number | null;
  readonly output: string;
}

const copies: string[] = [];
let workspace: string | undefined;

afterAll(() => {
  workspace = undefined;
  for (const copy of copies.splice(0)) rmSync(copy, { recursive: true, force: true });
});

function copyWorkspace(root: string): void {
  const paths = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: repositoryRoot, encoding: 'utf8' },
  )
    .split('\0')
    .filter((path) => path !== '');
  for (const path of paths) {
    const source = join(repositoryRoot, path);
    const target = join(root, path);
    const entry = lstatSync(source, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink() === true) {
      mkdirSync(dirname(target), { recursive: true });
      symlinkSync(readlinkSync(source), target);
    } else if (entry?.isFile() === true) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
    }
  }
  for (const manifest of paths.filter((path) => basename(path) === 'package.json')) {
    const modules = join(repositoryRoot, dirname(manifest), 'node_modules');
    if (existsSync(modules)) symlinkSync(modules, join(root, dirname(manifest), 'node_modules'));
  }
}

function workspaceRoot(): string {
  if (workspace !== undefined) return workspace;
  const root = mkdtempSync(join(tmpdir(), 'stendar-workspace-copy-'));
  copies.push(root);
  copyWorkspace(root);
  workspace = root;
  return root;
}

const rootScripts = Schema.decodeUnknownSync(
  Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }),
  { onExcessProperty: 'preserve' },
);

function scriptCommand(script: LintScript): readonly [string, ...string[]] {
  const manifest: unknown = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'));
  const text = rootScripts(manifest).scripts[script] ?? '';
  const [command, ...args] = text.split(' ');
  if (command === undefined || !/^[\w.:=/-]+(?: [\w.:=/-]+)*$/u.test(text))
    throw new Error(
      `The root ${script} script must be one command with plain arguments to run outside pnpm, and it is: ${text}`,
    );
  return [command, ...args];
}

function within(base: string, path: string): boolean {
  const offset = relative(base, path);
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

function refuseOutsideCopy(root: string, path: string, named: string): void {
  if (!within(root, path) || !within(realpathSync(root), realpathSync(path)))
    throw new Error(
      `The fixture ${named} resolves outside the workspace copy, through a '..' segment or a link such as node_modules. Name a directory that the repository holds.`,
    );
}

export function withWorkspaceFixture<T>(
  fixture: WorkspaceFixture,
  use: (directory: string) => T,
): T {
  using cleanup = new DisposableStack();
  return use(writeFixture(fixture, cleanup));
}

function writeFixture(fixture: WorkspaceFixture, cleanup: DisposableStack): string {
  const root = workspaceRoot();
  const parent = resolve(root, fixture.parent);
  refuseOutsideCopy(root, parent, `parent ${fixture.parent}`);
  const directory = mkdtempSync(join(parent, 'fixture-'));
  cleanup.defer(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(fixture.files)) {
    const file = resolve(directory, name);
    if (!within(directory, file))
      throw new Error(`The fixture file ${name} resolves outside its fixture directory.`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return directory;
}

const packageBin = Schema.decodeUnknownSync(
  Schema.Struct({
    bin: Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]),
  }),
  { onExcessProperty: 'preserve' },
);

function commandScript(root: string, command: string): string {
  const manifest = createRequire(join(root, 'package.json')).resolve(`${command}/package.json`);
  const { bin } = packageBin(JSON.parse(readFileSync(manifest, 'utf8')));
  const script = typeof bin === 'string' ? bin : bin[command];
  if (script === undefined)
    throw new Error(`The ${command} package declares no ${command} bin to run with Node.`);
  return join(dirname(manifest), script);
}

function runLint(root: string, script: LintScript, files: readonly string[]): LintResult {
  const [command, ...args] = scriptCommand(script);
  const result = spawnSync(process.execPath, [commandScript(root, command), ...args, ...files], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

export function lintWorkspaceFixture(
  fixture: WorkspaceFixture & { readonly script?: LintScript },
): LintResult {
  return withWorkspaceFixture(fixture, (directory) => {
    const root = workspaceRoot();
    return runLint(
      root,
      fixture.script ?? 'lint',
      Object.keys(fixture.files).map((name) => relative(root, join(directory, name))),
    );
  });
}

const lintReport = Schema.decodeUnknownSync(
  Schema.Struct({
    number_of_files: Schema.Number,
    diagnostics: Schema.Array(
      Schema.Struct({
        filename: Schema.String,
        severity: Schema.Literal('error'),
        code: Schema.String,
      }),
    ),
  }),
);

export function lintWorkspaceCases(parent: string, name: string, sources: readonly string[]) {
  using cleanup = new DisposableStack();
  const root = workspaceRoot();
  const files = sources.map((source) => {
    const directory = writeFixture({ parent, files: { [name]: source } }, cleanup);
    return relative(root, join(directory, name));
  });
  const result = runLint(root, 'lint', ['--format=json', ...files]);
  if (!result.output.trimStart().startsWith('{')) throw new Error(result.output);
  const report = lintReport(JSON.parse(result.output));
  if (report.number_of_files !== files.length)
    throw new Error(`Expected Oxlint to check ${files.length} files, got ${result.output}`);
  const errors = files.map((file) =>
    report.diagnostics
      .filter((entry) => normalize(entry.filename) === file)
      .map((entry) => entry.code)
      .join('\n'),
  );
  return { ...result, errors };
}

export function lintAsWorkspaceFile(replacement: {
  readonly path: string;
  readonly source: string;
  readonly script?: LintScript;
}): LintResult {
  const root = workspaceRoot();
  const file = resolve(root, replacement.path);
  refuseOutsideCopy(root, file, `file ${replacement.path}`);
  const replaced = readFileSync(file);
  try {
    writeFileSync(file, replacement.source);
    return runLint(root, replacement.script ?? 'lint', [relative(root, file)]);
  } finally {
    writeFileSync(file, replaced);
  }
}
