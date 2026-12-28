import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path, { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import { posixWords } from '../../control/src/contracts/shell-words.ts';
import { isolatedHomeSetup } from '../../tests/isolated-home.ts';
import { enumerateWorkspacePackages } from '../open-source/check-readiness-classifications.ts';

const scriptPath = fileURLToPath(import.meta.url);
export const testCandidate = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/;

const strings = Schema.Array(Schema.String);
const projectSetupSchema = Schema.Struct({ config: Schema.String, globalSetup: strings });
const discoverySchema = Schema.Struct({
  files: strings,
  testProjects: strings,
  projectSetups: Schema.Array(projectSetupSchema),
});
const manifestScriptsSchema = Schema.Struct({
  scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

export const isolatedHomeSetupPath = relative(
  resolve(dirname(scriptPath), '../..'),
  isolatedHomeSetup,
)
  .split(path.sep)
  .join('/');
const vitestConfig = /(?:^|\/)vitest\.config\.[cm]?[jt]s$/u;
const setupReference = /new URL\(\s*'([^']+)',\s*import\.meta\.url\s*\)/gu;

type ProjectSetup = { readonly config: string; readonly globalSetup: readonly string[] };

type Discovery = {
  readonly files: readonly string[];
  readonly testProjects: readonly string[];
  readonly projectSetups: readonly ProjectSetup[];
};

export type TestDiscoveryReport = {
  issues: string[];
  candidates: number;
  commands: string[];
  discovered: string[];
  discoveries: {
    command: string;
    testProjects: string[];
    files: string[];
    projectSetups: ProjectSetup[];
  }[];
};

function trackedFiles(repoRoot: string): string[] {
  return execFileSync('git', ['ls-files', '-z'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean);
}

function tokens(command: string): string[] {
  const split = posixWords(command);
  if (split.kind === 'unsupported') {
    throw new Error('unsupported shell syntax; expose a direct Vitest command for discovery.');
  }
  return [...split.words];
}

function directCommand(command: string): string[] {
  const segments = command.split(/\s*&&\s*/);
  const last = segments.pop() ?? '';
  if (segments.some((segment) => !/^pnpm (?:--filter [\w@/.-]+ )?build$/.test(segment))) {
    throw new Error(
      'unsupported test command preparation; expose a direct Vitest command for discovery.',
    );
  }
  const args = tokens(last);
  if (args[0] !== 'vitest' || args[1] !== 'run') {
    throw new Error('unsupported test command; add real runner discovery before adding it to CI.');
  }
  return args;
}

function effectiveTestProjects({
  repoRoot,
  workspace,
  args,
  discoveredProjects,
}: {
  readonly repoRoot: string;
  readonly workspace: string;
  readonly args: readonly string[];
  readonly discoveredProjects: readonly string[];
}): string[] {
  const configIndex = args.findIndex((argument) => argument === '--config' || argument === '-c');
  const explicitConfig =
    configIndex >= 0
      ? args[configIndex + 1]
      : args.find((argument) => argument.startsWith('--config='))?.slice('--config='.length);
  const conventionalConfigs = [
    'vitest.config.ts',
    'vitest.config.mts',
    'vitest.config.cts',
    'vitest.config.js',
    'vitest.config.mjs',
    'vitest.config.cjs',
  ]
    .map((config) => resolve(repoRoot, workspace, config))
    .filter(existsSync)
    .map((config) => relative(repoRoot, realpathSync(config)).split(path.sep).join('/'));
  return [
    ...new Set([
      ...discoveredProjects,
      ...(explicitConfig
        ? [
            relative(repoRoot, resolve(repoRoot, workspace, explicitConfig))
              .split(path.sep)
              .join('/'),
          ]
        : conventionalConfigs),
    ]),
  ].sort();
}

function discover({
  repoRoot,
  workspace,
  args,
}: {
  readonly repoRoot: string;
  readonly workspace: string;
  readonly args: readonly string[];
}): Promise<Discovery> {
  return Promise.resolve(
    Schema.decodeUnknownSync(discoverySchema)(
      JSON.parse(
        execFileSync(process.execPath, [scriptPath, '--discover', repoRoot, JSON.stringify(args)], {
          cwd: resolve(repoRoot, workspace),
          encoding: 'utf8',
          timeout: 30000,
          maxBuffer: 8 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      ),
    ),
  );
}

async function discoverVitest({
  repoRoot,
  args,
}: {
  readonly repoRoot: string;
  readonly args: readonly string[];
}): Promise<Discovery> {
  const { createVitest, parseCLI } = await import('vitest/node');
  const { filter, options } = parseCLI([...args]);
  if (options.json || options.outputFile) {
    throw new Error(
      'output-writing discovery arguments are unsupported; remove --json and --outputFile destinations.',
    );
  }
  if (
    options.update ||
    options.changed ||
    options.related ||
    options.shard ||
    options.testNamePattern ||
    options.root ||
    options.watch
  ) {
    throw new Error(
      'partial or updating test command cannot prove full discovery; use a full non-updating CI command.',
    );
  }
  const vitest = await createVitest('test', { ...options, root: process.cwd(), watch: false });
  try {
    if (
      vitest.config.testNamePattern ||
      vitest.config.shard ||
      vitest.config.changed ||
      vitest.config.related ||
      vitest.config.update ||
      vitest.projects.some((project) => project.config.testNamePattern)
    ) {
      throw new Error(
        'partial or updating Vitest config cannot prove full discovery; remove its CI selection override.',
      );
    }
    const specifications = await vitest.globTestSpecifications(filter);
    const canonicalRoot = realpathSync(repoRoot);
    const repositoryPath = (file: string): string =>
      relative(canonicalRoot, existsSync(file) ? realpathSync(file) : file)
        .split(path.sep)
        .join('/');
    return {
      files: specifications.map((specification) =>
        relative(canonicalRoot, realpathSync(specification.moduleId)).split(path.sep).join('/'),
      ),
      testProjects: [
        ...new Set(
          [
            vitest.vite.config.configFile,
            ...vitest.projects.map((project) => project.vite.config.configFile),
          ]
            .filter((configFile): configFile is string => Boolean(configFile))
            .map((configFile) =>
              relative(canonicalRoot, realpathSync(configFile)).split(path.sep).join('/'),
            ),
        ),
      ].sort(),
      projectSetups: vitest.projects.map((project) => {
        const configFile = project.vite.config.configFile || vitest.vite.config.configFile;
        return {
          config: configFile
            ? repositoryPath(configFile)
            : `${repositoryPath(project.config.root)}/ (no Vitest config file)`,
          globalSetup: [project.config.globalSetup].flat().map(repositoryPath),
        };
      }),
    };
  } finally {
    await vitest.close();
  }
}

export async function checkTestDiscovery({
  repoRoot,
  trackedFiles,
}: {
  readonly repoRoot: string;
  readonly trackedFiles: readonly string[];
}): Promise<TestDiscoveryReport> {
  const workspaces: readonly string[] = enumerateWorkspacePackages(
    repoRoot,
    readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'),
  );
  const isActive = (file: string): boolean =>
    /^(?:tests\/integration|internal\/tests|scripts)\//.test(file) ||
    workspaces.some((workspace) => file.startsWith(`${workspace}/`));
  const activeFiles = trackedFiles.filter(isActive);
  const candidates = activeFiles.filter((file) => testCandidate.test(file)).sort();
  const discovered = new Set<string>();
  const discoveries: TestDiscoveryReport['discoveries'] = [];
  const issues = activeFiles
    .filter((file) => file.endsWith('.snap'))
    .map((file) => `${file}: remove the snapshot artifact and assert observable behavior.`);
  const commands: string[] = [];
  for (const workspace of ['', ...workspaces]) {
    const manifestPath = workspace ? `${workspace}/package.json` : 'package.json';
    const { scripts = {} } = Schema.decodeUnknownSync(manifestScriptsSchema)(
      JSON.parse(readFileSync(join(repoRoot, manifestPath), 'utf8')),
    );
    for (const [name, command] of Object.entries(scripts)) {
      if (
        /(?:^|[\s=])(?:--update(?:Snapshot|Snapshots)?(?:[=\s]|$)|-[A-Za-z]*u(?:\s|$))/.test(
          command,
        )
      ) {
        issues.push(
          `${manifestPath}#${name}: remove the snapshot update command and assert observable behavior.`,
        );
      }
      const ownsTests = !workspace || candidates.some((file) => file.startsWith(`${workspace}/`));
      if (!(workspace ? name === 'test' && ownsTests : name === 'test:integration')) continue;
      const label = `${manifestPath}#${name}`;
      try {
        const args = directCommand(command);
        const { files, testProjects, projectSetups } = await discover({
          repoRoot,
          workspace,
          args,
        });
        for (const file of files) discovered.add(file);
        discoveries.push({
          command: label,
          testProjects: effectiveTestProjects({
            repoRoot,
            workspace,
            args,
            discoveredProjects: testProjects,
          }),
          files: [...files].sort(),
          projectSetups: [...projectSetups],
        });
        commands.push(label);
      } catch (error) {
        issues.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!workspace && !scripts['test:integration']) {
      issues.push(
        'package.json#test:integration: define the full root integration command executed by CI.',
      );
    }
  }
  for (const file of candidates) {
    if (!discovered.has(file))
      issues.push(
        `${file}: no executed test command discovers this file; include it in a CI-owned test project.`,
      );
  }
  return {
    issues,
    candidates: candidates.length,
    commands,
    discovered: [...discovered].sort(),
    discoveries,
  };
}

const setupAdvice = (config: string): string =>
  `${config}: add ${isolatedHomeSetupPath} to test.globalSetup as fileURLToPath(new URL('<path from the config to ${isolatedHomeSetupPath}>', import.meta.url)), so its tests run in a temporary home and never reach the developer's real Stendar install.`;

const referencesSetup = (config: { readonly path: string; readonly text: string }): boolean =>
  [...config.text.matchAll(setupReference)].some(
    (match) =>
      path.posix.join(path.posix.dirname(config.path), match[1] ?? '') === isolatedHomeSetupPath,
  );

export function checkIsolatedHome(
  report: Pick<TestDiscoveryReport, 'discoveries'>,
  configs: readonly { readonly path: string; readonly text: string }[],
): string[] {
  const projects = report.discoveries.flatMap(({ projectSetups }) => projectSetups);
  const loaded = new Set(projects.map(({ config }) => config));
  const missing = new Set([
    ...projects
      .filter(({ globalSetup }) => !globalSetup.includes(isolatedHomeSetupPath))
      .map(({ config }) => config),
    ...configs
      .filter((config) => !loaded.has(config.path) && !referencesSetup(config))
      .map((config) => config.path),
  ]);
  return [...missing].sort().map(setupAdvice);
}

export const trackedVitestConfigs = (
  repoRoot: string,
  files: readonly string[],
): { readonly path: string; readonly text: string }[] =>
  files
    .filter((file) => vitestConfig.test(file))
    .map((file) => ({ path: file, text: readFileSync(join(repoRoot, file), 'utf8') }));

function requiredArgument(position: number): string {
  const value = process.argv.slice(3)[position];
  if (value === undefined) {
    throw new TypeError(
      'check-test-discovery: --discover takes a repository root and a JSON argument list, and --report takes a repository root.',
    );
  }
  return value;
}

function typecheckProject(command: string): string {
  const split = posixWords(command);
  const args: readonly string[] = split.kind === 'words' ? split.words : [];
  const flag = args.findIndex((argument) => argument === '-p' || argument === '--project');
  const project = flag === -1 ? 'tsconfig.json' : args[flag + 1];
  const options = args.filter((_, index) => index > 0 && index !== flag && index !== flag + 1);
  if (
    args[0] !== 'tsc' ||
    project === undefined ||
    project === '' ||
    options.some((argument) => argument !== '--noEmit')
  ) {
    throw new Error(
      'use a single tsc -p <config> command so this check can read the files it typechecks.',
    );
  }
  return project;
}

async function typecheckedFiles({
  repoRoot,
  workspace,
  command,
}: {
  readonly repoRoot: string;
  readonly workspace: string;
  readonly command: string;
}): Promise<Set<string>> {
  const { default: ts } = await import('typescript');
  const configPath = resolve(repoRoot, workspace, typecheckProject(command));
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '));
      },
    },
  );
  return new Set(
    (parsed?.fileNames ?? []).map((file) => relative(repoRoot, file).split(path.sep).join('/')),
  );
}

export async function checkTestTypecheck({
  repoRoot,
  trackedFiles,
}: {
  readonly repoRoot: string;
  readonly trackedFiles: readonly string[];
}): Promise<{ issues: string[]; checked: number }> {
  const workspaces: readonly string[] = enumerateWorkspacePackages(
    repoRoot,
    readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'),
  );
  const issues: string[] = [];
  let checked = 0;
  for (const workspace of workspaces) {
    const tests = trackedFiles
      .filter((file) => file.startsWith(`${workspace}/`) && testCandidate.test(file))
      .toSorted();
    if (!tests.length) continue;
    const label = `${workspace}/package.json#typecheck`;
    const scripts =
      Schema.decodeUnknownSync(manifestScriptsSchema)(
        JSON.parse(readFileSync(join(repoRoot, workspace, 'package.json'), 'utf8')),
      ).scripts ?? {};
    const command = scripts.typecheck;
    if (command === undefined) {
      issues.push(
        `${label}: define a typecheck command, tsc -p tests/tsconfig.json, that includes the tests.`,
      );
      continue;
    }
    let typechecked: Set<string>;
    try {
      typechecked = await typecheckedFiles({ repoRoot, workspace, command });
    } catch (error) {
      issues.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const file of tests) {
      if (typechecked.has(file)) checked += 1;
      else
        issues.push(
          `${file}: ${label} does not typecheck this test; set it to tsc -p tests/tsconfig.json with a tests/tsconfig.json that includes the tests.`,
        );
    }
  }
  return { issues, checked };
}

if (import.meta.main) {
  if (process.argv[2] === '--discover') {
    process.stdout.write(
      JSON.stringify(
        await discoverVitest({
          repoRoot: requiredArgument(0),
          args: Schema.decodeUnknownSync(strings)(JSON.parse(requiredArgument(1))),
        }),
      ),
    );
  } else if (process.argv[2] === '--report') {
    const repoRoot = realpathSync(resolve(requiredArgument(0)));
    process.stdout.write(
      JSON.stringify(await checkTestDiscovery({ repoRoot, trackedFiles: trackedFiles(repoRoot) })),
    );
  } else {
    const repoRoot = resolve(dirname(scriptPath), '../..');
    const files = trackedFiles(repoRoot);
    const result = await checkTestDiscovery({ repoRoot, trackedFiles: files });
    const typecheck = await checkTestTypecheck({ repoRoot, trackedFiles: files });
    const issues = [
      ...result.issues,
      ...checkIsolatedHome(result, trackedVitestConfigs(repoRoot, files)),
      ...typecheck.issues,
    ];
    if (issues.length) {
      process.stderr.write(`${issues.join('\n')}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(
        `Test discovery passed: ${result.candidates} tracked tests across ${result.commands.length} CI-owned commands, every Vitest config in the temporary home of ${isolatedHomeSetupPath}, and ${typecheck.checked} package tests under their package typecheck.\n`,
      );
    }
  }
}
