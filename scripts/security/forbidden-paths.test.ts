import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { matching } from '../../tests/matchers.js';
import { findForbiddenPaths, isForbiddenPath } from './check-forbidden-paths.ts';
import {
  findFixtureProblems,
  renderHistoryScanConfig,
  renderSecretPathConfigs,
} from './check-secret-path-policy.ts';
import { resolveGitleaksBinary } from './pinned-gitleaks.ts';

const CHECKER_CLI_PATH = fileURLToPath(new URL('./check-forbidden-paths.ts', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const fixtureIdentity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com'];
const fixtureEnvironment = (): NodeJS.ProcessEnv => ({
  ...isolatedChildEnvironment(),
  PATH: process.env.PATH,
});

function checkOutPolicy(
  workDir: string,
  configs: { readonly gitignore: string; readonly gitleaks: string },
  { seedHistory = 'none' }: { readonly seedHistory?: 'none' | 'one' | 'all' } = {},
) {
  const policyPath = 'scripts/security/secret-path-policy.json';
  const policy = JSON.parse(readFileSync(join(REPO_ROOT, policyPath), 'utf8')) as {
    credentialSecretFixtures: { path: string }[];
    scannerFixtures: { paths: string[] }[];
    historyScannerFixtures: { paths: string[]; matchParts: string[] }[];
  };
  const fixtures = [
    ...policy.credentialSecretFixtures.map((fixture) => fixture.path),
    ...policy.scannerFixtures.flatMap((fixture) => fixture.paths),
  ];
  for (const path of ['scripts/security/check-secret-path-policy.ts', policyPath, ...fixtures]) {
    mkdirSync(join(workDir, path, '..'), { recursive: true });
    copyFileSync(join(REPO_ROOT, path), join(workDir, path));
  }
  writeFileSync(join(workDir, '.gitignore'), configs.gitignore);
  writeFileSync(join(workDir, '.gitleaks.toml'), configs.gitleaks);
  copyFileSync(join(REPO_ROOT, '.oxfmtrc.json'), join(workDir, '.oxfmtrc.json'));
  const env = fixtureEnvironment();
  const git = (args: string[]) => spawnSync('git', args, { cwd: workDir, env });
  expect(git(['init', '--quiet']).status).toBe(0);
  const history = policy.historyScannerFixtures.flatMap(({ paths, matchParts }) =>
    paths.map((path) => ({ path, matchParts })),
  );
  const count = { none: 0, one: 1, all: history.length }[seedHistory];
  const seededHistory = history.slice(0, count);
  for (const { path, matchParts } of seededHistory) {
    mkdirSync(join(workDir, path, '..'), { recursive: true });
    writeFileSync(join(workDir, path), `value = '${matchParts.join('')}'\n`);
    expect(git(['add', path]).status).toBe(0);
    expect(git([...fixtureIdentity, 'commit', '--quiet', '-m', 'held']).status).toBe(0);
    expect(git(['rm', '--quiet', path]).status).toBe(0);
  }
  expect(git(['add', '-A']).status).toBe(0);
  return { fixtures, unseededHistory: history.slice(seededHistory.length).map(({ path }) => path) };
}
const RELATIVE_CHECKER_PATH = 'scripts/security/check-forbidden-paths.ts';
const PRE_COMMIT_HOOK = fileURLToPath(new URL('../../.githooks/pre-commit', import.meta.url));
const PRE_MERGE_COMMIT_HOOK = fileURLToPath(
  new URL('../../.githooks/pre-merge-commit', import.meta.url),
);
const CI_WORKFLOW = fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url));
const ROOT_PACKAGE_JSON = fileURLToPath(new URL('../../package.json', import.meta.url));

function exitStatus(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
}

const readPolicyLists = () =>
  Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Array(Schema.Unknown)))(
    JSON.parse(readFileSync(join(REPO_ROOT, 'scripts/security/secret-path-policy.json'), 'utf8')),
  );

function writeConfigurationFrom(field: string, entries: readonly unknown[]) {
  const workDir = mkdtempSync(join(tmpdir(), 'secret-path-refusal-'));
  try {
    const scriptDir = join(workDir, 'scripts/security');
    mkdirSync(scriptDir, { recursive: true });
    copyFileSync(
      join(REPO_ROOT, 'scripts/security/check-secret-path-policy.ts'),
      join(scriptDir, 'check-secret-path-policy.ts'),
    );
    writeFileSync(
      join(scriptDir, 'secret-path-policy.json'),
      JSON.stringify({ ...readPolicyLists(), [field]: entries }),
    );
    const result = spawnSync(
      process.execPath,
      [join(scriptDir, 'check-secret-path-policy.ts'), '--write'],
      { cwd: workDir, encoding: 'utf8' },
    );
    return { status: result.status, stderr: result.stderr, written: readdirSync(workDir) };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const refusedBeforeWriting = {
  status: 1,
  stderr: matching.stringContaining('Secret path policy requires'),
  written: ['scripts'],
};

describe('generated secret filename policy', () => {
  it('agrees across the CLI, Git ignore rules, and Gitleaks on edge filenames without broadening template exceptions', () => {
    const forbidden = [
      'nested/.ENV.',
      'nested/.env.example.backup',
      'nested/.env.example.json.md',
      'nested/.env.samples',
      'nested/.env.examples',
      'nested/.env.samplE.txt',
      'nested/.env.example\n',
      'nested/Wallet-.JSON',
      'nested/-KEYPAIR.json',
      'nested/pre-Service_Account-copy.JSON',
      'nested/prefixClient_Secret-copy.json',
      'nested/other-ADMInSdk-prod.json',
      'nested/secrets.',
      'nested/.PEM',
      'nested/id_ECDSA',
      '.gitleaksignore',
      'nested/.GitLeaksIgnore',
    ];
    const allowed = [
      '.ENV.EXAMPLE',
      'new/component/.Env.sAmPlE',
      'wallet/package.json',
      'nested/wallets.json',
      'nested/wallet.json.bak',
      'nested/service-account.ts',
      'nested/id_rsa.pub',
      'nested/secrets-guide.md',
    ];
    const paths = [...forbidden, ...allowed];
    const workDir = mkdtempSync(join(tmpdir(), 'secret-path-contract-'));
    try {
      copyFileSync(join(REPO_ROOT, '.gitignore'), join(workDir, '.gitignore'));
      expect(spawnSync('git', ['init', '--quiet', workDir]).status).toBe(0);
      const ignored = spawnSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], {
        cwd: workDir,
        encoding: 'utf8',
        input: paths.join('\0') + '\0',
      });
      expect(ignored.status, ignored.stderr).toBe(0);
      expect(ignored.stdout.split('\0').filter(Boolean)).toEqual(forbidden);
      expect(findForbiddenPaths(paths)).toEqual(forbidden);
      const config = readFileSync(join(REPO_ROOT, '.gitleaks.toml'), 'utf8');
      const rules = config.split('[[rules]]');
      const ruleExpression = (id: string) => {
        const rule = rules.find((value) => value.includes(`id = "${id}"`));
        const expression = rule?.match(/^path = '''(.+)'''$/m)?.[1];
        if (!expression) throw new Error(`Missing Gitleaks filename rule ${id}`);
        return { rule: rule ?? '', expression: new RegExp(`${expression}(?![\\s\\S])`) };
      };
      const sensitive = ruleExpression('stendar-sensitive-json-or-key-file');
      const environment = ruleExpression('stendar-forbidden-env-file');
      const templateExpression = environment.rule.match(
        /^paths = \[\s*'''([^\n]+)''',?\s*\]$/m,
      )?.[1];
      expect(environment.rule).toContain('[[rules.allowlists]]');
      if (!templateExpression) throw new Error('Missing rule-scoped template exemption');
      const template = new RegExp(`${templateExpression}(?![\\s\\S])`);
      expect(
        paths.filter(
          (path) =>
            sensitive.expression.test(path) ||
            (environment.expression.test(path) && !template.test(path)),
        ),
      ).toEqual(forbidden);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('generates all of .gitleaks.toml and the leading block of .gitignore while keeping the rest of .gitignore', () => {
    const gitignore = readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8');
    const committed = {
      gitignore,
      gitleaks: readFileSync(join(REPO_ROOT, '.gitleaks.toml'), 'utf8'),
    };
    expect(renderSecretPathConfigs({ gitignore })).toEqual(committed);
    expect(renderSecretPathConfigs({ gitignore: `incorrect-pattern\n${gitignore}` })).toEqual(
      committed,
    );
    expect(renderSecretPathConfigs({ gitignore: `${gitignore}unrelated-build-output/\n` })).toEqual(
      {
        ...committed,
        gitignore: `${gitignore}unrelated-build-output/\n`,
      },
    );
  });

  it('refuses a .gitignore with no blank line after the generated block', () => {
    const gitignore = readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8');
    expect(gitignore).not.toContain('#');
    expect(() =>
      renderSecretPathConfigs({ gitignore: gitignore.replaceAll('\n\n', '\n') }),
    ).toThrow('.gitignore has no blank line after its generated secret policy block');
  });

  it('accepts each scanner and credential fixture only in a tracked file that holds its secret', () => {
    const policy = JSON.parse(
      readFileSync(join(REPO_ROOT, 'scripts/security/secret-path-policy.json'), 'utf8'),
    ) as {
      credentialSecretFixtures: { path: string; matchParts: string[] }[];
      scannerFixtures: { paths: string[]; matchParts: string[] }[];
    };
    const contents = new Map<string, string>();
    for (const [path, text] of [
      ...policy.credentialSecretFixtures.map((fixture): [string, string] => [
        fixture.path,
        fixture.matchParts.join(''),
      ]),
      ...policy.scannerFixtures.flatMap((fixture) =>
        fixture.paths.map((path): [string, string] => [
          path,
          `value = '${fixture.matchParts.join('')}'`,
        ]),
      ),
    ]) {
      contents.set(path, `${contents.get(path) ?? ''}${text}\n`);
    }
    const read = (path: string) => contents.get(path) ?? '';
    const [missing, emptied] = [...contents.keys()];
    if (!missing || !emptied) throw new Error('The policy names fewer than two fixture files');
    const inHistory = () => true;
    expect(findFixtureProblems({ files: [...contents.keys()], read, inHistory })).toEqual([]);
    expect(
      findFixtureProblems({
        files: [...contents.keys()].filter((path) => path !== missing),
        read: (path: string) => (path === emptied ? 'nothing\n' : read(path)),
        inHistory,
      }),
    ).toEqual([
      `${missing} is not a tracked file. Point the fixture at the files that hold its secret, or remove it`,
      `${emptied} does not hold the secret its fixture names. Update the fixture's paths or matchParts, or remove it`,
    ]);
  });

  it('reports a file that holds only one of the secrets that two fixtures name for it', () => {
    const policy = JSON.parse(
      readFileSync(join(REPO_ROOT, 'scripts/security/secret-path-policy.json'), 'utf8'),
    ) as {
      credentialSecretFixtures: { path: string; matchParts: string[] }[];
      scannerFixtures: { paths: string[]; matchParts: string[] }[];
    };
    const shared = policy.scannerFixtures
      .flatMap((fixture) => fixture.paths)
      .find((path, index, paths) => paths.indexOf(path) !== index);
    const [kept, dropped] = policy.scannerFixtures.filter(
      (fixture) => shared !== undefined && fixture.paths.includes(shared),
    );
    if (shared === undefined || !kept || !dropped) {
      throw new Error('The policy names no file that two scanner fixtures share');
    }
    const files = [
      ...policy.credentialSecretFixtures.map((fixture) => fixture.path),
      ...policy.scannerFixtures.flatMap((fixture) => fixture.paths),
    ];
    const read = (path: string) =>
      path === shared
        ? kept.matchParts.join('')
        : [...policy.credentialSecretFixtures, ...policy.scannerFixtures]
            .map((fixture) => fixture.matchParts.join(''))
            .join('\n');

    expect(findFixtureProblems({ files, read, inHistory: () => true })).toEqual([
      `${shared} does not hold the secret its fixture names. Update the fixture's paths or matchParts, or remove it`,
    ]);
  });

  it('accepts a history scanner fixture only while its path is untracked and the history of HEAD held its secret there', () => {
    const policy = JSON.parse(
      readFileSync(join(REPO_ROOT, 'scripts/security/secret-path-policy.json'), 'utf8'),
    ) as {
      credentialSecretFixtures: { path: string; matchParts: string[] }[];
      scannerFixtures: { paths: string[]; matchParts: string[] }[];
      historyScannerFixtures: { paths: string[]; matchParts: string[] }[];
    };
    const [history] = policy.historyScannerFixtures;
    const [moved] = history?.paths ?? [];
    if (!history || moved === undefined) throw new Error('The policy names no history fixture');
    const current = [...policy.credentialSecretFixtures, ...policy.scannerFixtures];
    const files = [
      ...policy.credentialSecretFixtures.map((fixture) => fixture.path),
      ...policy.scannerFixtures.flatMap((fixture) => fixture.paths),
    ];
    const read = () => current.map((fixture) => fixture.matchParts.join('')).join('\n');
    const heldThere = (path: string, held: string) =>
      policy.historyScannerFixtures.some(
        (fixture) => fixture.paths.includes(path) && fixture.matchParts.join('') === held,
      );

    expect(findFixtureProblems({ files, read, inHistory: heldThere })).toEqual([]);
    expect(findFixtureProblems({ files: [...files, moved], read, inHistory: heldThere })).toEqual([
      `${moved} is a tracked file, but its fixture is a history scanner fixture, which only the git history scan reads. Build the secret at run time in that file, or move the fixture to scannerFixtures`,
    ]);
    expect(findFixtureProblems({ files, read, inHistory: () => false })).toEqual(
      policy.historyScannerFixtures
        .flatMap((fixture) => fixture.paths)
        .map(
          (path) =>
            `${path} never held the secret its history scanner fixture names in the history of HEAD. Remove the fixture`,
        ),
    );
  });

  it('lets the git history scan pass a history fixture secret at its old path while the working-tree configuration still reports it', () => {
    const policy = JSON.parse(
      readFileSync(join(REPO_ROOT, 'scripts/security/secret-path-policy.json'), 'utf8'),
    ) as { historyScannerFixtures: { paths: string[]; matchParts: string[] }[] };
    const [history] = policy.historyScannerFixtures;
    const [moved] = history?.paths ?? [];
    if (!history || moved === undefined) throw new Error('The policy names no history fixture');
    const workDir = mkdtempSync(join(tmpdir(), 'secret-history-scan-'));
    try {
      const git = (...args: string[]) =>
        spawnSync(
          'git',
          ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args],
          { cwd: workDir, encoding: 'utf8' },
        );
      expect(git('init', '--quiet').status).toBe(0);
      mkdirSync(join(workDir, moved, '..'), { recursive: true });
      writeFileSync(
        join(workDir, moved),
        `const binding = { idempotencyKey: '${history.matchParts.join('')}' };\n`,
      );
      expect(git('add', '-A').status).toBe(0);
      expect(git('commit', '--quiet', '-m', 'add').status).toBe(0);
      expect(git('rm', '--quiet', moved).status).toBe(0);
      expect(git('commit', '--quiet', '-m', 'move').status).toBe(0);
      const scan = (config: string) => {
        const path = join(workDir, '.git', 'scan.toml');
        writeFileSync(path, config);
        return spawnSync(
          resolveGitleaksBinary(),
          ['git', '--config', path, '--redact', '--ignore-gitleaks-allow', '--no-banner', workDir],
          { encoding: 'utf8' },
        ).status;
      };

      expect(scan(renderHistoryScanConfig())).toBe(0);
      expect(scan(renderSecretPathConfigs({ gitignore: '\n\n' }).gitleaks)).toBe(1);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('fails the parity CLI on drift or a dead fixture and repairs only generated configuration when requested', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'secret-path-parity-'));
    try {
      const ignore = readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8');
      const leaks = readFileSync(join(REPO_ROOT, '.gitleaks.toml'), 'utf8');
      const { fixtures } = checkOutPolicy(workDir, {
        gitignore: `incorrect-pattern\n${ignore}`,
        gitleaks: `${leaks}\n[[allowlists]]\npaths = ['''.*''']\n`,
      });
      const script = join(workDir, 'scripts/security/check-secret-path-policy.ts');
      const drift = spawnSync(process.execPath, [script], { encoding: 'utf8' });
      expect(drift.status).toBe(1);
      expect(drift.stderr).toContain(
        '.gitignore drifted from scripts/security/secret-path-policy.json',
      );
      expect(drift.stderr).toContain(
        '.gitleaks.toml drifted from scripts/security/secret-path-policy.json. The policy generates the whole file',
      );
      expect(spawnSync(process.execPath, [script, '--write']).status).toBe(0);
      expect(readFileSync(join(workDir, '.gitignore'), 'utf8')).toBe(ignore);
      expect(readFileSync(join(workDir, '.gitleaks.toml'), 'utf8')).toBe(leaks);
      expect(spawnSync(process.execPath, [script]).status).toBe(0);
      const [dead] = fixtures;
      if (!dead) throw new Error('The policy names no fixture file');
      expect(spawnSync('git', ['rm', '--quiet', '--force', dead], { cwd: workDir }).status).toBe(0);
      const missing = spawnSync(process.execPath, [script], { encoding: 'utf8' });
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain(`Secret path policy: ${dead} is not a tracked file.`);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('checks a fresh Git root without emitting unproven history scan allowances', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'secret-path-snapshot-'));
    try {
      checkOutPolicy(workDir, {
        gitignore: readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8'),
        gitleaks: readFileSync(join(REPO_ROOT, '.gitleaks.toml'), 'utf8'),
      });
      const env = fixtureEnvironment();
      expect(
        spawnSync('git', [...fixtureIdentity, 'commit', '--quiet', '-m', 'snapshot'], {
          cwd: workDir,
          env,
        }).status,
      ).toBe(0);
      const script = join(workDir, 'scripts/security/check-secret-path-policy.ts');
      const workingTree = spawnSync(process.execPath, [script], {
        encoding: 'utf8',
        env,
      });
      expect(workingTree.status, workingTree.stderr).toBe(0);
      const missingHistory = spawnSync(process.execPath, [script, '--history-config'], {
        encoding: 'utf8',
        env,
      });
      expect(missingHistory.status).toBe(1);
      expect(missingHistory.stdout).toBe('');
      expect(missingHistory.stderr).toContain(
        'never held the secret its history scanner fixture names',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('withholds history scan configuration when only one fixture is proven', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'secret-path-partial-history-'));
    try {
      const { unseededHistory } = checkOutPolicy(
        workDir,
        {
          gitignore: readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8'),
          gitleaks: readFileSync(join(REPO_ROOT, '.gitleaks.toml'), 'utf8'),
        },
        { seedHistory: 'one' },
      );
      const [unproven] = unseededHistory;
      if (!unproven) throw new Error('The policy needs at least two history fixture paths');
      const env = fixtureEnvironment();
      expect(
        spawnSync('git', [...fixtureIdentity, 'commit', '--quiet', '-m', 'tree'], {
          cwd: workDir,
          env,
        }).status,
      ).toBe(0);
      const script = join(workDir, 'scripts/security/check-secret-path-policy.ts');
      const missingHistory = spawnSync(process.execPath, [script, '--history-config'], {
        encoding: 'utf8',
        env,
      });
      expect(missingHistory.status).toBe(1);
      expect(missingHistory.stdout).toBe('');
      expect(missingHistory.stderr).toContain(
        `${unproven} never held the secret its history scanner fixture names`,
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('prints the history scan configuration only with proven fixture history', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'secret-path-history-'));
    const shallowDir = `${workDir}-shallow`;
    try {
      checkOutPolicy(
        workDir,
        {
          gitignore: readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8'),
          gitleaks: readFileSync(join(REPO_ROOT, '.gitleaks.toml'), 'utf8'),
        },
        { seedHistory: 'all' },
      );
      const env = fixtureEnvironment();
      expect(
        spawnSync('git', [...fixtureIdentity, 'commit', '--quiet', '-m', 'tree'], {
          cwd: workDir,
          env,
        }).status,
      ).toBe(0);
      const script = 'scripts/security/check-secret-path-policy.ts';
      const printed = spawnSync(process.execPath, [join(workDir, script), '--history-config'], {
        encoding: 'utf8',
        env,
      });
      expect(printed.status).toBe(0);
      expect(printed.stdout).toBe(renderHistoryScanConfig());
      expect(
        spawnSync('git', ['clone', '--quiet', '--depth', '1', `file://${workDir}`, shallowDir], {
          env,
        }).status,
      ).toBe(0);
      const shallow = spawnSync(process.execPath, [join(shallowDir, script), '--history-config'], {
        encoding: 'utf8',
        env,
      });
      expect(shallow.status).toBe(1);
      expect(shallow.stdout).toBe('');
      expect(shallow.stderr).toContain(
        'this checkout lacks the full history that proves them. Fetch the full history with git fetch --unshallow',
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(shallowDir, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'a quote in a credential fixture part',
      'credentialSecretFixtures',
      'matchParts',
      ["x''', ", "'''"],
    ],
    ['a quote in a scanner fixture part', 'scannerFixtures', 'matchParts', ['x"', 'y']],
    ['one scanner fixture part', 'scannerFixtures', 'matchParts', ['withdraw-key-1']],
    ['a space in a scanner fixture part', 'scannerFixtures', 'matchParts', ['a b', 'c']],
    ['a parent path segment', 'scannerFixtures', 'paths', ['control/../.npmrc']],
    ['a quote in a description', 'scannerFixtures', 'description', 'x" regexTarget = "line'],
    ['an extra scanner fixture key', 'scannerFixtures', 'regexTarget', 'line'],
    ['a quote in a history fixture part', 'historyScannerFixtures', 'matchParts', ['x"', 'y']],
    ['an extra credential fixture key', 'credentialSecretFixtures', 'regexTarget', 'line'],
  ])('refuses a policy with %s before it writes any configuration', (_case, field, key, value) => {
    const [first, ...others] = readPolicyLists()[field] ?? [];
    if (first === undefined) throw new Error(`The policy has no ${field}`);
    const fixture = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(first);
    expect(writeConfigurationFrom(field, [{ ...fixture, [key]: value }, ...others])).toEqual(
      refusedBeforeWriting,
    );
  });

  it.each([
    ['a path in the sensitive filename globs', 'sensitiveBasenames', 'config/wallet.json'],
    ['a path glob in the sensitive filename globs', 'sensitiveBasenames', 'keys/*.pem'],
    ['a leading slash in the environment filename globs', 'environmentBasenames', '/.env.*'],
    ['a trailing slash in the environment filename globs', 'environmentBasenames', '.env/'],
    ['a path in the environment templates', 'environmentTemplates', 'docs/.env.example'],
    ['a glob in the environment templates', 'environmentTemplates', '.env.example*'],
    ['a glob in the credential prefixes', 'credentialSecretPrefixes', 'stendar_*_'],
    ['a path in the credential prefixes', 'credentialSecretPrefixes', 'stendar/credential_'],
  ])('refuses a policy with %s before it writes any configuration', (_case, field, entry) => {
    expect(writeConfigurationFrom(field, [...(readPolicyLists()[field] ?? []), entry])).toEqual(
      refusedBeforeWriting,
    );
  });
});

describe('forbidden path checks', () => {
  it('rejects forbidden secret-bearing filenames by path alone', () => {
    const paths = [
      '.env',
      '.ENV',
      '.Env.production',
      'apps/api/.env.production',
      'wallet.json',
      'fixtures/Empty-Wallet.JSON',
      'service-account-prod.json',
      'config/client_secret_oauth.JSON',
      'keys/id_ed25519',
      'certs/signing.PEM',
      'ops/secrets.local',
    ];

    expect(findForbiddenPaths(paths)).toEqual(paths);
  });

  it('allows documented env templates and normal package config files', () => {
    expect(isForbiddenPath('.env.example')).toBe(false);
    expect(isForbiddenPath('internal/.env.sample')).toBe(false);
    expect(isForbiddenPath('.ENV.example')).toBe(false);
    expect(isForbiddenPath('.env.EXAMPLE')).toBe(false);
    expect(isForbiddenPath('.ENV.SAMPLE')).toBe(false);
    expect(isForbiddenPath('.Env.production')).toBe(true);
    expect(isForbiddenPath('package.json')).toBe(false);
    expect(isForbiddenPath('sdk/core/tsconfig.json')).toBe(false);
    expect(isForbiddenPath('docs/public-wallet-guide.md')).toBe(false);
  });

  it('fails the CLI for empty forbidden files supplied over NUL-delimited stdin', () => {
    const result = spawnSync(
      process.execPath,
      [CHECKER_CLI_PATH, '--stdin0', '--context', 'test'],
      {
        encoding: 'utf8',
        input: 'empty/wallet.json\0empty/.env.local\0safe/package.json\0',
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Forbidden test file path: empty/wallet.json');
    expect(result.stderr).toContain('Forbidden test file path: empty/.env.local');
    expect(result.stderr).not.toContain('safe/package.json');
  });

  it('runs the checker when invoked by a relative path (CI and git hook invocation)', () => {
    const result = spawnSync(
      process.execPath,
      [RELATIVE_CHECKER_PATH, '--stdin0', '--context', 'tracked'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        input: 'wallet.json\0package.json\0',
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Forbidden tracked file path: wallet.json');
    expect(result.stderr).not.toContain('Forbidden tracked file path: package.json');
  });

  it('does not fail open when invoked from a path containing spaces', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'forbidden-paths-'));

    try {
      const spacedDir = join(workDir, 'dir with spaces');
      mkdirSync(spacedDir, { recursive: true });
      const spacedScript = join(spacedDir, 'check-forbidden-paths.ts');
      copyFileSync(CHECKER_CLI_PATH, spacedScript);
      for (const dependency of ['check-secret-path-policy.ts', 'secret-path-policy.json']) {
        copyFileSync(join(REPO_ROOT, 'scripts/security', dependency), join(spacedDir, dependency));
      }

      const result = spawnSync(
        process.execPath,
        [spacedScript, '--stdin0', '--context', 'tracked'],
        {
          encoding: 'utf8',
          input: 'wallet.json\0package.json\0',
        },
      );

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Forbidden tracked file path: wallet.json');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('reads a delayed NUL-delimited pipe without failing open on EAGAIN', async () => {
    const child = spawn(process.execPath, [CHECKER_CLI_PATH, '--stdin0', '--context', 'test'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stderrPromise = new Promise<{ code: number | null; stderr: string }>(
      (resolve, reject) => {
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => {
          resolve({ code, stderr });
        });
      },
    );

    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    child.stdin.write('wallet.json\0package.json\0');
    child.stdin.end();

    const result = await stderrPromise;
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain('EAGAIN');
    expect(result.stderr).toContain('Forbidden test file path: wallet.json');
    expect(result.stderr).not.toContain('package.json');
  });

  it('reports a space-bearing fixture path from live git ls-files output', async () => {
    const repository = mkdtempSync(join(tmpdir(), 'tracked path pipe '));
    const directory = 'dir with spaces';
    const trackedPath = `${directory}/wallet.json`;
    try {
      mkdirSync(join(repository, directory));
      writeFileSync(join(repository, trackedPath), '{}\n');
      expect(spawnSync('git', ['init', '--quiet'], { cwd: repository }).status).toBe(0);
      expect(spawnSync('git', ['add', '--', trackedPath], { cwd: repository }).status).toBe(0);

      const tracked = spawn('git', ['ls-files', '-z'], {
        cwd: repository,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const checker = spawn(
        process.execPath,
        [RELATIVE_CHECKER_PATH, '--stdin0', '--context', 'tracked'],
        { cwd: REPO_ROOT, stdio: ['pipe', 'ignore', 'pipe'] },
      );

      try {
        const [trackedStatus, checkerStatus, trackedErrors, checkerErrors] = await Promise.all([
          exitStatus(tracked),
          exitStatus(checker),
          text(tracked.stderr),
          text(checker.stderr),
          pipeline(tracked.stdout, checker.stdin),
        ]);
        expect(trackedStatus, trackedErrors).toBe(0);
        expect(checkerErrors).not.toContain('EAGAIN');
        expect(checkerErrors.split('\n')[0]).toBe(`Forbidden tracked file path: ${trackedPath}`);
        expect(checkerStatus, checkerErrors).toBe(1);
      } finally {
        tracked.kill();
        checker.kill();
      }
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  it('wires hooks and CI to the shared forbidden path checker', () => {
    const preCommit = readFileSync(PRE_COMMIT_HOOK, 'utf8');
    const preMergeCommit = readFileSync(PRE_MERGE_COMMIT_HOOK, 'utf8');
    const ciWorkflow = readFileSync(CI_WORKFLOW, 'utf8');

    expect(preCommit).toContain('check_forbidden_staged_paths');
    expect(preCommit).toContain('scripts/security/check-forbidden-paths.ts');
    expect(preMergeCommit).toContain('source "${HOOK_DIR}/pre-commit"');
    expect(preMergeCommit).toContain('main "$@"');
    expect(ciWorkflow).toContain('Check tracked forbidden filenames');
    expect(ciWorkflow).toContain(
      'git ls-files -z | node scripts/security/check-forbidden-paths.ts --stdin0 --context tracked',
    );
  });

  it('lists workflow hardening but not build-dependent publish hardening in test:security, and builds before integration tests in ci.yml integration-test', () => {
    const packageJson = JSON.parse(readFileSync(ROOT_PACKAGE_JSON, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    const ciLines = readFileSync(CI_WORKFLOW, 'utf8').split('\n');
    const integrationTestStart = ciLines.indexOf('  integration-test:');
    const integrationTestEnd = ciLines.findIndex(
      (line, index) => index > integrationTestStart && /^ {2}[\w-]+:/.test(line),
    );
    const integrationTestLines = ciLines
      .slice(integrationTestStart, integrationTestEnd < 0 ? undefined : integrationTestEnd)
      .map((line) => line.trim());
    const buildStepIndex = integrationTestLines.findIndex((line) =>
      line.startsWith('run: corepack pnpm turbo build'),
    );
    const integrationStepIndex = integrationTestLines.findIndex((line) =>
      line.startsWith('run: corepack pnpm turbo run test:integration'),
    );

    expect(packageJson.scripts?.['test:security']).toContain(
      'tests/integration/workflow-hardening.test.ts',
    );
    expect(packageJson.scripts?.['test:security']).not.toContain(
      'tests/integration/publish-hardening.test.ts',
    );
    expect(integrationTestStart).toBeGreaterThanOrEqual(0);
    expect(buildStepIndex).toBeGreaterThanOrEqual(0);
    expect(integrationStepIndex).toBeGreaterThan(buildStepIndex);
  });
});
