import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'signal-policy(termination-owner)';

function lintSource(source: string, name = 'module.ts', under = 'control/src') {
  const directory = mkdtempSync(join(repositoryRoot, under, 'signal-fixture-'));
  try {
    const file = join(directory, name);
    writeFileSync(file, source);
    const result = spawnSync('corepack', ['pnpm', 'lint', file], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    const output = result.stdout + result.stderr;
    return { status: result.status, output, hits: output.split(rule).length - 1 };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const handlers = [
  ['a process.on for SIGINT', "process.on('SIGINT', () => {});"],
  ['a process.once for SIGTERM', "process.once('SIGTERM', () => {});"],
  ['a process.prependListener for SIGHUP', "process.prependListener('SIGHUP', () => {});"],
  ['a process.addListener for SIGINT', "process.addListener('SIGINT', () => {});"],
  ['a process.off for SIGTERM', "process.off('SIGTERM', () => {});"],
  ['a process.removeListener for SIGHUP', "process.removeListener('SIGHUP', () => {});"],
  ['a removal of every process listener', 'process.removeAllListeners();'],
  ['a signal name held in a const', "const name = 'SIGTERM';\nprocess.once(name, () => {});"],
  [
    'an event name the rule cannot read',
    'export const listen = (event: string) => process.on(event, () => {});',
  ],
  ['a process.on through globalThis', "globalThis.process.on('SIGINT', () => {});"],
  ['a process kept under another name', "const host = process;\nhost.on('SIGINT', () => {});"],
  [
    'an imported process default',
    "import host from 'node:process';\nhost.once('SIGTERM', () => {});",
  ],
  [
    'an imported process namespace',
    "import * as host from 'process';\nhost.on('SIGHUP', () => {});",
  ],
  ['an imported listener method', "import { on } from 'node:process';\non('SIGINT', () => {});"],
  ['a listener method kept as a value', 'export const listen = process.on;'],
  ['a listener method taken out of process', 'const { once } = process;\nexport { once };'],
  ['a computed process member', "export const member = (key: 'on') => process[key];"],
  [
    'an events.once on process',
    "import { once } from 'node:events';\nexport const stopped = once(process, 'SIGINT');",
  ],
  [
    'an EventEmitter.on on process',
    "import { EventEmitter } from 'events';\nexport const stops = EventEmitter.on(process, 'SIGTERM');",
  ],
  ['a process assigned to a variable later', 'let host;\nhost = process;\nexport { host };'],
  ['a process.on through global', "global.process.once('SIGHUP', () => {});"],
  ['a process inside an array', 'export const [host] = [process];'],
  ['a process inside an object', 'export const holder = { host: process };'],
  ['a process read through Reflect', "export const listen = Reflect.get(process, 'on');"],
  [
    'a listener method called through call',
    "import { EventEmitter } from 'node:events';\nEventEmitter.prototype.on.call(process, 'SIGINT', () => {});",
  ],
  [
    'a process passed to a destructuring parameter',
    "const listen = ({ on }: { on: (event: string) => void }) => on('SIGINT');\nlisten(process);",
  ],
  ['a process taken out of globalThis', 'const { process: host } = globalThis;\nexport { host };'],
  ['globalThis kept as a value', 'const scope = globalThis;\nexport { scope };'],
  ['a dynamic process import', "export const host = await import('node:process');"],
  ['a required process module', "export const host = require('process');"],
  [
    'a process module from a created require',
    "import { createRequire } from 'node:module';\nexport const host = createRequire(import.meta.url)('node:process');",
  ],
  [
    'a process module from a named require',
    "import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nexport const host = load('process');",
  ],
  ['a process module from module.require', "export const host = module.require('node:process');"],
  ['a re-exported listener method', "export { once } from 'node:process';"],
  ['a re-exported process module', "export * from 'node:process';"],
] as const;

describe('integration: termination signals have one owner', () => {
  it.each(handlers)('rejects %s in product source and names the owner', (_name, source) => {
    const result = lintSource(`${source}\n`);
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('@stendar/control/resources/termination');
  });

  it('rejects a signal handler in a repository script', () => {
    const result = lintSource("process.on('SIGTERM', () => {});\n", 'script.mjs', 'scripts');
    expect({ status: result.status, hits: result.hits }, result.output).toEqual({
      status: 1,
      hits: 1,
    });
  });

  it('accepts a dynamic import of a file URL', () => {
    const result = lintSource(
      "import { pathToFileURL } from 'node:url';\nexport const loaded = (path: string) => import(pathToFileURL(path).href);\n",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts other process events, other members and unrelated emitters', () => {
    const result = lintSource(
      [
        "import { once } from 'node:events';",
        "import { on } from 'node:process';",
        "on('exit', () => {});",
        "import type { on as On } from 'node:process';",
        "process.on('exit', () => {});",
        "process.once('SIGWINCH', () => {});",
        "process.on('uncaughtException', () => {});",
        "export const home = process.env['HOME'];",
        'export const pid = process.pid;',
        'export const names = { on: 1, once: 2 };',
        'export const emitter = (stream: NodeJS.EventEmitter) => once(stream, "close");',
        'export const listen = (stream: NodeJS.EventEmitter) => stream.on("SIGINT", () => {});',
        'export type T = typeof On;',
        'export const unrelated = (stream: { on: number }) => ({ on: stream.on });',
        'export const platform = globalThis.process.platform;',
        "export const hasProcess = typeof process === 'object';",
        'const { env, argv } = process;',
        'export { env, argv };',
        '',
      ].join('\n'),
    );
    expect(result.status, result.output).toBe(0);
  });
});

interface Owner {
  readonly path: string;
  readonly reason: string;
}

const configuredOwners = (): readonly Owner[] => {
  const config = JSON.parse(readFileSync(join(repositoryRoot, '.oxlintrc.json'), 'utf8')) as {
    readonly overrides: readonly { readonly rules?: Record<string, unknown> }[];
  };
  return config.overrides.flatMap((override) => {
    const setting = override.rules?.['signal-policy/termination-owner'];
    if (!Array.isArray(setting)) return [];
    return (setting[1] as { readonly owners?: Owner[] }).owners ?? [];
  });
};

describe('integration: the signal-policy owners list', () => {
  const owners = configuredOwners();

  it('lists only the termination module', () => {
    expect(owners.map(({ path }) => path)).toEqual(['control/src/resources/termination.ts']);
  });

  it.each(owners.map((owner) => [owner.path, owner] as const))(
    '%s exists and still installs signal handlers',
    (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
      const result = lintSource(readFileSync(absolute, 'utf8'), basename(path));
      expect(
        result.output,
        `${path} no longer installs a signal handler; remove it from the owners`,
      ).toMatch(/Found process\.(on|once|prependListener|addListener) /u);
    },
  );
});
