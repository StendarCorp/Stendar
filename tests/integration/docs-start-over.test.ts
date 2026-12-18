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
import { join } from 'node:path';
import { encryptedCustodyFilePath } from '../../control/src/lifecycle/installation-layout.ts';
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
  const run = (script: string, options: { readonly failMove?: string } = {}): RunResult => {
    const refusedOnce = join(bin, 'refused-once');
    writeFileSync(
      join(bin, 'mv'),
      options.failMove === undefined
        ? `#!/bin/sh\nexec '${realMove}' "$@"\n`
        : `#!/bin/sh\nif [ "$1" = '${options.failMove}' ] && [ ! -e '${refusedOnce}' ]; then : > '${refusedOnce}'; echo "mv: refused $1" >&2; exit 1; fi\nexec '${realMove}' "$@"\n`,
    );
    chmodSync(join(bin, 'mv'), 0o755);
    const result = spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      cwd: layout.cwd ?? home,
      env: {
        PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: home,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
        STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: secretSetting,
      },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const stendarSecretFile = () =>
    encryptedCustodyFilePath({
      env: { STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: secretSetting },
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
    expect(pathsBlock).toMatch(/^state=/m);
    expect(resolveBlock).toMatch(/^secret=/m);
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
    expect(result.stdout).toContain(`with: ${home.config} goes with ${state}`);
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
    expect(first).toContain(`with: ${state} goes with ${config}`);
    expect(result.stderr).toContain(`stopped: ${config} did not move`);
    expect(result.stderr).toContain(`left: ${secret} did not move`);
    expect(second).toContain(`with: ${state} goes with ${config}`);
    expect(second).toContain(`moved: ${config} -> ${config}-${suffix}`);
    expect(second).toContain(`with: ${secret} goes with ${config}`);
    expect(third).toContain(`with: ${state} goes with ${config}`);
    expect(third).toContain(`already moved: ${config} -> ${config}-${suffix}`);
    expect(third).toContain(`with: ${secret} goes with ${config}`);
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
    expect(first).toContain(`with: ${both} goes with ${both}`);
    expect(first).not.toContain('already moved');
    expect(result.stdout).toMatch(/^run ended: 0$/m);
    expect(second).toContain(`already moved: ${both} -> ${both}-${suffix}`);
    expect(second).toContain(`with: ${both} goes with ${both}`);
    expect(result.status).toBe(0);
    expect(tree(home.home)).toEqual({
      [`stendar-${suffix}`]: '<dir>',
      [`stendar-${suffix}/marker`]: 'live state and config',
      [`secrets.enc-${suffix}`]: 'live secret',
    });
  });

  it.each([' ../secrets.enc ', 'through/../../secrets.enc'])(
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
});
