import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { openMcpStdioSession } from '../src/mcp-stdio-client.js';

const fakeMcp = join(import.meta.dirname, 'fake-mcp-stdio.ts');
const answeredSchema = z.object({ pid: z.number() });
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('MCP stdio session', () => {
  it('answers every tool call from one server process and writes its stderr when it closes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'verify-stendar-mcp-session-'));
    directories.push(directory);
    const stderrPath = join(directory, 'stderr.log');
    const session = await openMcpStdioSession({
      command: process.execPath,
      args: [fakeMcp],
      cwd: directory,
      env: { PATH: process.env.PATH },
      protocol: '2025-06-18',
      stderrPath,
      signal: AbortSignal.timeout(20_000),
    });
    const answers = [];
    try {
      for (let call = 0; call < 3; call += 1) {
        answers.push(await session.callTool({ name: 'stendar_capabilities', arguments: {} }));
      }
    } finally {
      await session.close();
    }

    expect(answers.map((answer) => answer.isError)).toEqual([false, false, false]);
    expect(
      new Set(answers.map((answer) => answeredSchema.parse(JSON.parse(answer.text)).pid)).size,
    ).toBe(1);
    expect(existsSync(stderrPath)).toBe(true);
  });
});
