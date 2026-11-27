import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { driveMcpStdio } from '../../tooling/verify-stendar/src/mcp-stdio-client.ts';
import { inheritedProcessEnvironment } from '../../tooling/verify-stendar/src/process-environment.ts';
import { expectedTools } from '../../tooling/verify-stendar/src/scenarios/mcp-stdio-slice.ts';
import { matching } from '../matchers.js';

const REPO_ROOT = resolve(process.cwd());
const MCP_STDIO_ENTRY = 'ai/mcp/dist/bin/stdio.js';
const STDERR_CHUNK_BYTES = 64 * 1024;
const STDERR_CHUNK_COUNT = 8;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const temporaryDirectory = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const emptyInstallationEnvironment = (root: string) => ({
  ...inheritedProcessEnvironment(),
  STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(root, 'config'),
  STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'state'),
});

describe('verify-stendar MCP stdio helper', () => {
  it('starts the built MCP stdio server with an empty protocol stdout and its start line on stderr', () => {
    const entry = resolve(REPO_ROOT, MCP_STDIO_ENTRY);
    expect(existsSync(entry), 'MCP stdio dist entry must exist after workspace build').toBe(true);
    const result = spawnSync(process.execPath, [entry], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: emptyInstallationEnvironment(temporaryDirectory('verify-stendar-mcp-start-')),
      input: '',
      timeout: 5_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Stendar MCP stdio server starting');
  });

  it.each(['2026-07-28', '2025-06-18'] as const)(
    'lists the tools and records the missing credential file blocker for every requested call from the built server on %s',
    async (protocol) => {
      const dir = temporaryDirectory('verify-stendar-mcp-blocker-');
      const outputPath = join(dir, 'out.json');
      const evidence = await driveMcpStdio({
        command: process.execPath,
        args: [resolve(REPO_ROOT, MCP_STDIO_ENTRY), '--credential', 'verifier-mcp'],
        cwd: REPO_ROOT,
        env: emptyInstallationEnvironment(dir),
        protocol,
        calls: [{ name: 'stendar_query', arguments: { kind: 'action.list' } }],
        outputPath,
        stderrPath: join(dir, 'stderr.log'),
        signal: AbortSignal.timeout(15_000),
      });
      expect(evidence.protocolVersion).toBe(protocol);
      expect(evidence.tools.map((tool) => tool.name)).toEqual(
        expectedTools.map((tool) => tool.name),
      );
      expect(evidence.capabilities.isError).toBe(true);
      expect(evidence.capabilities.structuredContent).toMatchObject({
        outcome: 'blocked',
        error: { code: 'credential_file_invalid', reason: 'missing' },
      });
      expect(evidence.capabilities.textBytes).toBeGreaterThan(0);
      expect(evidence.calls).toEqual([
        {
          name: 'stendar_query',
          arguments: { kind: 'action.list' },
          isError: true,
          structuredContent: matching.objectContaining({
            tool: 'stendar_query',
            operation: 'action.list',
            outcome: 'blocked',
            error: { code: 'credential_file_invalid', reason: 'missing', retryable: false },
          }),
          text: matching.stringContaining('credential_file_invalid'),
          textBytes: matching.any(Number),
        },
      ]);
      expect(JSON.parse(readFileSync(outputPath, 'utf8'))).toEqual(evidence);
    },
  );

  it('finishes when the MCP child fills the stderr pipe instead of hanging the helper', async () => {
    const dir = temporaryDirectory('verify-stendar-mcp-stderr-');
    const flooderPath = join(dir, 'flooder.mjs');
    writeFileSync(
      flooderPath,
      `import fs from 'node:fs';
const chunk = Buffer.alloc(${String(STDERR_CHUNK_BYTES)}, 0x78);
try {
  for (let i = 0; i < ${String(STDERR_CHUNK_COUNT)}; i += 1) {
    fs.writeSync(2, chunk);
  }
} catch {
  process.exit(1);
}
process.exit(1);
`,
    );
    const stderrPath = join(dir, 'stderr.log');
    await expect(
      driveMcpStdio({
        command: process.execPath,
        args: [flooderPath],
        cwd: REPO_ROOT,
        env: emptyInstallationEnvironment(dir),
        protocol: '2025-06-18',
        outputPath: join(dir, 'out.json'),
        stderrPath,
        signal: AbortSignal.timeout(15_000),
      }),
    ).rejects.toThrow();
    expect(readFileSync(stderrPath).length).toBeGreaterThanOrEqual(
      STDERR_CHUNK_BYTES * STDERR_CHUNK_COUNT,
    );
  });
});
