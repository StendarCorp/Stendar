import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'process-signal-policy(signal-owner)';

function lintSource(source: string, options: { name?: string; under?: string } = {}) {
  const directory = mkdtempSync(
    join(repositoryRoot, options.under ?? 'control/src', 'process-signal-fixture-'),
  );
  try {
    const file = join(directory, options.name ?? 'module.ts');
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

const livenessBySignalZero = [
  'export const alive = (pid: number): boolean => {',
  '  try {',
  '    process.kill(pid, 0);',
  '    return true;',
  '  } catch {',
  '    return false;',
  '  }',
  '};',
].join('\n');

const signals = [
  ['a liveness check by signal 0', livenessBySignalZero],
  ['a process.kill by PID', "export const stop = (pid: number) => process.kill(pid, 'SIGTERM');"],
  [
    'a process.kill of a group',
    "export const stop = (pid: number) => process.kill(-pid, 'SIGKILL');",
  ],
  ['a process.kill kept as a value', 'export const send = process.kill;'],
  ['a computed process.kill', "export const send = process['kill'];"],
  ['a process.kill through globalThis', 'export const send = globalThis.process.kill;'],
  ['a process.kill through global', 'export const send = global.process.kill;'],
  ['a process kept under another name', 'const host = process;\nexport const send = host.kill;'],
  [
    'an imported process default',
    "import host from 'node:process';\nexport const send = host.kill;",
  ],
  [
    'an imported process namespace',
    "import * as host from 'process';\nexport const send = host.kill;",
  ],
  ['an imported kill', "import { kill } from 'node:process';\nexport { kill };"],
  ['a re-exported kill', "export { kill } from 'process';"],
  ['a kill taken out of process', 'const { kill } = process;\nexport { kill };'],
  [
    'a process passed to a function',
    'const send = (host: NodeJS.Process, pid: number) => host.kill(pid, 0);\nsend(process, 1);',
  ],
  ['a process.kill read through Reflect', "export const send = Reflect.get(process, 'kill');"],
  [
    'a spy on process.kill',
    "import { vi } from 'vitest';\nexport const send = vi.spyOn(process, 'kill');",
  ],
  ['a process member the rule cannot read', "export const read = (key: 'kill') => process[key];"],
  ['a required process', "export const host = require('node:process');"],
  ['a dynamic process import', "export const host = await import('node:process');"],
  ['a getBuiltinModule of process', "export const host = process.getBuiltinModule('process');"],
  [
    'a createRequire of process',
    "import { createRequire } from 'node:module';\nexport const host = createRequire(import.meta.url)('process');",
  ],
  ['an import-equals require of process', "import host = require('process');\nexport { host };"],
  ['a re-exported process module', "export * from 'node:process';"],
  [
    'a process default read through a namespace',
    "import * as host from 'node:process';\nexport const send = host.default.kill;",
  ],
  [
    'a process loaded by an aliased require',
    "import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nexport const host = load('node:process');",
  ],
  [
    'a getBuiltinModule kept as a value',
    "const load = process.getBuiltinModule;\nexport const host = load('node:fs');",
  ],
  ['a process loaded through module.require', "export const host = module.require('process');"],
  [
    'a module loaded by an aliased require from a name the rule cannot read',
    "import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nexport const stop = (name: string, pid: number) => load(name).kill(pid, 'SIGKILL');",
  ],
  [
    'a module.require of a name the rule cannot read',
    'export const load = (name: string) => module.require(name);',
  ],
  ['a process loaded through require.call', "export const host = require.call(null, 'process');"],
  [
    'a module loaded through require.apply',
    "export const host = require.apply(null, ['process']);",
  ],
  [
    'a module loaded by an unnamed createRequire from a name the rule cannot read',
    "import { createRequire } from 'node:module';\nexport const load = (name: string) => createRequire(import.meta.url)(name);",
  ],
  [
    'a module loaded by a namespace createRequire from a name the rule cannot read',
    "import * as loading from 'node:module';\nexport const load = (name: string) => loading.createRequire(import.meta.url)(name);",
  ],
  [
    'a module loaded by an assigned createRequire from a name the rule cannot read',
    "import { createRequire } from 'node:module';\nlet load: (name: string) => unknown = () => undefined;\nload = createRequire(import.meta.url);\nexport const loaded = (name: string) => load(name);",
  ],
  [
    'require kept under another name',
    "const load = require;\nexport const stop = (name: string, pid: number) => load(name).kill(pid, 'SIGKILL');",
  ],
  ['require passed to a function', 'const use = (load: unknown) => load;\nuse(require);'],
  ['a bound module.require', 'export const load = module.require.bind(module);'],
  [
    'a process default exported under its own name',
    "import host from 'node:process';\nexport { host };",
  ],
  ['the global process exported', 'export { process };'],
  [
    'an imported getBuiltinModule',
    "import { getBuiltinModule } from 'node:process';\nexport { getBuiltinModule };",
  ],
  ['a computed import of process', "export const host = await import(`node:${'process'}`);"],
  [
    'an import whose module this rule cannot read',
    'export const load = (name: string) => import(name);',
  ],
  [
    'an import of a URL from a pathToFileURL that is not the node:url one',
    'const pathToFileURL = (path: string) => new URL(path);\nexport const load = (path: string) => import(pathToFileURL(path).href);',
  ],
  ['a re-exported process default', "export { default } from 'node:process';"],
  [
    'globalThis kept as a value',
    'const scope = globalThis;\nexport const send = scope.process.kill;',
  ],
  ['process taken out of globalThis', 'const { process: host } = globalThis;\nexport { host };'],
  ['a rest copy of process', 'const { env, ...rest } = process;\nexport { env, rest };'],
  [
    'a kill taken out of process by assignment',
    'let kill: unknown;\n({ kill } = process);\nexport { kill };',
  ],
] as const;

describe('integration: signals by PID have one owner', () => {
  it.each(signals)('rejects %s and names the owner', (_name, source) => {
    const result = lintSource(`${source}\n`);
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('@stendar/control/resources/process-signal');
  });

  it.each([
    ['a package test', 'interfaces/cli/tests'],
    ['an integration test', 'tests/integration'],
    ['a tooling script', 'scripts'],
  ])('rejects a liveness check by signal 0 in %s', (_name, under) => {
    const result = lintSource(`${livenessBySignalZero}\n`, { under, name: 'fixture.test.ts' });
    expect(result.hits, result.output).toBe(1);
  });

  it('accepts other process members, child handles and spies on other members', () => {
    const result = lintSource(
      [
        "import type { ChildProcess } from 'node:child_process';",
        "import type { kill as Kill } from 'node:process';",
        'export type K = typeof Kill;',
        'export const pid = process.pid;',
        "export const stop = (child: ChildProcess) => child.kill('SIGTERM');",
        'export const names = { kill: 1 };',
        'export const unrelated = (target: { kill: number }) => target.kill;',
        "import { vi } from 'vitest';",
        "export const spied = vi.spyOn(process, 'exit');",
        "export const platform = Object.getOwnPropertyDescriptor(process, 'platform');",
        'export const fetcher = globalThis.fetch;',
        "export const hasProcess = typeof process === 'object';",
        'export const parent = globalThis.process.ppid;',
        "import { createRequire } from 'node:module';",
        'const load = createRequire(import.meta.url);',
        "export const resolved = load.resolve('vitest');",
        "export const loadedKind = typeof require === 'function' ? require.main : undefined;",
        "export const config = { require: true, exports: { '.': { require: { types: 'x' } } } };",
        'config.require = false;',
        "export const nested = config.exports['.'].require.types;",
        "export const named = (kind: string) => kind === 'process';",
        "export const sameKind = Array.prototype.includes.call(['process'], 'process');",
        'const { env, argv } = process;',
        'export { env, argv };',
        '',
      ].join('\n'),
      { under: 'interfaces/cli/tests', name: 'fixture.test.ts' },
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts an import of a file URL made by the node:url pathToFileURL', () => {
    const result = lintSource(
      [
        "import { pathToFileURL } from 'node:url';",
        'export const load = (path: string) => import(pathToFileURL(path).href);',
        '',
      ].join('\n'),
      { under: 'scripts', name: 'fixture.ts' },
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
    const setting = override.rules?.['process-signal-policy/signal-owner'];
    if (!Array.isArray(setting)) return [];
    return (setting[1] as { readonly owners?: Owner[] }).owners ?? [];
  });
};

describe('integration: the process-signal-policy owners list', () => {
  const owners = configuredOwners();

  it.each(owners.map((owner) => [owner.path, owner] as const))(
    '%s exists and still sends signals',
    (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
      const result = lintSource(readFileSync(absolute, 'utf8'), { name: basename(path) });
      expect(
        result.hits,
        `${path} no longer sends a signal; remove it from the owners`,
      ).toBeGreaterThan(0);
    },
  );
});

const exitedPidRule = 'process-signal-policy(exited-pid)';
const exitedPidHits = (output: string): number => output.split(exitedPidRule).length - 1;

describe('integration: a pid of a process that spawnSync, execFileSync or execSync already waited for is refused', () => {
  it.each([
    [
      'a pid read from the spawnSync result',
      "import { spawnSync } from 'node:child_process';\nexport const pid = spawnSync('true').pid;",
    ],
    [
      'a pid destructured from the spawnSync result',
      "import { spawnSync } from 'node:child_process';\nexport const { pid } = spawnSync('true');",
    ],
    [
      'a pid read from a const that holds the spawnSync result',
      "import { spawnSync } from 'node:child_process';\nconst finished = spawnSync('true');\nexport const pid = finished.pid;",
    ],
    [
      'a pid read from the result of an aliased spawnSync import',
      "import { spawnSync as run } from 'node:child_process';\nexport const pid = run('true').pid;",
    ],
    [
      'a pid read from the result of a required spawnSync',
      "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const pid = require('node:child_process').spawnSync('true').pid;",
    ],
    [
      'a pid assigned by destructuring the spawnSync result',
      "import { spawnSync } from 'node:child_process';\nlet pid = 0;\n({ pid } = spawnSync('true'));\nexport const value = pid;",
    ],
    [
      'a pid printed by a node process that spawnSync waited for',
      "import { spawnSync } from 'node:child_process';\nexport const pid = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout);",
    ],
    [
      'a pid printed by a shell that spawnSync waited for',
      "import { spawnSync } from 'node:child_process';\nexport const pid = Number(spawnSync('sh', ['-c', 'echo $$']).stdout);",
    ],
    [
      'a pid printed by a background job of a shell that spawnSync waited for',
      "import { spawnSync } from 'node:child_process';\nexport const pid = Number(spawnSync('sh', ['-c', 'true & echo $!']).stdout);",
    ],
    [
      'a pid printed by a node process that execFileSync waited for',
      "import { execFileSync } from 'node:child_process';\nexport const pid = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']));",
    ],
    [
      'a pid printed by a shell that execSync waited for',
      "import { execSync } from 'node:child_process';\nexport const pid = Number(execSync('echo $$'));",
    ],
    [
      'a pid printed by a script held in a const array',
      "import { spawnSync } from 'node:child_process';\nconst script = ['-e', 'process.stdout.write(String(process.pid))'];\nexport const pid = Number(spawnSync(process.execPath, script).stdout);",
    ],
    [
      'a pid printed by a script sent on stdin',
      "import { spawnSync } from 'node:child_process';\nexport const pid = Number(spawnSync('sh', { input: 'echo $$' }).stdout);",
    ],
    [
      'a pid read from a namespace spawnSync result',
      "import * as child from 'node:child_process';\nexport const pid = child.spawnSync('true').pid;",
    ],
  ])('rejects %s and names the recorded-process path', (_name, source) => {
    const result = lintSource(`${source}\n`, {
      under: 'tests/integration',
      name: 'fixture.test.ts',
    });

    expect(result.status).not.toBe(0);
    expect(exitedPidHits(result.output)).toBe(1);
    expect(result.output).toContain('exitedProcess from tests/processes.ts');
  });

  it('accepts the status and output of a spawnSync result and the pid of a running child', () => {
    const result = lintSource(
      [
        "import { spawn, spawnSync } from 'node:child_process';",
        "const finished = spawnSync('true', { encoding: 'utf8' });",
        'export const status = finished.status;',
        'export const output = finished.stdout;',
        "export const running = spawn('sleep', ['1']).pid;",
      ].join('\n') + '\n',
      { under: 'tests/integration', name: 'fixture.test.ts' },
    );

    expect(exitedPidHits(result.output)).toBe(0);
  });
});
