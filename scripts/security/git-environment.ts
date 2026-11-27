import { execFileSync } from 'node:child_process';

const repositoryVariables = new Set([
  ...execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean),
  'GIT_ATTR_SOURCE',
  'GIT_NAMESPACE',
]);
const configEntry = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u;

export const withoutRepositoryEnvironment = (
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> =>
  Object.fromEntries(
    Object.entries(environment).filter(
      ([key]) => !repositoryVariables.has(key) && !configEntry.test(key),
    ),
  );

export const gitOutputLines = (output: string): string[] => output.split('\n');
