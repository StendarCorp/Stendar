import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'file-write-policy(state-file-helper)';

function lintSource(source: string, name = 'module.ts') {
  const directory = mkdtempSync(join(repositoryRoot, 'control/src', 'file-write-fixture-'));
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

const writes = [
  ['a writeFileSync', "import { writeFileSync } from 'node:fs';\nwriteFileSync('a', 'b');"],
  ['a writeSync', "import { writeSync } from 'fs';\nwriteSync(1, 'b');"],
  [
    'a writeFile from fs/promises',
    "import { writeFile } from 'node:fs/promises';\nawait writeFile('a', 'b');",
  ],
  ['an appendFileSync', "import { appendFileSync } from 'node:fs';\nappendFileSync('a', 'b');"],
  [
    'a createWriteStream',
    "import { createWriteStream } from 'node:fs';\nexport const s = createWriteStream('a');",
  ],
  ['a renamed writeFileSync', "import { writeFileSync as put } from 'node:fs';\nput('a', 'b');"],
  ['a namespace writeFileSync', "import * as fs from 'node:fs';\nfs.writeFileSync('a', 'b');"],
  ['a default import writeSync', "import fs from 'node:fs';\nfs.writeSync(1, 'b');"],
  [
    'a writeFile through fs.promises',
    "import fs from 'node:fs';\nawait fs.promises.writeFile('a', 'b');",
  ],
  [
    'a writeFile through the promises import',
    "import { promises } from 'node:fs';\nawait promises.writeFile('a', 'b');",
  ],
  [
    'a writeSync passed as a value',
    "import { writeSync } from 'node:fs';\nexport const writer = { write: writeSync };",
  ],
  [
    'an openSync with a write flag string',
    "import { openSync } from 'node:fs';\nexport const fd = openSync('a', 'w');",
  ],
  [
    'an open with an append flag string',
    "import { open } from 'node:fs/promises';\nexport const file = await open('a', 'a+');",
  ],
  [
    'an openSync with write constants',
    "import { constants, openSync } from 'node:fs';\nexport const fd = openSync('a', constants.O_WRONLY | constants.O_CREAT);",
  ],
  [
    'an openSync with flags held in a constant',
    "import { constants, openSync } from 'node:fs';\nconst flags = constants.O_RDWR;\nexport const fd = openSync('a', flags);",
  ],
  [
    'an openSync with flags the rule cannot read',
    "import { openSync } from 'node:fs';\nexport const open = (flags: number) => openSync('a', flags);",
  ],
  [
    'an openSync passed as a value',
    "import { openSync } from 'node:fs';\nexport const opener = [openSync];",
  ],
  [
    'a computed namespace member',
    "import * as fs from 'node:fs';\nexport const f = fs['write' + 'Sync'];",
  ],
  ['a copyFileSync', "import { copyFileSync } from 'node:fs';\ncopyFileSync('a', 'b');"],
  ['a cp from fs/promises', "import { cp } from 'node:fs/promises';\nawait cp('a', 'b');"],
  ['a truncateSync', "import fs from 'node:fs';\nfs.truncateSync('a', 0);"],
  [
    'a WriteStream',
    "import { WriteStream } from 'node:fs';\nexport const s = new WriteStream('a');",
  ],
  [
    'a write function destructured from the module',
    "import * as fs from 'node:fs';\nconst { writeFileSync } = fs;\nwriteFileSync('a', 'b');",
  ],
  [
    'a write through an alias of the module',
    "import fs from 'node:fs';\nconst files = fs;\nfiles.writeFileSync('a', 'b');",
  ],
  ['the module passed as a value', "import fs from 'node:fs';\nexport const modules = { fs };"],
  ['a re-exported write function', "export { writeFileSync } from 'node:fs';"],
  ['a re-export of the whole module', "export * from 'node:fs/promises';"],
  ['an import-equals require', "import fs = require('node:fs');\nexport { fs };"],
  ['a getBuiltinModule of fs', "export const fs = process.getBuiltinModule('node:fs');"],
  ['a template literal require', 'const fs = require(`fs`);\nexport { fs };'],
  ['a concatenated dynamic import', "export const fs = import('node:' + 'fs');"],
  ['a required fs module', "const fs = require('node:fs');\nexport { fs };"],
  ['a dynamic fs import', "export const fs = import('node:fs/promises');"],
] as const;

describe('integration: state files are written only through the state-file helper', () => {
  it.each(writes)('rejects %s in product source and names the helper', (_name, source) => {
    const result = lintSource(`${source}\n`);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('@stendar/control/resources/state-file');
  });

  it('accepts reads, read-only opens, type imports, property names and unrelated write methods', () => {
    const result = lintSource(
      [
        "import { closeSync, constants, openSync, readFileSync } from 'node:fs';",
        "import { open } from 'node:fs/promises';",
        "import type { writeFileSync as Write } from 'node:fs';",
        'export const contents = readFileSync("a", "utf8");',
        'export const fd = openSync("a", constants.O_RDONLY | constants.O_NOFOLLOW);',
        'export const plain = openSync("a");',
        'export const read = openSync("a", "r");',
        'export const file = await open("a", "r");',
        'closeSync(fd);',
        'export const names = { writeSync: 1, writeFileSync: 2 };',
        'export const stream = (out: { write: (text: string) => void }) => out.write("x");',
        'export const field = (shape: { writeFile: number }) => shape.writeFile;',
        'export type T = typeof Write;',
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
    const setting = override.rules?.['file-write-policy/state-file-helper'];
    if (!Array.isArray(setting)) return [];
    return (setting[1] as { readonly owners?: Owner[] }).owners ?? [];
  });
};

describe('integration: the file-write-policy owners list', () => {
  const owners = configuredOwners();

  it('lists the state-file helper', () => {
    expect(owners.map(({ path }) => path)).toContain('control/src/resources/state-file.ts');
  });

  it.each(owners.map((owner) => [owner.path, owner] as const))(
    '%s exists and still writes a file',
    (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
      const result = lintSource(readFileSync(absolute, 'utf8'), basename(path));
      expect(
        result.hits,
        `${path} no longer writes a file; remove it from the owners`,
      ).toBeGreaterThan(0);
    },
  );
});
