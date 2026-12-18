import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const prepareBlock = blocks.find((block) => /^old=/m.test(block)) ?? '';
const moveBlock = blocks.find((block) => /^stendar_set_aside "/m.test(block)) ?? '';

const scratchRoots: string[] = [];

afterEach(() => {
  for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Scratch {
  readonly root: string;
  readonly state: string;
  readonly config: string;
  readonly secret: string;
  readonly run: (script: string, options?: { readonly failMove?: string }) => RunResult;
}

interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const scratch = (directories: { readonly state?: string; readonly config?: string } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-start-over-'));
  scratchRoots.push(root);
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  const realMove = spawnSync('sh', ['-c', 'command -v mv'], {
    encoding: 'utf8',
  }).stdout.trim();
  writeFileSync(join(bin, 'date'), `#!/bin/sh\necho ${suffix.slice('old-'.length)}\n`);
  chmodSync(join(bin, 'date'), 0o755);
  const state = directories.state ?? join(home, 'state');
  const config = directories.config ?? join(home, 'config');
  const secret = join(home, 'secrets.enc');
  const run: Scratch['run'] = (script, options = {}) => {
    writeFileSync(
      join(bin, 'mv'),
      options.failMove === undefined
        ? `#!/bin/sh\nexec '${realMove}' "$@"\n`
        : `#!/bin/sh\nif [ "$1" = '${options.failMove}' ]; then echo "mv: refused $1" >&2; exit 1; fi\nexec '${realMove}' "$@"\n`,
    );
    chmodSync(join(bin, 'mv'), 0o755);
    const result = spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HOME: home,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
        STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: secret,
      },
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
  return { root, state, config, secret, run } satisfies Scratch;
};

const tree = (root: string): Record<string, string> => {
  const entries: Record<string, string> = {};
  for (const entry of readdirSync(root, {
    recursive: true,
    encoding: 'utf8',
  })) {
    const path = join(root, entry);
    entries[entry] = statSync(path).isDirectory() ? '<dir>' : readFileSync(path, 'utf8');
  }
  return entries;
};

const plant = (path: string, contents: string) => {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'marker'), contents);
};

const plantLive = ({ state, config, secret }: Scratch) => {
  plant(state, 'live state');
  plant(config, 'live config');
  writeFileSync(secret, 'live secret');
};

describe('the documented same-version start-over', () => {
  it('names the paths block, the suffix and helper block, and the move block', () => {
    expect(pathsBlock).toMatch(/^state=/m);
    expect(prepareBlock).toMatch(/^stendar_set_aside\(\)/m);
    expect(moveBlock).not.toMatch(/^old=/m);
  });

  it('moves the state, config and secret file beside themselves under one fresh suffix', () => {
    const home = scratch();
    plantLive(home);

    const result = home.run([pathsBlock, prepareBlock, moveBlock].join('\n'));

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`moved: ${home.state} -> ${home.state}-${suffix}`);
    expect(result.stdout).toContain(`moved: ${home.config} -> ${home.config}-${suffix}`);
    expect(result.stdout).toContain(`moved: ${home.secret} -> ${home.secret}-${suffix}`);
    expect(tree(join(home.root, 'home'))).toEqual({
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
      const home = scratch();
      plantLive(home);
      const earlier = join(home.root, 'home', `${taken}-${suffix}`);
      if (taken === 'secrets.enc') writeFileSync(earlier, 'earlier backup');
      else plant(earlier, 'earlier backup');
      const before = tree(join(home.root, 'home'));

      const result = home.run([pathsBlock, prepareBlock, moveBlock].join('\n'));

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`taken: ${earlier} already exists`);
      expect(result.stdout).not.toContain('moved:');
      expect(tree(join(home.root, 'home'))).toEqual(before);
    },
  );

  it('stops at a failed move and finishes under the same suffix when run again', () => {
    const home = scratch();
    plantLive(home);

    const result = home.run(
      [
        pathsBlock,
        prepareBlock,
        moveBlock,
        'echo "first run: $?"',
        'PATH="${PATH#*:}"',
        moveBlock,
      ].join('\n'),
      { failMove: home.config },
    );

    const [first = '', second = ''] = result.stdout.split(/^first run: .*$/m);
    expect(result.stdout).toMatch(/^first run: [1-9]/m);
    expect(result.stderr).toContain(`stopped: ${home.config} did not move`);
    expect(first).toContain(`moved: ${home.state} -> ${home.state}-${suffix}`);
    expect(first).not.toContain(`moved: ${home.secret}`);
    expect(second).toContain(`already moved: ${home.state} -> ${home.state}-${suffix}`);
    expect(second).toContain(`moved: ${home.config} -> ${home.config}-${suffix}`);
    expect(second).toContain(`moved: ${home.secret} -> ${home.secret}-${suffix}`);
    expect(result.status).toBe(0);
    expect(tree(join(home.root, 'home'))).toEqual({
      [`state-${suffix}`]: '<dir>',
      [`state-${suffix}/marker`]: 'live state',
      [`config-${suffix}`]: '<dir>',
      [`config-${suffix}/marker`]: 'live config',
      [`secrets.enc-${suffix}`]: 'live secret',
    });
  });

  it('reports a config directory inside the state directory as moved with it', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-start-over-nested-'));
    scratchRoots.push(root);
    const state = join(root, 'home', 'state');
    const home = scratch({ state, config: join(state, 'config') });
    plantLive(home);

    const result = home.run([pathsBlock, prepareBlock, moveBlock].join('\n'));

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`moved: ${state} -> ${state}-${suffix}`);
    expect(result.stdout).toContain(`not there: ${home.config}`);
    expect(tree(join(root, 'home'))).toEqual({
      [`state-${suffix}`]: '<dir>',
      [`state-${suffix}/marker`]: 'live state',
      [`state-${suffix}/config`]: '<dir>',
      [`state-${suffix}/config/marker`]: 'live config',
    });
  });
});
