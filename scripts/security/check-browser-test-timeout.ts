import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { fieldOf, textOf } from '../ci/unknown-fields.ts';
import {
  enumerateWorkspacePackages,
  gitTrackedFiles,
} from '../open-source/check-readiness-classifications.ts';

const scriptPath = fileURLToPath(import.meta.url);

export const minimumBrowserTestTimeout = 30_000;

export const sharedChromeLauncher = 'tests/chrome.ts';

const vitestDefaults = { testTimeout: 5_000, hookTimeout: 10_000 };

interface TestHome {
  readonly path: string;
  readonly holds: (file: string) => boolean;
  readonly configs: readonly string[];
}

interface ConfiguredTimeouts {
  readonly testTimeout: unknown;
  readonly hookTimeout: unknown;
}

const configExtensions = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'];

const testSource = /(?:^|\/)tests?\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

const sharedLauncherImport = new RegExp(
  `from '(?:\\.{1,2}/)+${sharedChromeLauncher.replace(/\.ts$/u, '\\.js')}'`,
  'u',
);

const browserDriver = /from '(?:playwright|playwright-core|puppeteer|puppeteer-core)'/u;

const launchCall = /\.launch\s*\(/u;

const namedLaunch = /\b(?:chromium|firefox|webkit|puppeteer|browserType)\s*\.\s*launch\s*\(/u;

const launchesBrowser = (source: string): boolean =>
  sharedLauncherImport.test(source) ||
  source.includes('--headless') ||
  namedLaunch.test(source) ||
  (browserDriver.test(source) && launchCall.test(source));

const timeoutHolders = new Set([
  'it',
  'test',
  'describe',
  'suite',
  'beforeAll',
  'beforeEach',
  'afterAll',
  'afterEach',
]);

const calledName = (expression: ts.Expression): string | undefined => {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return calledName(expression.expression);
  if (ts.isCallExpression(expression)) return calledName(expression.expression);
  return undefined;
};

const literalMilliseconds = (node: ts.Node): number | undefined =>
  ts.isNumericLiteral(node) ? Number(node.text.replaceAll('_', '')) : undefined;

const declaredTimeouts = (file: string, source: string): number[] => {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declared: number[] = [];
  const read = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && timeoutHolders.has(calledName(node.expression) ?? '')) {
      for (const argument of node.arguments) {
        const direct = literalMilliseconds(argument);
        if (direct !== undefined) declared.push(direct);
        if (!ts.isObjectLiteralExpression(argument)) continue;
        for (const property of argument.properties) {
          if (!ts.isPropertyAssignment(property)) continue;
          if (property.name.getText(parsed) !== 'timeout') continue;
          const given = literalMilliseconds(property.initializer);
          if (given !== undefined) declared.push(given);
        }
      }
    }
    ts.forEachChild(node, read);
  };
  read(parsed);
  return declared;
};

const configuredTimeouts = async (configPath: string): Promise<ConfiguredTimeouts> => {
  const loaded: unknown = await import(pathToFileURL(configPath).href);
  const exported = fieldOf(loaded, 'default');
  const produced: unknown =
    typeof exported === 'function'
      ? Reflect.apply(exported, undefined, [{ command: 'serve', mode: 'test' }])
      : undefined;
  const config: unknown = typeof exported === 'function' ? await produced : exported;
  const test = fieldOf(config, 'test');
  return {
    testTimeout: fieldOf(test, 'testTimeout'),
    hookTimeout: fieldOf(test, 'hookTimeout'),
  };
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
    holds: (file: string) => file.startsWith(`${packagePath}/`),
    configs: configExtensions.map((extension) => `${packagePath}/vitest.config.${extension}`),
  }));
  const integrationConfig = integrationConfigOf(repoRoot);
  return [
    ...homes,
    {
      path: '.',
      holds: (file: string) => !homes.some((home) => home.holds(file)),
      configs: integrationConfig === undefined ? [] : [integrationConfig],
    },
  ];
}

export async function browserTestTimeoutIssues({
  repoRoot,
  trackedFiles,
}: {
  readonly repoRoot: string;
  readonly trackedFiles: readonly string[];
}): Promise<{ issues: string[]; checked: number }> {
  const issues: string[] = [];
  let checked = 0;
  for (const home of testHomes(repoRoot)) {
    const launchers = trackedFiles.filter(
      (file) =>
        home.holds(file) &&
        testSource.test(file) &&
        launchesBrowser(readFileSync(join(repoRoot, file), 'utf8')),
    );
    if (launchers.length === 0) continue;
    checked += 1;
    for (const launcher of launchers) {
      for (const declared of declaredTimeouts(
        launcher,
        readFileSync(join(repoRoot, launcher), 'utf8'),
      )) {
        if (declared < minimumBrowserTestTimeout) {
          issues.push(
            `${launcher} launches a browser and declares a ${declared} ms timeout, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; raise it.`,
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
    const declared = await configuredTimeouts(join(repoRoot, config));
    for (const setting of ['testTimeout', 'hookTimeout'] as const) {
      const given = declared[setting];
      if (given === undefined) {
        issues.push(
          `${launchers[0]} launches a browser, so ${config} must set test.${setting} instead of relying on Vitest's ${vitestDefaults[setting]} ms default; set it to ${minimumBrowserTestTimeout}.`,
        );
      } else if (Number(given) < minimumBrowserTestTimeout) {
        issues.push(
          `${config} sets test.${setting} to ${textOf(given)} ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; raise it.`,
        );
      }
    }
  }
  return { issues, checked };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const repoRoot = realpathSync(resolve(dirname(scriptPath), '../..'));
  const trackedFiles = gitTrackedFiles(repoRoot);
  if (trackedFiles === null)
    throw new Error(`git ls-files could not list the tracked files of ${repoRoot}`);
  const { issues, checked } = await browserTestTimeoutIssues({ repoRoot, trackedFiles });
  if (issues.length) {
    process.stderr.write(`${issues.join('\n')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `Browser test timeout passed: ${checked} test homes that launch a browser hold every test, hook and suite timeout at or above ${minimumBrowserTestTimeout} ms.\n`,
    );
  }
}
