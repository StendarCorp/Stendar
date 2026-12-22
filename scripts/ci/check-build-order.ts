import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path, { join, matchesGlob, relative, resolve } from 'node:path';

import { Schema } from 'effect';
import { load } from 'js-yaml';

import { posixWords } from '../../control/src/contracts/shell-words.ts';

const strings = Schema.Array(Schema.String);
const taskSchema = Schema.Struct({
  taskId: Schema.String,
  task: Schema.String,
  directory: Schema.String,
  command: Schema.String,
  outputs: Schema.NullOr(strings),
  dependencies: strings,
});
type Task = typeof taskSchema.Type;

const decodePlan = Schema.decodeUnknownSync(Schema.Struct({ tasks: Schema.Array(taskSchema) }));
const decodeTurbo = Schema.decodeUnknownSync(
  Schema.Struct({ tasks: Schema.Record(Schema.String, Schema.Unknown) }),
);
const decodeLockfile = Schema.decodeUnknownSync(
  Schema.Struct({ importers: Schema.Record(Schema.String, Schema.Unknown) }),
);
const decodeManifest = Schema.decodeUnknownSync(
  Schema.Struct({ scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
);

const maxBuffer = 2 ** 28;
const runsCompiler = (command: string): boolean => /\btsc\b/u.test(command);

function waitsFor(taskId: string, tasks: ReadonlyMap<string, Task>): ReadonlySet<string> {
  const waited = new Set<string>();
  const visit = (id: string): void => {
    for (const dependency of tasks.get(id)?.dependencies ?? []) {
      if (waited.has(dependency)) continue;
      waited.add(dependency);
      visit(dependency);
    }
  };
  visit(taskId);
  return waited;
}

async function filesRead(root: string, task: Task, env: NodeJS.ProcessEnv): Promise<string[]> {
  const split = posixWords(task.command);
  const words: readonly string[] = split.kind === 'words' ? split.words : [];
  if (words[0] !== 'tsc') {
    throw new Error(
      `${task.taskId} runs "${task.command}". Use a single tsc command, so the compiler can list the files it reads.`,
    );
  }
  const stdout = await new Promise<string>((listed, failed) => {
    execFile(
      'corepack',
      ['pnpm', 'exec', ...words, '--listFilesOnly'],
      { cwd: join(root, task.directory), env, maxBuffer },
      (cause, output) => {
        if (cause === null) listed(output);
        else
          failed(
            new Error(`The compiler cannot list the files of ${task.taskId}. ${output}`, { cause }),
          );
      },
    );
  });
  const files = stdout
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((file) => relative(root, file).split(path.sep).join('/'))
    .filter((file) => !file.startsWith('../') && !file.startsWith('node_modules/.pnpm/'));
  if (files.length === 0) {
    throw new Error(`The compiler listed no repository file for ${task.taskId}.`);
  }
  return files;
}

export async function checkBuildOrder(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly typechecks: readonly string[]; readonly problems: readonly string[] }> {
  const options = { cwd: root, env, maxBuffer, encoding: 'utf8' } as const;
  const text = (file: string): string => readFileSync(join(root, file), 'utf8');
  const turbo = (...args: readonly string[]): string =>
    execFileSync('corepack', ['pnpm', 'exec', 'turbo', 'run', ...args], options);

  const names = Object.keys(decodeTurbo(JSON.parse(text('turbo.json'))).tasks);
  const plan = decodePlan(
    JSON.parse(turbo(...new Set(names.map((name) => name.replace(/^.*#/u, ''))), '--dry=json')),
  ).tasks;
  const tasks = new Map(plan.map((task) => [task.taskId, task]));
  const existing = plan.filter(({ command }) => command !== '<NONEXISTENT>');
  const builds = existing.filter(({ outputs }) => outputs !== null && outputs.length > 0);
  const typechecks = existing.filter(
    (task) =>
      !builds.includes(task) && (task.task.startsWith('typecheck') || runsCompiler(task.command)),
  );
  if (builds.length === 0 || typechecks.length === 0) {
    throw new Error(
      `The turbo plan holds ${builds.length} build and ${typechecks.length} typecheck tasks, so there is no order to check.`,
    );
  }

  const problems = Object.keys(decodeLockfile(load(text('pnpm-lock.yaml'))).importers).flatMap(
    (importer) => {
      const manifest = join(importer, 'package.json').split(path.sep).join('/');
      return Object.entries(decodeManifest(JSON.parse(text(manifest))).scripts ?? {})
        .filter(([, command]) => runsCompiler(command))
        .filter(
          ([script]) =>
            !existing.some(
              ({ task, directory }) => task === script && join(directory, '.') === join(importer),
            ),
        )
        .map(
          ([script]) =>
            `${manifest}: the ${script} script runs tsc, but turbo does not plan it. Add the task to turbo.json.`,
        );
    },
  );

  turbo(...new Set(builds.map(({ task }) => task)), '--output-logs=errors-only');
  const authored = new Set(
    execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], options).split('\0'),
  );
  const queue = [...typechecks];
  const check = async (): Promise<void> => {
    for (let task = queue.pop(); task; task = queue.pop()) {
      const waited = waitsFor(task.taskId, tasks);
      const reported = new Set<string>();
      for (const file of await filesRead(root, task, env)) {
        if (authored.has(file)) continue;
        const build = builds.find(({ directory, outputs }) =>
          outputs?.some((output) => matchesGlob(file, join(directory, output))),
        );
        if (build === undefined) {
          problems.push(
            `${task.taskId} reads ${file}, which is not in the repository and which no turbo task declares as an output.`,
          );
        } else if (!waited.has(build.taskId) && !reported.has(build.taskId)) {
          reported.add(build.taskId);
          problems.push(
            `${task.taskId} reads ${file} without waiting for ${build.taskId}. Declare ${build.taskId.replace(/#.*$/u, '')} in ${join(task.directory, 'package.json')}.`,
          );
        }
      }
    }
  };
  await Promise.all(Array.from({ length: availableParallelism() }, check));
  return { typechecks: typechecks.map(({ taskId }) => taskId), problems: problems.toSorted() };
}

if (import.meta.main) {
  const { typechecks, problems } = await checkBuildOrder(resolve(import.meta.dirname, '../..'));
  if (problems.length > 0) {
    process.stderr.write(`${problems.join('\n')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `Build order passed: ${typechecks.length} typecheck tasks wait for every build whose files they read.\n`,
    );
  }
}
