import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const sentinel = 'NO_DISPATCHED_GRANT';

const declaringFiles = new Set([
  'control/src/contracts/operation-contract.ts',
  'control/src/contracts/assembly.ts',
  'control/src/contracts/index.ts',
  'control/src/identity/owner/assembly.ts',
]);

const reviewedNonGrantPaths: Readonly<Record<string, number>> = {
  'control/src/actions/operations.ts': 1,
  'control/src/authority/operations.ts': 1,
  'control/src/authority/financial-operations.ts': 1,
  'control/src/authority/messaging/operations.ts': 1,
  'apps/local-runtime/src/composition/relay-links.ts': 2,
};

const productionUses = (): Record<string, number> => {
  const files = execFileSync('git', ['ls-files', '--', '*.ts'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  })
    .split('\n')
    .filter((file) =>
      /^(?:control|harness\/[^/]+|apps\/[^/]+|interfaces\/[^/]+)\/src\//u.test(file),
    )
    .filter((file) => !declaringFiles.has(file));
  const uses: Record<string, number> = {};
  for (const file of files) {
    const count = readFileSync(resolve(repositoryRoot, file), 'utf8')
      .split('\n')
      .filter(
        (line) => line.includes(sentinel) && !/^\s*(?:import\b|NO_DISPATCHED_GRANT,$)/u.test(line),
      )
      .filter((line) => !line.includes(`import { ${sentinel}`)).length;
    if (count > 0) uses[file] = count;
  }
  return uses;
};

describe('grant commit evidence', () => {
  it('passes the no-grant marker only on the reviewed paths that commit no grant, so a grant program cannot run without the evidence the dispatcher admitted', () => {
    expect(productionUses()).toEqual(reviewedNonGrantPaths);
  });
});
