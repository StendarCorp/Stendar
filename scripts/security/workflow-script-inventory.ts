import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import turboManifest from 'turbo/package.json' with { type: 'json' };
import { forEachChild, parse, type SyntaxNode } from 'unbash';
import { parseCLI } from 'vitest/node';
import { posixWord } from '../../control/src/contracts/shell-words.ts';
import { deriveCiWorkflows, workspaceManifests } from '../ci/repository-facts.ts';
import { isDirectInvocation, reportViolations } from './yaml-config.ts';

function trackedWorkflowFiles(root: string) {
  const index = execFileSync('git', ['ls-files', '--stage', '-z'], { cwd: root, encoding: 'utf8' });
  const scripts = new Set<string>();
  const manifestDirectories = new Set<string>();
  for (const record of index.split('\0')) {
    const file = record.slice(record.indexOf('\t') + 1);
    if (posix.basename(file) === 'package.json') manifestDirectories.add(posix.dirname(file));
    if (record.startsWith('100755 ') || /\.(?:[cm]?[jt]sx?|sh|py)$/u.test(file)) scripts.add(file);
  }
  return { scripts, manifestDirectories };
}

type Packages = ReadonlyMap<
  string,
  { readonly name: string; readonly scripts: Readonly<Record<string, string>> }
>;

function pnpmInvocation(words: string[], directory: string, packages: Packages) {
  const filters: string[] = [];
  let recursive = false;
  let explicit = false;
  while (
    words[0]?.startsWith('-') ||
    (!explicit && ['run', 'run-script', 'recursive'].includes(words[0] ?? ''))
  ) {
    const flag = words.shift()!;
    if (flag === '--') break;
    if (flag === 'run' || flag === 'run-script') explicit = true;
    else if (flag === '-r' || flag === '--recursive' || flag === 'recursive') recursive = true;
    else if (flag === '-w' || flag === '--workspace-root') directory = '.';
    else if (flag === '-C' || flag === '--dir' || flag.startsWith('--dir=')) {
      const path = flag.startsWith('--dir=') ? flag.slice(6) : words.shift();
      if (!path || /[`$]/u.test(path)) throw new Error('Expected a literal pnpm directory');
      directory = posix.join(directory, path);
    } else if (flag === '-F' || flag === '--filter' || flag.startsWith('--filter=')) {
      const filter = flag.startsWith('--filter=') ? flag.slice(9) : words.shift();
      if (!filter) throw new Error('Expected a pnpm workspace filter');
      if (filter.includes('${{') && !filter.includes('}}'))
        throw new Error('Unresolved pnpm workspace expression; quote the filter');
      filters.push(filter);
    } else if (flag === '--reporter') {
      if (!words.shift()) throw new Error('Expected a pnpm reporter value');
    } else if (!flag.startsWith('--reporter=')) throw new Error('Unresolved pnpm option ' + flag);
  }
  const dynamicSelection = filters.some(
    (filter) => filter.includes('...') || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u.test(filter),
  );
  const dirs =
    recursive || dynamicSelection
      ? [...packages.keys()]
      : filters.length
        ? [...packages]
            .filter(([, pkg]) =>
              filters.some(
                (filter) => pkg.name === filter || pkg.name.split('/').at(-1) === filter,
              ),
            )
            .map(([path]) => path)
        : [directory];
  return { dirs, explicit };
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
      } else if (!word.startsWith('-')) {
        if (!/^[\w@/#.:-]+$/u.test(word)) throw new Error('Expected a literal Turbo task name');
        tasks.push(word);
      }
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

export interface VitestRun {
  readonly config: string | undefined;
  readonly filters: readonly string[];
  readonly timeouts: readonly number[];
  readonly heldOutput: boolean;
}

export interface TestCommandReader {
  readonly mentionsTests: (text: string) => boolean;
  readonly onRun: (run: VitestRun) => void;
}

const dynamicWord = /[$`]/u;
const fileOutput = new Set(['>', '>>', '>|', '&>', '&>>']);
const capturedNodes = new Set(['CommandExpansion', 'ProcessSubstitution', 'Pipeline']);

const sendsOutputAway = (node: SyntaxNode): boolean =>
  capturedNodes.has(node.type) ||
  ((node.type === 'Command' || node.type === 'Redirected') &&
    node.redirects.some(
      (redirect) => redirect.type === 'Redirect' && fileOutput.has(redirect.operator),
    ));

const turboStreams = '--log-order=stream --log-prefix=none';

const turboHoldsOutput = (words: readonly string[]): boolean =>
  words
    .slice(0, words.includes('--') ? words.indexOf('--') : undefined)
    .filter((word) => /^--(?:log-order|log-prefix|output-logs|ui)\b/u.test(word))
    .sort()
    .join(' ') !== turboStreams;

export function workflowScriptReferences(
  run: string,
  workingDirectory: string,
  scripts: ReadonlySet<string>,
  packages: Packages = new Map(),
  planTurbo?: ReturnType<typeof turboPlanner>,
  scriptsAt = (directory: string) => packages.get(directory)?.scripts,
  tests?: TestCommandReader,
): string[] {
  const files = new Set<string>();
  const mentionsTests = tests?.mentionsTests(run) === true;
  let vitestRuns = 0;
  let heldOutput = false;
  const active = new Set<string>();
  const dynamicDirectory = /[$`*?[]|(?:^|\/)~(?:\/|$)/u;
  function nearestManifest(directory: string) {
    if (
      dynamicDirectory.test(directory) ||
      posix.isAbsolute(directory) ||
      directory === '..' ||
      directory.startsWith('../')
    )
      return;
    for (let owner = directory; ; owner = posix.dirname(owner)) {
      const entries = scriptsAt(owner);
      if (entries) return { owner, entries };
      if (owner === '.') return;
    }
  }
  function scan(command: string, dir: string): void {
    function visit(node: SyntaxNode, dirs: string[]): string[] {
      const heldOutside = heldOutput;
      heldOutput ||= sendsOutputAway(node);
      const after = follow(node, dirs);
      heldOutput = heldOutside;
      return after;
    }
    function follow(node: SyntaxNode, dirs: string[]): string[] {
      if (node.type === 'Command' && node.name) {
        forEachChild(node, (child) => {
          visit(child, dirs);
        });
        const args = node.args.map((arg) => (arg.type === 'Word' ? arg.value : arg.text));
        if (node.name.value === 'cd') {
          while (['--', '-L', '-P'].includes(args[0] ?? '')) args.shift();
          if (args.length > 1) throw new Error('Unresolved cd arguments');
          const target = args[0] === '-' ? '$OLDPWD' : (args[0] ?? '$HOME');
          return dirs.map((from) => (posix.isAbsolute(target) ? target : posix.join(from, target)));
        }
        const words = [node.name.value, ...args];
        for (const from of dirs) {
          const runsBefore = vitestRuns;
          launch([...words], from);
          if (vitestRuns === runsBefore && words.some((word) => tests?.mentionsTests(word)))
            throw new Error('Unresolved test command ' + words.join(' '));
        }
        return dirs;
      }
      const alternatives =
        ['If', 'Elif', 'Case', 'While', 'For', 'ArithmeticFor', 'Select'].includes(node.type) ||
        (node.type === 'AndOr' && node.operators.includes('||'));
      const shared =
        alternatives ||
        ['Script', 'CompoundList', 'BraceGroup', 'Redirected', 'CaseItem', 'AndOr'].includes(
          node.type,
        ) ||
        (node.type === 'Statement' && !node.background);
      let next = dirs;
      forEachChild(node, (child) => {
        const after = visit(child, shared ? next : dirs);
        next = alternatives ? [...new Set([...next, ...after])] : after;
      });
      if (node.type === 'AndOr') return [...new Set([...dirs, ...next])];
      return shared ? next : dirs;
    }
    visit(parse(command), [dir]);
  }
  function runScript(path: string, script: string, args: readonly string[]): void {
    if (dynamicDirectory.test(path)) throw new Error('Unresolved working directory for ' + script);
    const manifest = nearestManifest(path);
    if (!manifest || !Object.hasOwn(manifest.entries, script)) return;
    const body = manifest.entries[script];
    const key = manifest.owner + '/' + script;
    if (body && !active.has(key)) {
      active.add(key);
      scan([body, ...args.map(posixWord)].join(' '), manifest.owner);
      active.delete(key);
    }
  }
  function launch(words: string[], dir: string, pnpmExecutable = false): void {
    let command = words.shift();
    if (command === 'env') {
      while (words.length) {
        const word = words[0]!;
        if (word === '-u' || word === '--unset') words.splice(0, 2);
        else if (
          /^(?:[A-Za-z_]\w*=|--unset=)/u.test(word) ||
          word === '-i' ||
          word === '--ignore-environment'
        )
          words.shift();
        else if (word === '--') {
          words.shift();
          break;
        } else if (word.startsWith('-')) throw new Error('Unresolved env option ' + word);
        else break;
      }
      launch(words, dir, pnpmExecutable);
      return;
    }
    if (command === 'exec' || command === 'command') {
      while (words[0] && /^(?:[A-Za-z_]\w*=|-)/u.test(words[0])) words.shift();
      launch(words, dir, pnpmExecutable);
      return;
    }
    if (command === 'corepack' || (command === 'sfw' && words[0] === 'pnpm'))
      command = words.shift();
    if (command === 'pnpm') {
      const { dirs, explicit } = pnpmInvocation(words, dir, packages);
      if (!explicit && words[0] === 'exec') {
        for (const path of dirs) launch(words.slice(1), path, true);
        return;
      }
      const script = words.shift();
      if (!script) return;
      if (tests && dynamicWord.test(script)) throw new Error('Unresolved pnpm script ' + script);
      if (!explicit && (script === 'install' || script === 'i')) {
        if (
          words.includes('--ignore-scripts') &&
          words.every((word) => ['--ignore-scripts', '--frozen-lockfile'].includes(word))
        )
          return;
        runScript('.', 'pnpm:devPreinstall', []);
        for (const path of new Set([...packages.keys(), ...dirs])) {
          for (const hook of [
            'preinstall',
            'install',
            'postinstall',
            'prepublish',
            'preprepare',
            'prepare',
            'postprepare',
          ])
            runScript(path, hook, []);
        }
        return;
      }
      const packageScript =
        explicit ||
        dirs.some((path) => Object.hasOwn(nearestManifest(path)?.entries ?? {}, script));
      if (!packageScript && ['audit', 'store'].includes(script)) return;
      if (dirs.some((path) => dynamicDirectory.test(path)))
        throw new Error('Unresolved working directory for pnpm ' + script);
      for (const path of dirs) {
        if (packageScript) runScript(path, script, words);
        else launch([script, ...words], path, true);
      }
      return;
    }
    if (command === 'turbo') {
      const heldOutside = heldOutput;
      heldOutput ||= turboHoldsOutput(words);
      for (const task of planTurbo?.(words, dir) ?? [])
        runScript(task.directory || '.', task.task, task.cliArguments);
      heldOutput = heldOutside;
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
      vitestRuns += 1;
      if (tests && (options.root !== undefined || options.dir !== undefined))
        throw new Error('Unresolved Vitest root in ' + words.join(' '));
      tests?.onRun({
        config: typeof options.config === 'string' ? posix.join(dir, options.config) : undefined,
        filters: filter.map((word) => posix.join(dir, word)),
        timeouts: [options.testTimeout, options.hookTimeout].filter((value) => value !== undefined),
        heldOutput,
      });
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
    } else if (command === 'bash' || command === 'sh') {
      let commandString = false;
      let stdin = false;
      while (words[0] && /^[-+]/u.test(words[0])) {
        const option = words.shift()!;
        if (option === '--' || option === '-') break;
        if (/^[-+][oO]$/u.test(option)) words.shift();
        else if (/^\+[abefhiklmnprtuvxBCEHPT]+$/u.test(option)) continue;
        else if (/^-[abcefhiklmnprstuvxBCEHPT]+$/u.test(option)) {
          commandString ||= option.includes('c');
          stdin ||= option.includes('s');
        } else throw new Error('Unresolved shell option ' + option);
      }
      if (commandString) {
        const body = words[0];
        if (!body || /[`$]/u.test(body)) throw new Error('Unresolved shell command string');
        scan(body, dir);
        return;
      }
      if (stdin || !words[0] || ['/dev/stdin', '/dev/fd/0'].includes(words[0]))
        throw new Error(
          'Unresolved shell input; name the script or supply a literal command string',
        );
      operands = [words[0]];
    } else if (command && /^(?:python3?|source|\.)$/u.test(command)) {
      operands = [words.find((word) => !word.startsWith('-'))];
    } else {
      if (mentionsTests && command && dynamicWord.test(command))
        throw new Error('Unresolved command ' + command);
      if (pnpmExecutable && command && !scripts.has(posix.join(dir, command)))
        throw new Error('Unresolved pnpm executable ' + command);
      operands = [command];
    }
    for (const operand of operands) {
      if (!operand) continue;
      if (dynamicDirectory.test(dir)) {
        const suffix = posix.normalize(operand);
        if ([...scripts].some((path) => path === suffix || path.endsWith('/' + suffix)))
          throw new Error('Unresolved working directory for ' + operand);
      }
      const file = posix.join(dir, operand);
      if (scripts.has(file)) files.add(file);
      else if (command === 'vitest' && /[*?[]/u.test(file))
        for (const candidate of scripts)
          if (posix.matchesGlob(candidate, file)) files.add(candidate);
    }
  }
  scan(run, posix.normalize(workingDirectory));
  if (mentionsTests && vitestRuns === 0)
    throw new Error('Unresolved test command in ' + run.trim());
  return [...files];
}

export function workflowScriptReader(
  root: string,
): (run: string, workingDirectory: string, tests?: TestCommandReader) => string[] {
  const { scripts, manifestDirectories } = trackedWorkflowFiles(root);
  const packages = workspaceManifests(root);
  const scriptTables = new Map([...packages].map(([path, pkg]) => [path, pkg.scripts]));
  const decodeScripts = Schema.decodeUnknownSync(
    Schema.Struct({ scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
  );
  function scriptsAt(directory: string) {
    if (!scriptTables.has(directory) && manifestDirectories.has(directory)) {
      const file = join(root, directory, 'package.json');
      if (!lstatSync(file).isFile())
        throw new Error('Expected a regular package manifest at ' + directory);
      scriptTables.set(
        directory,
        decodeScripts(JSON.parse(readFileSync(file, 'utf8'))).scripts ?? {},
      );
    }
    return scriptTables.get(directory);
  }
  const planTurbo = turboPlanner(root);
  return (run, workingDirectory, tests) =>
    workflowScriptReferences(run, workingDirectory, scripts, packages, planTurbo, scriptsAt, tests);
}

export function workflowScriptInventoryIssues(root: string): string[] {
  const { protectedPaths } = Schema.decodeUnknownSync(
    Schema.Struct({ protectedPaths: Schema.Array(Schema.String) }),
  )(JSON.parse(readFileSync(join(root, 'scripts/security/policy-root.json'), 'utf8')));
  const readScripts = workflowScriptReader(root);
  const missing = new Set<string>();
  const unresolved: string[] = [];
  for (const workflow of deriveCiWorkflows(root)) {
    for (const job of workflow.jobs) {
      for (const [index, step] of job.steps.entries()) {
        try {
          for (const file of readScripts(step.run ?? '', step.workingDirectory ?? '.')) {
            if (!protectedPaths.some((glob) => posix.matchesGlob(file, glob))) missing.add(file);
          }
        } catch (error) {
          const location = `${workflow.path} (${job.id}, ${step.name ?? 'step ' + (index + 1)})`;
          unresolved.push(`${location}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }
  return [...missing]
    .sort()
    .map(
      (file) =>
        `${file}: workflow-launched script is missing from scripts/security/policy-root.json`,
    )
    .concat(unresolved);
}

if (isDirectInvocation(import.meta.url))
  reportViolations(workflowScriptInventoryIssues(process.cwd()));
