#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = new URL('../../', import.meta.url);

type CredentialSecretFixture = { readonly path: string; readonly matchParts: readonly string[] };
type ScannerFixture = {
  readonly description: string;
  readonly paths: readonly string[];
  readonly matchParts: readonly string[];
};

type SecretPathPolicy = {
  readonly sensitiveBasenames: readonly string[];
  readonly environmentBasenames: readonly string[];
  readonly environmentTemplates: readonly string[];
  readonly credentialSecretPrefixes: readonly string[];
  readonly credentialSecretFixtures: readonly CredentialSecretFixture[];
  readonly scannerFixtures: readonly ScannerFixture[];
  readonly historyScannerFixtures: readonly ScannerFixture[];
};

const fields = [
  'sensitiveBasenames',
  'environmentBasenames',
  'environmentTemplates',
  'credentialSecretPrefixes',
  'credentialSecretFixtures',
  'scannerFixtures',
  'historyScannerFixtures',
];
const fixturePath = /^(?!\.\.?(?:\/|$))(?!.*\/\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const matchPart = /^[!#-&(-~]+$/;
const exactParts = (parts: unknown): parts is readonly string[] =>
  Array.isArray(parts) &&
  parts.length >= 2 &&
  parts.every((part) => typeof part === 'string' && matchPart.test(part));

const basenameGlob = /^[a-z0-9._*-]+$/;
const literalBasename = /^[a-z0-9._-]+$/;
const credentialPrefix = /^[a-z][a-z0-9_]*$/;
const isListOf = (value: unknown, grammar: RegExp): value is readonly string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((entry) => typeof entry === 'string' && grammar.test(entry));

const keysAre = (value: object, keys: string): boolean => Object.keys(value).sort().join() === keys;

const isCredentialSecretFixture = (fixture: unknown): fixture is CredentialSecretFixture =>
  typeof fixture === 'object' &&
  fixture !== null &&
  keysAre(fixture, 'matchParts,path') &&
  'path' in fixture &&
  typeof fixture.path === 'string' &&
  fixturePath.test(fixture.path) &&
  'matchParts' in fixture &&
  exactParts(fixture.matchParts);

const isScannerFixture = (fixture: unknown): fixture is ScannerFixture =>
  typeof fixture === 'object' &&
  fixture !== null &&
  keysAre(fixture, 'description,matchParts,paths') &&
  'description' in fixture &&
  typeof fixture.description === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9 ,-]*$/.test(fixture.description) &&
  'paths' in fixture &&
  Array.isArray(fixture.paths) &&
  fixture.paths.length > 0 &&
  fixture.paths.every((path) => typeof path === 'string' && fixturePath.test(path)) &&
  'matchParts' in fixture &&
  exactParts(fixture.matchParts);

const isSecretPathPolicy = (value: unknown): value is SecretPathPolicy =>
  typeof value === 'object' &&
  value !== null &&
  Object.keys(value).length === fields.length &&
  'sensitiveBasenames' in value &&
  isListOf(value.sensitiveBasenames, basenameGlob) &&
  'environmentBasenames' in value &&
  isListOf(value.environmentBasenames, basenameGlob) &&
  'environmentTemplates' in value &&
  isListOf(value.environmentTemplates, literalBasename) &&
  'credentialSecretPrefixes' in value &&
  isListOf(value.credentialSecretPrefixes, credentialPrefix) &&
  'credentialSecretFixtures' in value &&
  Array.isArray(value.credentialSecretFixtures) &&
  value.credentialSecretFixtures.length > 0 &&
  value.credentialSecretFixtures.every(isCredentialSecretFixture) &&
  'scannerFixtures' in value &&
  Array.isArray(value.scannerFixtures) &&
  value.scannerFixtures.every(isScannerFixture) &&
  'historyScannerFixtures' in value &&
  Array.isArray(value.historyScannerFixtures) &&
  value.historyScannerFixtures.every(isScannerFixture);

const parsedPolicy: unknown = JSON.parse(
  readFileSync(new URL('./secret-path-policy.json', import.meta.url), 'utf8'),
);

if (!isSecretPathPolicy(parsedPolicy)) {
  throw new Error(
    'Secret path policy requires basename globs, literal environment templates, literal credential prefixes and exact scanner fixtures. In scripts/security/secret-path-policy.json, list sensitiveBasenames and environmentBasenames as lowercase filename globs without /, list environmentTemplates as lowercase filenames without / or *, start each credential prefix with a lowercase letter and use only lowercase letters, digits and _ in it, keep each of those lists non-empty, give each credential fixture only a repository file path and matchParts, give each scanner fixture and history scanner fixture only a plain description, a non-empty list of repository file paths and matchParts, and write each matchParts as at least two parts of printable ASCII without spaces or quotes that join into the secret.',
  );
}

const policy: SecretPathPolicy = parsedPolicy;

export const listedScannerFixtures = policy.scannerFixtures;

function caseInsensitiveGlob(glob: string): string {
  return glob.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
}

function globExpression(glob: string): string {
  return caseInsensitiveGlob(glob).replace(/\./g, '\\.').replace(/\*/g, '[^/]*');
}

function pathExpression(globs: readonly string[]): string {
  return `(^|/)(?:${globs.map(globExpression).join('|')})$`;
}

const sensitiveExpression = pathExpression(policy.sensitiveBasenames);
const environmentExpression = pathExpression(policy.environmentBasenames);
const templateExpression = pathExpression(policy.environmentTemplates);
const sensitive = new RegExp(`${sensitiveExpression}(?![\\s\\S])`);
const environment = new RegExp(`${environmentExpression}(?![\\s\\S])`);
const template = new RegExp(`${templateExpression}(?![\\s\\S])`);
const escapeRegularExpression = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const credentialPrefixExpression = policy.credentialSecretPrefixes
  .map(escapeRegularExpression)
  .join('|');

const tomlStringArray = (key: string, values: readonly string[]): string => {
  const formatConfig: unknown = JSON.parse(readFileSync(new URL('.oxfmtrc.json', root), 'utf8'));
  const printWidth =
    typeof formatConfig === 'object' && formatConfig !== null && 'printWidth' in formatConfig
      ? formatConfig.printWidth
      : undefined;
  const inline = `${key} = [${values.join(', ')}]`;
  return typeof printWidth === 'number' && inline.length <= printWidth
    ? inline
    : [`${key} = [`, ...values.map((value) => `  ${value},`), ']'].join('\n');
};

if (policy.environmentTemplates.some((name) => !environment.test(name) || sensitive.test(name))) {
  throw new Error(
    'Environment templates must match only the environment filename policy. Rename the template so it matches an environmentBasenames glob and no sensitiveBasenames glob in scripts/security/secret-path-policy.json.',
  );
}

export function isForbiddenBasename(name: string): boolean {
  return sensitive.test(name) || (environment.test(name) && !template.test(name));
}

export function findFixtureProblems({
  files,
  read,
  inHistory,
}: {
  readonly files: readonly string[];
  readonly read: (path: string) => string;
  readonly inHistory?: ((path: string, secret: string) => boolean) | undefined;
}): string[] {
  const tracked = new Set(files);
  const historyProblems = policy.historyScannerFixtures.flatMap((fixture) =>
    fixture.paths.flatMap((path) => {
      if (tracked.has(path))
        return [
          `${path} is a tracked file, but its fixture is a history scanner fixture, which only the git history scan reads. Build the secret at run time in that file, or move the fixture to scannerFixtures`,
        ];
      return !inHistory || inHistory(path, fixture.matchParts.join(''))
        ? []
        : [
            `${path} never held the secret its history scanner fixture names in the history of HEAD. Remove the fixture`,
          ];
    }),
  );
  const fixtures = [
    ...policy.credentialSecretFixtures.map((fixture) => ({
      paths: [fixture.path],
      secret: fixture.matchParts.join(''),
    })),
    ...policy.scannerFixtures.map((fixture) => ({
      paths: fixture.paths,
      secret: fixture.matchParts.join(''),
    })),
  ];
  const currentProblems = fixtures.flatMap(({ paths, secret }) =>
    paths.flatMap((path) => {
      if (!tracked.has(path))
        return [
          `${path} is not a tracked file. Point the fixture at the files that hold its secret, or remove it`,
        ];
      return read(path).includes(secret)
        ? []
        : [
            `${path} does not hold the secret its fixture names. Update the fixture's paths or matchParts, or remove it`,
          ];
    }),
  );
  return [...currentProblems, ...historyProblems];
}

function replaceLeadingParagraph({
  source,
  generated,
  path,
}: {
  readonly source: string;
  readonly generated: string;
  readonly path: string;
}): string {
  const paragraphEnd = source.indexOf('\n\n');
  if (paragraphEnd < 0) {
    throw new Error(
      `${path} has no blank line after its generated secret policy block. The generator owns everything before the first blank line, so add a blank line after that block, then run node scripts/security/check-secret-path-policy.ts --write.`,
    );
  }
  return generated + source.slice(paragraphEnd);
}

export function renderSecretPathConfigs({
  gitignore,
  scannerFixtures = policy.scannerFixtures,
}: {
  readonly gitignore: string;
  readonly scannerFixtures?: readonly ScannerFixture[];
}): {
  gitignore: string;
  gitleaks: string;
} {
  const ignore = [
    ...policy.sensitiveBasenames.map(caseInsensitiveGlob),
    ...policy.environmentBasenames.map(caseInsensitiveGlob),
    ...policy.environmentTemplates.map((name) => `!${caseInsensitiveGlob(name)}`),
  ].join('\n');
  const leaks = [
    'title = "Stendar secret scanning"',
    '[extend]',
    'useDefault = true',
    '[[rules]]',
    'id = "stendar-sensitive-json-or-key-file"',
    'description = "Committed credential, wallet, authority, keypair, and private key files, and gitleaks fingerprint lists, are forbidden"',
    `path = '''${sensitiveExpression}'''`,
    "regex = '''(?m).+'''",
    'tags = ["stendar", "secret-file"]',
    '[[rules]]',
    'id = "stendar-credential-secret"',
    'description = "Issued Stendar credentials must not be committed"',
    `regex = '''\\b(?:${credentialPrefixExpression})ncr_[0-9a-f]{32}_[A-Za-z0-9_-]{43}\\b'''`,
    'tags = ["stendar", "credential", "secret"]',
    '[[rules.allowlists]]',
    'description = "Canonical dispatcher disclosure fixture"',
    'condition = "AND"',
    'regexTarget = "match"',
    tomlStringArray(
      'paths',
      policy.credentialSecretFixtures.map(
        (fixture) => `'''(?:^|/)${escapeRegularExpression(fixture.path)}$'''`,
      ),
    ),
    tomlStringArray(
      'regexes',
      policy.credentialSecretFixtures.map(
        (fixture) => `'''^${escapeRegularExpression(fixture.matchParts.join(''))}$'''`,
      ),
    ),
    '[[rules]]',
    'id = "stendar-forbidden-env-file"',
    'description = "Committed environment files are forbidden except documented templates that still receive default content scanning"',
    `path = '''${environmentExpression}'''`,
    "regex = '''(?m).+'''",
    'tags = ["stendar", "env", "secret-file"]',
    '[[rules.allowlists]]',
    'description = "Environment templates still receive default content scanning"',
    'paths = [',
    `  '''${templateExpression}''',`,
    ']',
    '',
    '[[rules]]',
    'id = "stendar-npm-token-config"',
    'description = "Committed npm configuration must not contain authentication material"',
    "path = '''(^|/)\\.npmrc$'''",
    "regex = '''(?i)(?:_authToken|_auth\\s*=|_password\\s*=|password\\s*=|username\\s*=|//[^=\\s]+:_authToken=|https?://[^/\\s:@]+:[^/\\s@]+@)'''",
    'tags = ["stendar", "npm", "token"]',
    ...scannerFixtures.flatMap((fixture) => [
      '',
      '[[allowlists]]',
      `description = "${fixture.description}"`,
      'targetRules = ["generic-api-key"]',
      'condition = "AND"',
      tomlStringArray(
        'paths',
        fixture.paths.map((path) => `'''(^|/)${escapeRegularExpression(path)}$'''`),
      ),
      `regexes = ['''^${escapeRegularExpression(fixture.matchParts.join(''))}$''']`,
    ]),
    '',
  ].join('\n');
  return {
    gitignore: replaceLeadingParagraph({
      source: gitignore,
      generated: ignore,
      path: '.gitignore',
    }),
    gitleaks: leaks,
  };
}

export const renderHistoryScanConfig = (): string =>
  renderSecretPathConfigs({
    gitignore: '\n\n',
    scannerFixtures: [...policy.scannerFixtures, ...policy.historyScannerFixtures],
  }).gitleaks;

const heldInHistory = (path: string, secret: string): boolean => {
  const shallow = spawnSync('git', ['rev-parse', '--is-shallow-repository'], {
    cwd: fileURLToPath(root),
    encoding: 'utf8',
  });
  if (shallow.stdout.trim() !== 'false') {
    throw new Error(
      'The secret path policy names history scanner fixtures, and this checkout lacks the full history that proves them. Fetch the full history with git fetch --unshallow, or check out with fetch-depth: 0, then run the check again',
    );
  }
  const found = spawnSync(
    'git',
    ['log', '--format=%H', '--max-count=1', `-S${secret}`, 'HEAD', '--', path],
    { cwd: fileURLToPath(root), encoding: 'utf8' },
  );
  if (found.status !== 0) throw new Error(`git log failed: ${found.stderr}`);
  return found.stdout.trim() !== '';
};

function main(): void {
  const args = process.argv.slice(2);
  if (
    args.length > 1 ||
    (args.length === 1 && !['--write', '--history-config'].includes(args[0] ?? ''))
  ) {
    throw new Error(
      'Usage: node scripts/security/check-secret-path-policy.ts [--write | --history-config]',
    );
  }
  const historyConfig = args[0] === '--history-config';
  const listed = spawnSync('git', ['ls-files', '-z'], {
    cwd: fileURLToPath(root),
    encoding: 'utf8',
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const problems = findFixtureProblems({
    files: listed.stdout.split('\0').filter(Boolean),
    read: (path) => readFileSync(new URL(path, root), 'utf8'),
    inHistory: historyConfig ? heldInHistory : undefined,
  });
  for (const problem of problems) {
    console.error(`Secret path policy: ${problem}.`);
    process.exitCode = 1;
  }
  if (historyConfig) {
    if (problems.length === 0) process.stdout.write(renderHistoryScanConfig());
    return;
  }
  const inputs = {
    gitignore: readFileSync(new URL('.gitignore', root), 'utf8'),
    gitleaks: readFileSync(new URL('.gitleaks.toml', root), 'utf8'),
  };
  const generated = renderSecretPathConfigs(inputs);
  for (const [key, path] of [
    ['gitignore', '.gitignore'],
    ['gitleaks', '.gitleaks.toml'],
  ] as const) {
    if (inputs[key] === generated[key]) {
      continue;
    }
    if (args[0] === '--write') {
      writeFileSync(new URL(path, root), generated[key]);
    } else {
      console.error(
        `${path} drifted from scripts/security/secret-path-policy.json. ${key === 'gitleaks' ? 'The policy generates the whole file' : 'The policy generates everything before the first blank line'}, so edit the policy, then run node scripts/security/check-secret-path-policy.ts --write.`,
      );
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main();
}
