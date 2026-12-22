import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { declarationsByRule } from '../../../scripts/ci/feature-verification.ts';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { matching } from '../../../tests/matchers.js';
import { toolListing } from '../src/server.js';

const builtHttpEntry = fileURLToPath(new URL('../dist/bin/streamable-http.js', import.meta.url));
const found = declarationsByRule(fileURLToPath(new URL('../../..', import.meta.url)));
const declarations = (rule: string) => found.get(rule) ?? [];

const toolConstants = new Map(
  declarations('MCP tool constant *_TOOL').map((text) => {
    const [name = '', value = ''] = text.split(' = ');
    return [name, value.replaceAll('"', '')] as const;
  }),
);

it('sees the declaration of every tool that the server lists, and of no other', () => {
  const declared = declarations('MCP tool call registerTool, defineTool').flatMap((text) => {
    const constant = /^defineTool\((\w+)\)$/u.exec(text)?.[1];
    return constant === undefined ? [] : [toolConstants.get(constant)];
  });

  expect(declared.toSorted()).toEqual(
    toolListing()
      .tools.map(({ name }) => name)
      .toSorted(),
  );
});

it('sees the flags that the HTTP launcher logs in its usage line, and the one that the stdio launcher takes', () => {
  const usage = spawnSync(process.execPath, [builtHttpEntry], {
    encoding: 'utf8',
    env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
  }).stderr;
  const named = /Usage: [^\n]*/u.exec(usage)?.[0].match(/--[a-z-]+/gu) ?? [];

  expect(named).toContain('--credential');
  expect(declarations('http launcher flags')).toEqual(matching.arrayContaining(named));
  expect(declarations('stdio launcher flags')).toEqual(['--credential']);
});
