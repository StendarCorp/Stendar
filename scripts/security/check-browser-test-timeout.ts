import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Schema } from 'effect';
import ts from 'typescript';
import { createVitest } from 'vitest/node';
import { minimumBrowserTestTimeout } from '../../tests/browser-test-group.ts';
import { parseScript } from '../ci/typescript-source.ts';
import { fieldOf, textOf } from '../ci/unknown-fields.ts';
import {
  enumerateWorkspacePackages,
  gitTrackedFiles,
} from '../open-source/check-readiness-classifications.ts';

const scriptPath = fileURLToPath(import.meta.url);

export const sharedChromeLauncher = 'tests/chrome.ts';

const browserWarmUpSetup = 'tests/browser-warm-up.ts';

const testTimeoutsSetup = 'tests/test-timeouts.ts';

const plannerEnvironmentNames = ['PATH', 'HOME', 'TMPDIR', 'CI'] as const;

interface TestHome {
  readonly path: string;
  readonly root: string;
  readonly holds: (file: string) => boolean;
  readonly configs: readonly string[];
}

const configExtensions = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];

const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

const testSource = new RegExp(`(?:^|/)tests?/|${testFile.source}`);

const browserDrivers = new Set(['playwright', 'playwright-core', 'puppeteer', 'puppeteer-core']);

const browserTypes = new Set(['chromium', 'firefox', 'webkit', 'puppeteer', 'browserType']);

interface LaunchFacts {
  readonly specifiers: readonly string[];
  readonly launchesDirectly: boolean;
}

const isHeadlessArgument = (text: string): boolean =>
  text === '--headless' || text.startsWith('--headless=');

const literalText = (node: ts.Node | undefined): string | undefined =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;

const isArrayElement = (node: ts.Node): boolean => ts.isArrayLiteralExpression(node.parent);

const noLaunch: LaunchFacts = { specifiers: [], launchesDirectly: false };

const launchFactsOf = (file: string, source: string): LaunchFacts => {
  const parsed = parseScript(file, source);
  if (parsed === undefined) return noLaunch;
  const specifiers: string[] = [];
  let headless = false;
  let namedLaunch = false;
  let anyLaunch = false;
  const read = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = literalText(node.moduleSpecifier);
      if (specifier !== undefined) specifiers.push(specifier);
      ts.forEachChild(node, (child) => {
        if (child !== node.moduleSpecifier) read(child);
      });
      return;
    }
    if (ts.isExternalModuleReference(node)) {
      const specifier = literalText(node.expression);
      if (specifier !== undefined) specifiers.push(specifier);
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const loadsModule =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === 'require');
      const specifier = loadsModule ? literalText(node.arguments[0]) : undefined;
      if (specifier !== undefined) specifiers.push(specifier);
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'launch') {
        anyLaunch = true;
        if (ts.isIdentifier(callee.expression) && browserTypes.has(callee.expression.text))
          namedLaunch = true;
      }
    }
    const text = literalText(node);
    if (text !== undefined && isHeadlessArgument(text) && isArrayElement(node)) headless = true;
    ts.forEachChild(node, read);
  };
  read(parsed);
  const drivesBrowser = specifiers.some((specifier) => browserDrivers.has(specifier));
  return {
    specifiers,
    launchesDirectly: headless || namedLaunch || (drivesBrowser && anyLaunch),
  };
};

const resolvedLocal = (
  file: string,
  specifier: string,
  tracked: ReadonlySet<string>,
): string | undefined => {
  if (!specifier.startsWith('.')) return undefined;
  const target = posix.normalize(posix.join(posix.dirname(file), specifier));
  const candidates = [
    target,
    target.replace(/\.([cm]?)js(x?)$/u, '.$1ts$2'),
    target.replace(/\.js$/u, '.tsx'),
    `${target}.ts`,
    `${target}.tsx`,
    `${target}/index.ts`,
    `${target}/index.tsx`,
    `${target}/index.js`,
  ];
  if (candidates.includes(sharedChromeLauncher)) return sharedChromeLauncher;
  return candidates.find((candidate) => tracked.has(candidate));
};

const browserLaunchFinder = (repoRoot: string, trackedFiles: readonly string[]) => {
  const tracked = new Set(trackedFiles);
  const facts = new Map<string, LaunchFacts>();
  const factsOf = (file: string): LaunchFacts => {
    const known = facts.get(file);
    if (known !== undefined) return known;
    const read = launchFactsOf(file, readFileSync(join(repoRoot, file), 'utf8'));
    facts.set(file, read);
    return read;
  };
  const launching = new Set<string>([sharedChromeLauncher]);
  const launches = (file: string): boolean => {
    const seen = new Set([file]);
    const pending = [file];
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      if (launching.has(current)) break;
      const { specifiers, launchesDirectly } = factsOf(current);
      if (launchesDirectly) {
        launching.add(current);
        break;
      }
      for (const specifier of specifiers) {
        const local = resolvedLocal(current, specifier, tracked);
        if (local === undefined || seen.has(local)) continue;
        seen.add(local);
        pending.push(local);
      }
    }
    const found = [...seen].some((reached) => launching.has(reached));
    if (found) launching.add(file);
    return found;
  };
  return launches;
};

const hooks = new Set(['beforeAll', 'beforeEach', 'afterAll', 'afterEach']);

const calledName = (expression: ts.Expression): string | undefined => {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return calledName(expression.expression);
  if (ts.isCallExpression(expression)) return calledName(expression.expression);
  return undefined;
};

const literalMilliseconds = (node: ts.Node): number | undefined =>
  ts.isNumericLiteral(node) ? Number(node.text.replaceAll('_', '')) : undefined;

const declaredHookTimeouts = (file: string, source: string): number[] => {
  const parsed = parseScript(file, source);
  if (parsed === undefined) return [];
  const declared: number[] = [];
  const read = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && hooks.has(calledName(node.expression) ?? '')) {
      for (const argument of node.arguments) {
        const direct = literalMilliseconds(argument);
        if (direct !== undefined) declared.push(direct);
      }
    }
    ts.forEachChild(node, read);
  };
  read(parsed);
  return declared;
};

const plannedSpecSchema = Schema.Struct({
  file: Schema.String,
  project: Schema.String,
  testTimeout: Schema.Number,
  hookTimeout: Schema.Number,
  groupOrder: Schema.Number,
  globalSetup: Schema.Array(Schema.String),
  setupFiles: Schema.Array(Schema.String),
  shortestTest: Schema.Number,
});
const discoveredRunSchema = Schema.Struct({
  projects: Schema.Array(Schema.String),
  specs: Schema.Array(plannedSpecSchema),
});

type PlannedSpec = typeof plannedSpecSchema.Type;

export type DiscoveredRun = typeof discoveredRunSchema.Type;

export type DiscoverRun = (
  repoRoot: string,
  root: string,
  config: string,
) => Promise<DiscoveredRun>;

const byCodeUnits = (left: string, right: string): number =>
  Number(left > right) - Number(left < right);

const inDeclaredOrder = ({ projects, specs }: DiscoveredRun): readonly PlannedSpec[] => {
  const declaredOrder = new Map(projects.map((name, index) => [name, index]));
  const positionOf = (name: string): number => declaredOrder.get(name) ?? declaredOrder.size;
  return specs.toSorted(
    (left, right) =>
      positionOf(left.project) - positionOf(right.project) || byCodeUnits(left.file, right.file),
  );
};

const discoverInProcess = async (
  repoRoot: string,
  root: string,
  config: string,
): Promise<DiscoveredRun> => {
  const vitest = await createVitest('test', {
    config: join(repoRoot, config),
    root: join(repoRoot, root),
    watch: false,
  });
  try {
    const canonicalRoot = realpathSync(repoRoot);
    const repositoryPath = (file: string): string =>
      relative(canonicalRoot, existsSync(file) ? realpathSync(file) : file)
        .split(sep)
        .join('/');
    const specifications = await vitest.globTestSpecifications();
    return {
      projects: vitest.projects.map(({ name }) => name),
      specs: specifications.map(({ moduleId, project }) => ({
        file: repositoryPath(moduleId),
        project: project.name,
        testTimeout: project.config.testTimeout,
        hookTimeout: project.config.hookTimeout,
        groupOrder: project.config.sequence.groupOrder,
        globalSetup: [project.config.globalSetup].flat().map(repositoryPath),
        setupFiles: [project.config.setupFiles].flat().map(repositoryPath),
        shortestTest: project.config.provide.shortestTestMilliseconds ?? 0,
      })),
    };
  } finally {
    await vitest.close();
  }
};

export const discoverRun: DiscoverRun = async (repoRoot, root, config) => {
  const environment = Object.fromEntries(
    plannerEnvironmentNames.flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  const stdout = await new Promise<string>((planned, failed) => {
    execFile(
      process.execPath,
      [scriptPath, '--plan', repoRoot, root, config],
      {
        cwd: join(repoRoot, root),
        env: environment,
        encoding: 'utf8',
        timeout: 60_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, output, errors) => {
        if (error === null) planned(output);
        else
          failed(
            new Error(`Vitest could not plan the run of ${config}: ${errors}`, { cause: error }),
          );
      },
    );
  });
  return Schema.decodeUnknownSync(discoveredRunSchema)(JSON.parse(stdout));
};

const integrationConfigOf = (repoRoot: string): string | undefined => {
  const manifest: unknown = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const script = fieldOf(fieldOf(manifest, 'scripts'), 'test:integration') ?? '';
  return /--config\s+(\S+)/u.exec(textOf(script))?.[1];
};

function testHomes(repoRoot: string): TestHome[] {
  const packages = enumerateWorkspacePackages(
    repoRoot,
    readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8'),
  );
  const homes = packages.map((packagePath) => ({
    path: packagePath,
    root: packagePath,
    holds: (file: string) => file.startsWith(`${packagePath}/`),
    configs: configExtensions.map((extension) => `${packagePath}/vitest.config.${extension}`),
  }));
  const integrationConfig = integrationConfigOf(repoRoot);
  return [
    ...homes,
    {
      path: '.',
      root: '.',
      holds: (file: string) => !homes.some((home) => home.holds(file)),
      configs: integrationConfig === undefined ? [] : [integrationConfig],
    },
  ];
}

export async function browserTestTimeoutIssues({
  repoRoot,
  trackedFiles,
  discover = discoverRun,
}: {
  readonly repoRoot: string;
  readonly trackedFiles: readonly string[];
  readonly discover?: DiscoverRun;
}): Promise<{ issues: string[]; checked: number }> {
  const issues: string[] = [];
  let checked = 0;
  const launchesBrowser = browserLaunchFinder(repoRoot, trackedFiles);
  for (const home of testHomes(repoRoot)) {
    const launchers = trackedFiles.filter(
      (file) => home.holds(file) && testSource.test(file) && launchesBrowser(file),
    );
    if (launchers.length === 0) continue;
    checked += 1;
    for (const launcher of launchers) {
      for (const declared of declaredHookTimeouts(
        launcher,
        readFileSync(join(repoRoot, launcher), 'utf8'),
      )) {
        if (declared < minimumBrowserTestTimeout) {
          issues.push(
            `${launcher} launches a browser and gives a hook a ${declared} ms timeout, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; raise it.`,
          );
        }
      }
    }
    const config = home.configs.find((candidate) => existsSync(join(repoRoot, candidate)));
    if (config === undefined) {
      issues.push(
        `${launchers[0]} launches a browser, but ${home.path} has no ${home.configs[0] ?? 'Vitest configuration'}; add one that sets test.testTimeout and test.hookTimeout to ${minimumBrowserTestTimeout}.`,
      );
      continue;
    }
    const run = inDeclaredOrder(await discover(repoRoot, home.root, config));
    const launching = new Set(launchers);
    for (const launcher of launchers.filter((file) => testFile.test(file))) {
      const projects = run.filter(({ file }) => file === launcher).map(({ project }) => project);
      if (projects.length === 0) {
        issues.push(
          `${config} does not run ${launcher}, which launches a browser, so its timeouts, warm-up and test group go unchecked; include it in exactly one project of ${config}.`,
        );
      } else if (projects.length > 1) {
        issues.push(
          `${config} runs ${launcher}, which launches a browser, ${projects.length} times, in projects ${projects.map((project) => project || '(root)').join(', ')}; include it in exactly one project, the one that warms the browser up.`,
        );
      }
    }
    const reported = new Set<string>();
    for (const spec of run.filter(({ file }) => launching.has(file))) {
      const where = spec.project === '' ? config : `${config} project ${spec.project}`;
      for (const setting of ['testTimeout', 'hookTimeout'] as const) {
        const given = spec[setting];
        const key = `${spec.project}\u0000${setting}`;
        if (given >= minimumBrowserTestTimeout || reported.has(key)) continue;
        reported.add(key);
        issues.push(
          `${where} runs ${spec.file} with test.${setting} at ${given} ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; set it to ${minimumBrowserTestTimeout}.`,
        );
      }
      if (
        !spec.globalSetup.includes(browserWarmUpSetup) &&
        !reported.has(`${spec.project}\u0000warm-up`)
      ) {
        reported.add(`${spec.project}\u0000warm-up`);
        issues.push(
          `${where} runs ${spec.file}, which launches a browser, without ${browserWarmUpSetup} in its test.globalSetup; add it, so the browser's one-off cold start on a fresh runner happens before any test's timeout starts.`,
        );
      }
      if (
        !(
          spec.setupFiles.includes(testTimeoutsSetup) &&
          spec.shortestTest >= minimumBrowserTestTimeout
        ) &&
        !reported.has(`${spec.project}\u0000test-timeouts`)
      ) {
        reported.add(`${spec.project}\u0000test-timeouts`);
        issues.push(
          `${where} runs ${spec.file}, which launches a browser, and lets its tests declare a timeout under ${minimumBrowserTestTimeout} ms; build its projects with projectsWithBrowserTestsApart, which refuses one.`,
        );
      }
      const neighbours = run.filter(
        (other) => other.groupOrder === spec.groupOrder && !launching.has(other.file),
      );
      const [first] = neighbours;
      if (first !== undefined) {
        issues.push(
          `${where} runs ${spec.file}, which launches a browser, in the same test group as ${neighbours.length === 1 ? 'a test file that does not' : `${neighbours.length} test files that do not`}, such as ${first.file}; move the browser tests into their own Vitest project with a sequence.groupOrder no other project shares, so the browser starts on a runner no other test is loading.`,
        );
      }
    }
  }
  return { issues, checked };
}

const requiredArgument = (index: number): string => {
  const value = process.argv[index];
  if (value === undefined)
    throw new Error(
      'check-browser-test-timeout: --plan takes a repository root, a test root and a Vitest config.',
    );
  return value;
};

if (process.argv[2] === '--plan') {
  process.stdout.write(
    JSON.stringify(
      await discoverInProcess(requiredArgument(3), requiredArgument(4), requiredArgument(5)),
    ),
  );
} else if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const repoRoot = realpathSync(resolve(dirname(scriptPath), '../..'));
  const trackedFiles = gitTrackedFiles(repoRoot);
  if (trackedFiles === null)
    throw new Error(`git ls-files could not list the tracked files of ${repoRoot}`);
  const { issues, checked } = await browserTestTimeoutIssues({
    repoRoot,
    trackedFiles,
  });
  if (issues.length) {
    process.stderr.write(`${issues.join('\n')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `Browser test timeout passed: ${checked} test homes that launch a browser hold their tests and hooks to ${minimumBrowserTestTimeout} ms or more, warm the browser up before their tests and start it in a test group of their own.\n`,
    );
  }
}
