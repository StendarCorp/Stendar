import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { loadedBeforeTheToolList } from '../../../../tests/mcp-start.js';
import { matching } from '../../../../tests/matchers.js';

const builtStdioEntry = fileURLToPath(new URL('../../dist/bin/stdio.js', import.meta.url));

it('answers with its tools after loading less than 100 kB of its own code, because Codex starts a conversation without a server that takes over a second', async () => {
  const started = await loadedBeforeTheToolList(builtStdioEntry);

  expect(started.ownKilobytes).toBeLessThan(100);
  expect(started).toMatchObject({
    packages: ['@modelcontextprotocol/core', '@modelcontextprotocol/server', 'effect', 'zod'],
    filesWithNoCode: [],
    programAndList: [builtStdioEntry, matching.stringMatching(/\/tool-listing\.json$/u)],
  });
}, 60_000);
