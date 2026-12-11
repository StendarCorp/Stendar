import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import turboManifest from 'turbo/package.json' with { type: 'json' };
import { forEachChild, parse, type SyntaxNode } from 'unbash';
import { parseCLI } from 'vitest/node';
import { posixWord } from '../../control/src/contracts/shell-words.ts';
import { deriveCiWorkflows, workspaceManifests } from '../ci/repository-facts.ts';
import { isDirectInvocation, reportViolations } from './yaml-config.ts';

function trackedWorkflowScripts(root: string): Set<string> {
  const index = execFileSync('git', ['ls-files', '--stage', '-z'], { cwd: root, encoding: 'utf8' });
  const scripts = new Set<string>();
  for (const record of index.split('\0')) {
    const file = record.slice(record.indexOf('\t') + 1);
    if (record.startsWith('100755 ') || /\.(?:[cm]?[jt]sx?|sh|py)$/u.test(file)) scripts.add(file);
  }
  return scripts;
}

type Packages = ReadonlyMap<
  string,
  { readonly name: string; readonly scripts: Readonly<Record<string, string>> }
>;

function pnpmDirectories(words: string[], directory: string, packages: Packages): string[] {
  const filters: string[] = [];
  while (words[0]?.startsWith('-')) {
    const flag = words.shift()!;
    if (flag === '-w' || flag === '--workspace-root') directory = '.';
    if (flag === '-C' || flag === '--dir') directory = posix.join(directory, words.shift() ?? '.');
    if (flag.startsWith('--dir=')) directory = posix.join(directory, flag.slice(6));
    if (flag === '-F' || flag === '--filter') filters.push(words.shift() ?? '');
    if (flag.startsWith('--filter=')) filters.push(flag.slice(9));
  }
  return filters.length
    ? [...packages]
        .filter(([path, pkg]) =>
          filters.some((filter) =>
            filter.startsWith('./')
              ? posix.matchesGlob(path, posix.join(directory, filter))
              : posix.matchesGlob(pkg.name, filter) || pkg.name.split('/').at(-1) === filter,
          ),
        )
        .map(([path]) => path)
    : [directory];
}

const decodeTurboPlan = Schema.decodeUnknownSync(
  Schema.Struct({
    tasks: Schema.Array(
      Schema.Struct({
        directory: Schema.String,
        task: Schema.String,
        cliArguments: Schema.Array(Schema.String),
      }),
    ),
  }),
);

function turboPlanner(root: string) {
  const binary = fileURLToPath(
    new URL(turboManifest.bin.turbo, import.meta.resolve('turbo/package.json')),
  );
  const turbo = (args: string[], directory: string) =>
    execFileSync(process.execPath, [binary, ...args], {
      cwd: join(root, directory),
      encoding: 'utf8',
      env: { PATH: process.env.PATH, TURBO_TELEMETRY_DISABLED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  let valueOptions: Set<string> | undefined;
  const cache = new Map<string, ReturnType<typeof decodeTurboPlan>>();
  return (words: string[], directory: string) => {
    if (words[0] === 'run') words.shift();
    const separator = words.indexOf('--');
    const options = separator === -1 ? words : words.slice(0, separator);
    const tasks: string[] = [];
    const filters: string[] = [];
    for (let i = 0; i < options.length; i++) {
      const word = options[i]!;
      if (word === '--filter' || word === '-F') filters.push(options[++i] ?? '');
      else if (word.startsWith('--filter=')) filters.push(word.slice(9));
      else if (
        word.startsWith('-') &&
        !word.includes('=') &&
        options[i + 1] &&
        !options[i + 1]!.startsWith('-')
      ) {
        valueOptions ??= new Set(
          [...turbo(['run', '--help'], '.').matchAll(/^[ \t]*(?:-\w, )?(--[\w-]+) \[?</gmu)].map(
            (match) => match[1]!,
          ),
        );
        if (valueOptions.has(word)) i++;
      } else if (!word.startsWith('-') && /^[\w@/#.:-]+$/u.test(word)) tasks.push(word);
    }
    if (!tasks.length) throw new Error('Expected a literal Turbo task name');
    const planAllCandidateWorkspaces = filters.some((filter) => /[`$]/u.test(filter));
    const selectors = planAllCandidateWorkspaces
      ? []
      : filters.map((filter) => '--filter=' + filter);
    const args = [
      'run',
      ...tasks,
      ...selectors,
      '--dry=json',
      ...words.slice(separator === -1 ? words.length : separator),
    ];
    const key = JSON.stringify([directory, args]);
    let plan = cache.get(key);
    if (!plan) {
      plan = decodeTurboPlan(JSON.parse(turbo(args, directory)));
      cache.set(key, plan);
    }
    return plan.tasks;
  };
}

export function workflowScriptReferences(
  run: string,
  workingDirectory: string,
  scripts: ReadonlySet<string>,
  packages: Packages = new Map(),
  planTurbo?: ReturnType<typeof turboPlanner>,
): string[] {
  const files = new Set<string>();
  const active = new Set<string>();
  function scan(command: string, dir: string): void {
    function visit(node: SyntaxNode): void {
      if (node.type === 'Command' && node.name)
        launch(
          [
            node.name.value,
            ...node.args.map((arg) => (arg.type === 'Word' ? arg.value : arg.text)),
          ],
          dir,
        );
      forEachChild(node, visit);
    }
    visit(parse(command));
  }
  function runScript(path: string, script: string, args: readonly string[]): void {
    const manifest = packages.get(path);
    const body = manifest && Object.hasOwn(manifest.scripts, script) && manifest.scripts[script];
    const key = path + '/' + script;
    if (body && !active.has(key)) {
      active.add(key);
      scan([body, ...args.map(posixWord)].join(' '), path);
      active.delete(key);
    }
  }
  function launch(words: string[], dir: string): void {
    let command = words.shift();
    if (command === 'env' || command === 'exec' || command === 'command') {
      while (words[0] && /^(?:[A-Za-z_]\w*=|-)/u.test(words[0])) words.shift();
      launch(words, dir);
      return;
    }
    if (command === 'corepack') command = words.shift();
    if (command === 'pnpm') {
      const dirs = pnpmDirectories(words, dir, packages);
      if (words[0] === 'exec') {
        for (const path of dirs) launch(words.slice(1), path);
        return;
      }
      const explicit = words[0] === 'run' || words[0] === 'run-script';
      if (explicit) words.shift();
      const script = words.shift();
      if (!script) return;
      for (const path of dirs) {
        if (
          !explicit &&
          script === 'turbo' &&
          !Object.hasOwn(packages.get(path)?.scripts ?? {}, script)
        )
          launch([script, ...words], path);
        else runScript(path, script, words);
      }
      return;
    }
    if (command === 'turbo') {
      for (const task of planTurbo?.(words, dir) ?? [])
        runScript(task.directory || '.', task.task, task.cliArguments);
      return;
    }
    if (command === 'node' && words[0] === '--run' && words[1]) {
      runScript(dir, words[1], words[2] === '--' ? words.slice(3) : []);
      return;
    }
    let operands: (string | undefined)[];
    if (command === 'vitest') {
      const { options, filter } = parseCLI([command, ...words]);
      operands = options.config ? [options.config, ...filter] : filter;
    } else if (command === 'stryker' && words[0] === 'run') {
      operands = [words[1]];
    } else if (command === 'node' || command === 'tsx') {
      operands = [];
      for (let i = 0; i < words.length; i++) {
        const word = words[i]!;
        if (word === '-r' || word === '--import' || word === '--require') operands.push(words[++i]);
        else if (/^--(?:import|require)=/u.test(word))
          operands.push(word.slice(word.indexOf('=') + 1));
        else if (['-p', '--print', '-e', '--eval'].includes(word)) break;
        else if (!word.startsWith('-')) {
          operands.push(word);
          break;
        }
      }
    } else if (command && /^(?:bash|sh|python3?|source|\.)$/u.test(command)) {
      operands = [words.find((word) => !word.startsWith('-'))];
    } else {
      operands = [command];
    }
    for (const operand of operands) {
      if (!operand) continue;
      const file = posix.join(dir, operand);
      if (scripts.has(file)) files.add(file);
      else if (command === 'vitest' && /[*?[]/u.test(file))
        for (const candidate of scripts)
          if (posix.matchesGlob(candidate, file)) files.add(candidate);
    }
  }
  scan(run, posix.normalize(workingDirectory));
  return [...files];
}

export function workflowScriptInventoryIssues(root: string): string[] {
  const { protectedPaths } = Schema.decodeUnknownSync(
    Schema.Struct({ protectedPaths: Schema.Array(Schema.String) }),
  )(JSON.parse(readFileSync(join(root, 'scripts/security/policy-root.json'), 'utf8')));
  const scripts = trackedWorkflowScripts(root);
  const packages = workspaceManifests(root);
  const planTurbo = turboPlanner(root);
  const missing = new Set<string>();
  for (const { jobs } of deriveCiWorkflows(root)) {
    for (const { steps } of jobs) {
      for (const { run, workingDirectory } of steps) {
        for (const file of workflowScriptReferences(
          run ?? '',
          workingDirectory ?? '.',
          scripts,
          packages,
          planTurbo,
        )) {
          if (!protectedPaths.some((glob) => posix.matchesGlob(file, glob))) missing.add(file);
        }
      }
    }
  }
  return [...missing]
    .sort()
    .map(
      (file) =>
        `${file}: workflow-launched script is missing from scripts/security/policy-root.json`,
    );
}

if (isDirectInvocation(import.meta.url))
  reportViolations(workflowScriptInventoryIssues(process.cwd()));
