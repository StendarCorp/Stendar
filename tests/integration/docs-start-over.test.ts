import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { encryptedCustodyFilePath, resolveInstallationLayout } from '@stendar/control/lifecycle';
import { afterEach, describe, expect, it } from 'vitest';

import { readDocsPage } from './docs-pages.ts';

const suffix = 'old-20261218T072600Z';

const startOverBlocks = (): readonly string[] => {
  const page = readDocsPage('getting-started/installation.md');
  const start = page.indexOf('### Start over on the same version');
  const end = page.indexOf('\n## ', start);
  expect(start).toBeGreaterThan(-1);
  return [...page.slice(start, end).matchAll(/^( *)```sh\n([\s\S]*?)^\1```$/gm)].map(
    ([, indent = '', body = '']) =>
      body
        .split('\n')
        .map((line) => line.slice(indent.length))
        .join('\n'),
  );
};

const blocks = startOverBlocks();
const pathsBlock = blocks[0] ?? '';
const resolveBlock = blocks.find((block) => /^stendar_where\(\)/m.test(block)) ?? '';
const prepareBlock = blocks.find((block) => /^old=/m.test(block)) ?? '';
const moveBlock = blocks.find((block) => /^stendar_set_aside "/m.test(block)) ?? '';
const startOver = [pathsBlock, resolveBlock, prepareBlock, moveBlock].join('\n');

const scratchRoots: string[] = [];

afterEach(() => {
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface Layout {
  readonly state?: string;
  readonly config?: string;
  readonly secretSetting?: string;
  readonly cwd?: string;
}

const scratchRoot = (): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stendar-start-over-')));
  scratchRoots.push(root);
  mkdirSync(join(root, 'home'));
  return root;
};

const scratch = (root: string, layout: Layout = {}) => {
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const realMove = spawnSync('sh', ['-c', 'command -v mv'], {
    encoding: 'utf8',
  }).stdout.trim();
  writeFileSync(join(bin, 'date'), `#!/bin/sh\necho ${suffix.slice('old-'.length)}\n`);
  chmodSync(join(bin, 'date'), 0o755);
  const state = layout.state ?? join(home, 'state');
  const config = layout.config ?? join(home, 'config');
  const secretSetting = layout.secretSetting ?? join(home, 'secrets.enc');
  const run = (
    script: string,
    options: {
      readonly failMove?: string;
      readonly env?: Readonly<Record<string, string | undefined>>;
    } = {},
  ): RunResult => {
    const refusedOnce = join(bin, 'refused-once');
    writeFileSync(
      join(bin, 'mv'),
      options.failMove === undefined
        ? `#!/bin/sh\nexec '${realMove}' "$@"\n`
        : `#!/bin/sh\nif [ "$1" = '${options.failMove}' ] && [ ! -e '${refusedOnce}' ]; then : > '${refusedOnce}'; echo "mv: refused $1" >&2; exit 1; fi\nexec '${realMove}' "$@"\n`,
    );
    chmodSync(join(bin, 'mv'), 0o755);
    const env = Object.fromEntries(
      Object.entries({
        PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: home,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
        STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: secretSetting,
        ...options.env,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const result = spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      cwd: layout.cwd ?? home,
      env,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const stendarSecretFile = (setting = secretSetting) =>
    encryptedCustodyFilePath({
      env: { STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: setting },
      configDirectory: config,
      realStateDirectory: realpathSync(state),
    });
  return { home, state, config, run, stendarSecretFile };
};

const tree = (root: string): Record<string, string> => {
  const entries: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const path = join(root, entry);
    entries[entry] = statSync(path).isDirectory() ? '<dir>' : readFileSync(path, 'utf8');
  }
  return entries;
};

const plant = (path: string, contents: string) => {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'marker'), contents);
};

const plantLive = (layout: { readonly state: string; readonly config: string }) => {
  plant(layout.state, 'live state');
  plant(layout.config, 'live config');
};

const runs = (stdout: string): readonly string[] => stdout.split(/^run ended: .*$/m);

describe('the documented same-version start-over', () => {
  it('names the paths, resolve, suffix and helper, and move blocks', () => {
    expect(pathsBlock).toMatch(/^stendar_dir\(\)/m);
    expect(pathsBlock).toMatch(/^state=\$stendar_dir$/m);
    expect(resolveBlock).toMatch(/^_why= secret=/m);
    expect(prepareBlock).toMatch(/^stendar_set_aside\(\)/m);
    expect(moveBlock).not.toMatch(/^old=/m);
  });

  it('moves the state, config and secret file beside themselves under one fresh suffix', () => {
    const root = scratchRoot();
    const home = scratch(root);
    plantLive(home);
    writeFileSync(home.stendarSecretFile(), 'live secret');
    const secret = home.stendarSecretFile();

    const result = home.run(startOver);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`moved: ${home.state} -> ${home.state}-${suffix}`);
    expect(result.stdout).toContain(`moved: ${home.config} -> ${home.config}-${suffix}`);
    expect(result.stdout).toContain(`moved: ${secret} -> ${secret}-${suffix}`);
    expect(tree(home.home)).toEqual({
      [`state-${suffix}`]: '<dir>',
      [`state-${suffix}/marker`]: 'live state',
      [`config-${suffix}`]: '<dir>',
      [`config-${suffix}/marker`]: 'live config',
      [`secrets.enc-${suffix}`]: 'live secret',
    });
  });

  it.each(['state', 'config', 'secrets.enc'])(
    'moves nothing when the %s destination already exists',
    (taken) => {
      const root = scratchRoot();
      const home = scratch(root);
      plantLive(home);
      writeFileSync(home.stendarSecretFile(), 'live secret');
      const earlier = join(home.home, `${taken}-${suffix}`);
      if (taken === 'secrets.enc') writeFileSync(earlier, 'earlier backup');
      else plant(earlier, 'earlier backup');
      const before = tree(home.home);

      const result = home.run(startOver);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`taken: ${earlier} already exists`);
      expect(result.stderr).toContain('nothing moved');
      expect(result.stdout).not.toContain('moved:');
      expect(tree(home.home)).toEqual(before);
    },
  );

  it('stops at a failed move, names what it left, and finishes under the same suffix when run again', () => {
    const root = scratchRoot();
    const home = scratch(root);
    plantLive(home);
    writeFileSync(home.stendarSecretFile(), 'live secret');
    const secret = home.stendarSecretFile();

    const result = home.run([startOver, 'echo "run ended: $?"', moveBlock].join('\n'), {
      failMove: home.config,
    });

    const [first = '', second = ''] = runs(result.stdout);
    expect(result.stdout).toMatch(/^run ended: [1-9]/m);
    expect(result.stderr).toContain(`stopped: ${home.config} did not move`);
    expect(result.stderr).toContain(`left: ${secret} did not move`);
    expect(first).toContain(`moved: ${home.state} -> ${home.state}-${suffix}`);
    expect(first).not.toContain(`moved: ${secret}`);
    expect(second).toContain(`already moved: ${home.state} -> ${home.state}-${suffix}`);
    expect(second).toContain(`moved: ${home.config} -> ${home.config}-${suffix}`);
    expect(second).toContain(`moved: ${secret} -> ${secret}-${suffix}`);
    expect(result.status).toBe(0);
    expect(tree(home.home)).toEqual({
      [`state-${suffix}`]: '<dir>',
      [`state-${suffix}/marker`]: 'live state',
      [`config-${suffix}`]: '<dir>',
      [`config-${suffix}/marker`]: 'live config',
      [`secrets.enc-${suffix}`]: 'live secret',
    });
  });

  it('carries a config directory inside the state directory along with it', () => {
    const root = scratchRoot();
    const state = join(root, 'home', 'state');
    const home = scratch(root, { state, config: join(state, 'config') });
    plantLive(home);
    writeFileSync(home.stendarSecretFile(), 'live secret');

    const result = home.run(startOver);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`moved: ${state} -> ${state}-${suffix}`);
    expect(result.stdout).toContain(`with: ${home.config} moved with ${state}`);
    expect(tree(home.home)).toEqual({
      [`state-${suffix}`]: '<dir>',
      [`state-${suffix}/marker`]: 'live state',
      [`state-${suffix}/config`]: '<dir>',
      [`state-${suffix}/config/marker`]: 'live config',
      [`secrets.enc-${suffix}`]: 'live secret',
    });
  });

  it('carries a state directory and secret file inside the config directory, across a failed run and a retry', () => {
    const root = scratchRoot();
    const config = join(root, 'home', 'config');
    const state = join(config, 'state');
    const home = scratch(root, { state, config, secretSetting: 'secrets.enc' });
    plantLive(home);
    const secret = home.stendarSecretFile();
    expect(secret).toBe(join(state, 'secrets.enc'));
    writeFileSync(secret, 'live secret');

    const result = home.run(
      [startOver, 'echo "run ended: $?"', moveBlock, 'echo "run ended: $?"', moveBlock].join('\n'),
      { failMove: config },
    );

    const [first = '', second = '', third = ''] = runs(result.stdout);
    expect(result.stdout).toMatch(/^run ended: [1-9]/m);
    expect(first).not.toContain('with:');
    expect(result.stderr).toContain(`stopped: ${config} did not move`);
    expect(result.stderr).toContain(`left: ${state} did not move`);
    expect(result.stderr).toContain(`left: ${secret} did not move`);
    expect(second).toContain(`with: ${state} moved with ${config}`);
    expect(second).toContain(`moved: ${config} -> ${config}-${suffix}`);
    expect(second).toContain(`with: ${secret} moved with ${config}`);
    expect(third).toContain(`with: ${state} moved with ${config}`);
    expect(third).toContain(`already moved: ${config} -> ${config}-${suffix}`);
    expect(third).toContain(`with: ${secret} moved with ${config}`);
    expect(result.status).toBe(0);
    expect(tree(home.home)).toEqual({
      [`config-${suffix}`]: '<dir>',
      [`config-${suffix}/marker`]: 'live config',
      [`config-${suffix}/state`]: '<dir>',
      [`config-${suffix}/state/marker`]: 'live state',
      [`config-${suffix}/state/secrets.enc`]: 'live secret',
    });
  });

  it('moves one directory once when the state and config directories are the same', () => {
    const root = scratchRoot();
    const both = join(root, 'home', 'stendar');
    const home = scratch(root, { state: both, config: `${both}/` });
    plant(both, 'live state and config');
    writeFileSync(home.stendarSecretFile(), 'live secret');

    const result = home.run([startOver, 'echo "run ended: $?"', moveBlock].join('\n'));

    const [first = '', second = ''] = runs(result.stdout);
    expect(first).toContain(`moved: ${both} -> ${both}-${suffix}`);
    expect(first).toContain(`with: ${both} moved with ${both}`);
    expect(first).not.toContain('already moved');
    expect(result.stdout).toMatch(/^run ended: 0$/m);
    expect(second).toContain(`already moved: ${both} -> ${both}-${suffix}`);
    expect(second).toContain(`with: ${both} moved with ${both}`);
    expect(result.status).toBe(0);
    expect(tree(home.home)).toEqual({
      [`stendar-${suffix}`]: '<dir>',
      [`stendar-${suffix}/marker`]: 'live state and config',
      [`secrets.enc-${suffix}`]: 'live secret',
    });
  });

  it.each(['../secrets.enc', 'through/../../secrets.enc'])(
    'moves the secret file that Stendar reads for the relative setting %j, not a look-alike',
    (secretSetting) => {
      const root = scratchRoot();
      const homeDirectory = join(root, 'home');
      const realState = join(homeDirectory, 'data', 'state');
      const state = join(homeDirectory, 'state-link');
      const elsewhere = join(homeDirectory, 'elsewhere');
      const cwd = join(elsewhere, 'work');
      plant(realState, 'live state');
      mkdirSync(cwd, { recursive: true });
      symlinkSync(realState, state);
      symlinkSync(elsewhere, join(realState, 'through'));
      const home = scratch(root, { state, secretSetting, cwd });
      plant(home.config, 'live config');
      const secret = home.stendarSecretFile();
      expect(secret).toBe(join(homeDirectory, 'data', 'secrets.enc'));
      writeFileSync(secret, 'live secret');
      const lookAlikes = [join(homeDirectory, 'secrets.enc'), join(elsewhere, 'secrets.enc')];
      for (const path of lookAlikes) writeFileSync(path, 'look-alike');

      const result = home.run(startOver);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`moved: ${state} -> ${state}-${suffix}`);
      expect(result.stdout).toContain(`moved: ${secret} -> ${secret}-${suffix}`);
      expect(readFileSync(`${secret}-${suffix}`, 'utf8')).toBe('live secret');
      expect(existsSync(secret)).toBe(false);
      for (const path of lookAlikes) expect(readFileSync(path, 'utf8')).toBe('look-alike');
      expect(lstatSync(`${state}-${suffix}`).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(realState, 'marker'), 'utf8')).toBe('live state');
    },
  );
  it.each([
    [' ../secrets.enc', 'C'],
    ['../secrets.enc\t', 'C'],
    ['\u00a0../secrets.enc', 'C'],
    ['../secrets.enc\u3000', 'C'],
    ['\u00a0../secrets.enc', 'C.UTF-8'],
    ['\ufeff../secrets.enc', 'C.UTF-8'],
  ])(
    'refuses the secret file setting %j in the %s locale and moves the right file once it is corrected',
    (secretSetting, locale) => {
      const root = scratchRoot();
      const home = scratch(root, { secretSetting });
      plantLive(home);
      const corrected = secretSetting.trim();
      const secret = home.stendarSecretFile();
      expect(home.stendarSecretFile(corrected)).toBe(secret);
      writeFileSync(secret, 'live secret');
      const before = tree(home.home);

      const refused = home.run(startOver, { env: { LC_ALL: locale } });

      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('not resolved:');
      expect(refused.stderr).toContain('state: run step 2 again');
      expect(refused.stdout).not.toContain('moved');
      expect(tree(home.home)).toEqual(before);

      const retried = home.run(startOver, {
        env: { LC_ALL: locale, STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: corrected },
      });

      expect(retried.status).toBe(0);
      expect(retried.stdout).toContain(`moved: ${secret} -> ${secret}-${suffix}`);
      expect(tree(home.home)).toEqual({
        [`state-${suffix}`]: '<dir>',
        [`state-${suffix}/marker`]: 'live state',
        [`config-${suffix}`]: '<dir>',
        [`config-${suffix}/marker`]: 'live config',
        [`secrets.enc-${suffix}`]: 'live secret',
      });
    },
  );

  it('refuses a relative secret file setting when the state directory is not there, then moves it once the state path is right', () => {
    const root = scratchRoot();
    const state = join(root, 'home', 'state');
    const home = scratch(root, { secretSetting: '../secrets.enc' });
    plantLive(home);
    const secret = home.stendarSecretFile();
    writeFileSync(secret, 'live secret');
    const before = tree(home.home);

    const refused = home.run(startOver, {
      env: { STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'home', 'stat') },
    });

    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('not resolved: ../secrets.enc, because');
    expect(refused.stderr).toContain('state: run step 2 again');
    expect(tree(home.home)).toEqual(before);

    const retried = home.run(startOver);

    expect(retried.status).toBe(0);
    expect(retried.stdout).toContain(`moved: ${state} -> ${state}-${suffix}`);
    expect(retried.stdout).toContain(`moved: ${secret} -> ${secret}-${suffix}`);
    expect(readFileSync(`${secret}-${suffix}`, 'utf8')).toBe('live secret');
  });

  it.each(['secret file', 'config directory inside the state directory'])(
    'moves nothing when the %s is missing, and moves everything once the path is right',
    (missing) => {
      const root = scratchRoot();
      const state = join(root, 'home', 'state');
      const nested = missing !== 'secret file';
      const home = scratch(root, {
        ...(nested ? { config: join(state, 'config') } : {}),
        secretSetting: join(root, 'home', 'secret.enc'),
      });
      plant(state, 'live state');
      const config = nested ? join(state, 'conf') : home.config;
      plant(config, 'live config');
      const secret = join(root, 'home', 'secrets.enc');
      writeFileSync(secret, 'live secret');
      const before = tree(home.home);

      const refused = home.run(startOver);

      const absent = nested ? home.config : home.stendarSecretFile();
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(`not there: ${absent}`);
      expect(refused.stderr).toContain('nothing moved');
      expect(refused.stdout).not.toContain('moved');
      expect(tree(home.home)).toEqual(before);

      const retried = home.run(startOver, {
        env: {
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
          STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: secret,
        },
      });

      expect(retried.status).toBe(0);
      expect(retried.stdout).toContain(`moved: ${state} -> ${state}-${suffix}`);
      expect(retried.stdout).toContain(`moved: ${secret} -> ${secret}-${suffix}`);
      if (nested) expect(retried.stdout).toContain(`with: ${config} moved with ${state}`);
      else expect(retried.stdout).toContain(`moved: ${config} -> ${config}-${suffix}`);
      expect(readFileSync(`${secret}-${suffix}`, 'utf8')).toBe('live secret');
    },
  );

  it('keeps backslashes and line breaks in the paths and leaves look-alike folders alone', () => {
    const root = scratchRoot();
    const homeDirectory = join(root, 'home');
    const state = join(homeDirectory, 'st\\ate\n');
    const config = join(homeDirectory, 'con\\fig');
    const secret = join(homeDirectory, 'se\\cret.enc');
    const home = scratch(root, { state, config, secretSetting: secret });
    plantLive(home);
    writeFileSync(secret, 'live secret');
    const lookAlikes = ['st\\ate', 'st\u0007te', 'con\u000cig', 'se\\cret.enc\n'];
    for (const name of lookAlikes) plant(join(homeDirectory, name), 'look-alike');

    const result = home.run(startOver);

    expect(result.status).toBe(0);
    expect(tree(home.home)).toEqual({
      ...Object.fromEntries(
        lookAlikes.flatMap((name) => [
          [name, '<dir>'],
          [`${name}/marker`, 'look-alike'],
        ]),
      ),
      [`st\\ate\n-${suffix}`]: '<dir>',
      [`st\\ate\n-${suffix}/marker`]: 'live state',
      [`con\\fig-${suffix}`]: '<dir>',
      [`con\\fig-${suffix}/marker`]: 'live config',
      [`se\\cret.enc-${suffix}`]: 'live secret',
    });
  });

  const runtimeLayout = (env: Readonly<Record<string, string | undefined>>) => {
    const layout = resolveInstallationLayout({
      platform: 'linux',
      build: 'release',
      systemInstallation: () => false,
      profileRecord: () => ({ kind: 'absent' }),
      env: Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
    });
    if (layout.kind !== 'located')
      throw new Error(`Stendar did not locate an install: ${layout.kind}`);
    return layout;
  };

  it.each([
    ['HOME alone', () => ({})],
    ['empty XDG settings', () => ({ XDG_STATE_HOME: '', XDG_CONFIG_HOME: '' })],
    [
      'XDG settings with .., . and repeated slashes through a link',
      (home: string) => ({
        XDG_STATE_HOME: `${home}/link/..`,
        XDG_CONFIG_HOME: `${home}//settings/./`,
      }),
    ],
  ] as const)(
    'moves the directories Stendar picks from %s and leaves look-alikes alone',
    (_name, settings) => {
      const root = scratchRoot();
      const homeDirectory = join(root, 'home');
      mkdirSync(join(homeDirectory, 'deep', 'inner'), { recursive: true });
      symlinkSync(join(homeDirectory, 'deep', 'inner'), join(homeDirectory, 'link'));
      const env = {
        HOME: homeDirectory,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: undefined,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: undefined,
        STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: '../secrets.enc',
        ...settings(homeDirectory),
      };
      const stendar = runtimeLayout(env);
      plant(stendar.stateDirectory, 'live state');
      plant(stendar.configDirectory, 'live config');
      const secret = encryptedCustodyFilePath({
        env,
        configDirectory: stendar.configDirectory,
        realStateDirectory: realpathSync(stendar.stateDirectory),
      });
      writeFileSync(secret, 'live secret');
      const lookAlikes = [
        join(homeDirectory, 'deep', 'stendar'),
        join(homeDirectory, 'stendar'),
        join(homeDirectory, '.local', 'state', 'stendar'),
        join(homeDirectory, '.config', 'stendar'),
        join(homeDirectory, 'settings', 'stendar'),
      ].filter((path) => path !== stendar.stateDirectory && path !== stendar.configDirectory);
      for (const path of lookAlikes) plant(path, 'look-alike');
      const home = scratch(root);
      const before = tree(homeDirectory);

      const result = home.run(startOver, { env });

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      expect(tree(homeDirectory)).toEqual(
        Object.fromEntries(
          Object.entries(before).map(([entry, contents]) => {
            for (const moved of [stendar.stateDirectory, stendar.configDirectory, secret]) {
              const relative = moved.slice(homeDirectory.length + 1);
              if (entry === relative || entry.startsWith(`${relative}/`)) {
                return [`${relative}-${suffix}${entry.slice(relative.length)}`, contents];
              }
            }
            return [entry, contents];
          }),
        ),
      );
      for (const path of lookAlikes)
        expect(readFileSync(join(path, 'marker'), 'utf8')).toBe('look-alike');
    },
  );

  it.each([
    ['XDG_STATE_HOME', (home: string) => ` ${home}/xdg-state`],
    ['XDG_CONFIG_HOME', (home: string) => `${home}/xdg-config\u00a0`],
    ['HOME', (home: string) => `${home}\t`],
  ] as const)(
    'refuses %s with surrounding whitespace and moves what Stendar picks once it is corrected',
    (setting, value) => {
      const root = scratchRoot();
      const homeDirectory = join(root, 'home');
      const env = {
        HOME: homeDirectory,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: undefined,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: undefined,
        STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: undefined,
        [setting]: value(homeDirectory),
      };
      const stendar = runtimeLayout(env);
      plant(stendar.stateDirectory, 'live state');
      plant(stendar.configDirectory, 'live config');
      const home = scratch(root);
      const before = tree(homeDirectory);

      const refused = home.run(startOver, { env });

      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain(`not resolved: ${setting}=`);
      expect(refused.stderr).toContain('state: run step 2 again');
      expect(refused.stdout).not.toContain('moved');
      expect(tree(homeDirectory)).toEqual(before);

      const retried = home.run(startOver, {
        env: { ...env, [setting]: value(homeDirectory).trim() },
      });

      expect(retried.status).toBe(0);
      expect(retried.stdout).toContain(
        `moved: ${stendar.stateDirectory} -> ${stendar.stateDirectory}-${suffix}`,
      );
      expect(retried.stdout).toContain(
        `moved: ${stendar.configDirectory} -> ${stendar.configDirectory}-${suffix}`,
      );
      expect(existsSync(stendar.stateDirectory)).toBe(false);
      expect(readFileSync(join(`${stendar.stateDirectory}-${suffix}`, 'marker'), 'utf8')).toBe(
        'live state',
      );
    },
  );

  it.each([
    ['trailing slashes', (path: string) => `${path}//`, true],
    ['a .. through a link', (path: string) => path.replace(/\/home\//, '/home/link/../'), false],
    ['a . segment', (path: string) => path.replace(/\/home\//, '/home/./'), false],
    ['a repeated slash', (path: string) => path.replace(/\/home\//, '/home//'), false],
    ['an empty value', () => '', false],
  ] as const)(
    'reads explicit state and config settings with %s where Stendar reads its files, or refuses',
    (_name, write, accepted) => {
      const root = scratchRoot();
      const homeDirectory = join(root, 'home');
      mkdirSync(join(homeDirectory, 'deep', 'inner'), { recursive: true });
      symlinkSync(join(homeDirectory, 'deep', 'inner'), join(homeDirectory, 'link'));
      const state = join(homeDirectory, 'state');
      const config = join(homeDirectory, 'config');
      plant(state, 'live state');
      plant(config, 'live config');
      for (const path of [
        join(homeDirectory, 'deep', 'state'),
        join(homeDirectory, 'deep', 'config'),
      ]) {
        plant(path, 'look-alike');
      }
      const env = {
        HOME: homeDirectory,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: write(state),
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: write(config),
        STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: undefined,
      };
      const home = scratch(root);
      const before = tree(homeDirectory);

      const result = home.run(startOver, { env });

      if (accepted) {
        const stendar = runtimeLayout(env);
        const configFiles = dirname(join(stendar.configDirectory, 'installation-trust.json'));
        const stateFiles = dirname(join(stendar.stateDirectory, 'database'));
        expect([configFiles, stateFiles]).toEqual([config, state]);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`moved: ${state} -> ${state}-${suffix}`);
        expect(result.stdout).toContain(`moved: ${config} -> ${config}-${suffix}`);
        expect(readFileSync(join(homeDirectory, 'deep', 'state', 'marker'), 'utf8')).toBe(
          'look-alike',
        );
        expect(readFileSync(join(homeDirectory, 'deep', 'config', 'marker'), 'utf8')).toBe(
          'look-alike',
        );
        return;
      }
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('not resolved: STENDAR_LOCAL_RUNTIME_STATE_DIR=');
      expect(result.stderr).toContain('not resolved: STENDAR_LOCAL_RUNTIME_CONFIG_DIR=');
      expect(result.stderr).toContain('state: run step 2 again');
      expect(tree(homeDirectory)).toEqual(before);

      const retried = home.run(startOver, {
        env: {
          ...env,
          STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
        },
      });

      expect(retried.status).toBe(0);
      expect(retried.stdout).toContain(`moved: ${state} -> ${state}-${suffix}`);
      expect(retried.stdout).toContain(`moved: ${config} -> ${config}-${suffix}`);
    },
  );

  it.each([
    ['empty', ''],
    ['relative', 'home'],
    ['with a trailing space', 'HOME '],
  ] as const)(
    'refuses when HOME is %s, even with every directory set, and leaves the data untouched',
    (_name, homeValue) => {
      const root = scratchRoot();
      const homeDirectory = join(root, 'home');
      const home = scratch(root);
      plantLive(home);
      writeFileSync(join(homeDirectory, 'secrets.enc'), 'live secret');
      const homeSetting = homeValue === 'HOME ' ? `${homeDirectory} ` : homeValue;
      const env = {
        HOME: homeSetting,
        XDG_STATE_HOME: join(homeDirectory, 'xdg-state'),
        XDG_CONFIG_HOME: join(homeDirectory, 'xdg-config'),
      };
      if (homeValue === 'home') {
        expect(
          resolveInstallationLayout({
            platform: 'linux',
            build: 'release',
            systemInstallation: () => false,
            profileRecord: () => ({ kind: 'absent' }),
            env: {
              ...env,
              HOME: 'home',
              STENDAR_LOCAL_RUNTIME_STATE_DIR: home.state,
              STENDAR_LOCAL_RUNTIME_CONFIG_DIR: home.config,
            },
          }).kind,
        ).toBe('invalid-override');
      }
      const before = tree(homeDirectory);

      const refused = home.run(startOver, { env });

      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('not resolved: HOME=');
      expect(refused.stderr).toContain('state: run step 2 again');
      expect(refused.stdout).not.toContain('moved');
      expect(tree(homeDirectory)).toEqual(before);

      const retried = home.run(startOver, { env: { ...env, HOME: homeDirectory } });

      expect(retried.status).toBe(0);
      expect(retried.stdout).toContain(`moved: ${home.state} -> ${home.state}-${suffix}`);
    },
  );
});

describe('the documented move to a new beta build', () => {
  it('tells readers with a secret file setting to move the data by hand before it shows the set-aside command', () => {
    const page = readDocsPage('getting-started/installation.md');
    const start = page.indexOf('## Move to a new beta build');
    const section = page.slice(start, page.indexOf('### Start over on the same version', start));
    const warning = section.search(
      /When you set `STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE`, do not run the command below\..*steps 2 and 3 of \[Start over on the same version\]\(#start-over-on-the-same-version\).*without `--set-aside-old-data`\./,
    );
    const command = section.indexOf(
      '```sh\n   version=\n   "./stendar-${version:?}/bin/stendar" install --set-aside-old-data\n',
    );

    expect(warning).toBeGreaterThan(-1);
    expect(command).toBeGreaterThan(-1);
    expect(warning).toBeLessThan(command);
    expect(section).not.toMatch(/path from the note/);
  });
});
