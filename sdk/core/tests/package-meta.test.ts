import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageJsonPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');

describe('@stendar/core package metadata', () => {
  it('declares engines.node matching the repo Node >=26.14.0 pin', () => {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      engines?: { node?: string };
    };
    expect(pkg.engines?.node).toBe('>=26.14.0');
  });
});
