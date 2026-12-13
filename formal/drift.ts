#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((part: unknown) => typeof part === 'string');
}

export function decodeModelRegistry(source: string) {
  const entries: unknown = JSON.parse(source);
  if (!Array.isArray(entries)) throw new Error('Expected an array of formal model registrations');
  const registered = new Set<string>();
  return entries.map((entry: unknown) => {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      !('model' in entry) ||
      typeof entry.model !== 'string' ||
      !/^formal\/[A-Za-z][A-Za-z0-9_]*\.tla$/u.test(entry.model) ||
      !('paths' in entry) ||
      !strings(entry.paths) ||
      !('configurations' in entry) ||
      !strings(entry.configurations) ||
      !entry.configurations.every((name) => /^[a-z0-9][a-z0-9-]*$/u.test(name))
    )
      throw new Error('Invalid formal model registration');
    for (const name of entry.configurations) {
      if (registered.has(name)) throw new Error('Duplicate model configuration: ' + name);
      registered.add(name);
    }
    const expected = 'violations' in entry ? entry.violations : {};
    if (expected === null || typeof expected !== 'object' || Array.isArray(expected))
      throw new Error('Expected a map of reproduced violations');
    const violations: Record<string, string> = {};
    for (const [name, property] of Object.entries(expected)) {
      if (
        !entry.configurations.includes(name) ||
        !name.startsWith('repro-') ||
        typeof property !== 'string' ||
        !/^[A-Za-z][A-Za-z0-9_]*$/u.test(property)
      )
        throw new Error('Invalid expected violation for ' + name);
      violations[name] = property;
    }
    for (const name of entry.configurations)
      if (name.startsWith('repro-') && !Object.hasOwn(violations, name))
        throw new Error('Missing expected violation for ' + name);
    return {
      model: entry.model,
      paths: entry.paths,
      configurations: entry.configurations,
      violations,
    };
  });
}

export const MODELS = decodeModelRegistry(
  readFileSync(new URL('models.json', import.meta.url), 'utf8'),
);

export const MODELLED_PATHS: readonly string[] = MODELS.flatMap((entry) => entry.paths);

export const MODEL_PATHS: readonly string[] = MODELS.map((entry) => entry.model);

const TRAILER = /^Model-Unchanged:\s*\S/mu;

const git = (args: readonly string[]): string => execFileSync('git', args, { encoding: 'utf8' });

export const driftProblem = ({
  changedPaths,
  commitMessages,
}: {
  readonly changedPaths: readonly string[];
  readonly commitMessages: readonly string[];
}): string | null => {
  if (commitMessages.some((message) => TRAILER.test(message))) return null;
  const stale = MODELS.flatMap(({ model, paths }) => {
    const modelled = changedPaths.filter((path) =>
      paths.some((modelledPath) => modelledPath === path),
    );
    return modelled.length === 0 || changedPaths.includes(model) ? [] : [{ model, modelled }];
  });
  if (stale.length === 0) return null;
  return [
    ...stale.flatMap(({ model, modelled }) => [
      `This change touches modelled code but not ${model}:`,
      ...modelled.map((path) => `  ${path}`),
    ]),
    `Update the model in the same change, or add a "Model-Unchanged: <reason>"`,
    `trailer to a commit when the model still describes the code.`,
  ].join('\n');
};

const main = () => {
  const [base, head] = process.argv.slice(2);
  if (base === undefined || head === undefined) {
    throw new Error('usage: node formal/drift.ts <base> <head>');
  }
  const missing = [...MODELLED_PATHS, ...MODEL_PATHS].filter((path) => !existsSync(path));
  if (missing.length > 0) {
    console.error(`formal/drift.ts names files that no longer exist: ${missing.join(', ')}`);
    process.exitCode = 1;
    return;
  }
  const changedPaths = git(['diff', '--name-only', `${base}...${head}`])
    .split('\n')
    .filter((path) => path.length > 0);
  const commitMessages = git(['log', '--format=%B%x00', `${base}..${head}`])
    .split('\0')
    .map((message) => message.trim())
    .filter((message) => message.length > 0);
  const problem = driftProblem({ changedPaths, commitMessages });
  if (problem !== null) {
    console.error(problem);
    process.exitCode = 1;
    return;
  }
  console.log('model drift check passed');
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
