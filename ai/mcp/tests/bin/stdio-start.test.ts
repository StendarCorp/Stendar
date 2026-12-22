import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { isolatedChildEnvironment } from '../../../../tests/isolated-home.js';

const builtStdioEntry = fileURLToPath(new URL('../../dist/bin/stdio.js', import.meta.url));
const builtToolListing = fileURLToPath(new URL('../../dist/tool-listing.json', import.meta.url));
const reporter = fileURLToPath(new URL('../fixtures/report-loaded-code.ts', import.meta.url));

const OWN_CODE_LIMIT_KILOBYTES = 100;

const ReportSchema = z.object({
  loaded: z.array(z.object({ file: z.string(), bytes: z.number() })),
});

const request = (id: number, method: string, params: unknown) =>
  `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;

const codeLoadedBeforeTheToolList = () =>
  new Promise<z.infer<typeof ReportSchema>['loaded']>((resolve, reject) => {
    const home = mkdtempSync(join(tmpdir(), 'stendar-mcp-start-'));
    const child = spawn(process.execPath, ['--import', reporter, builtStdioEntry], {
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    onTestFinished(() => {
      child.kill('SIGKILL');
      rmSync(home, { recursive: true, force: true });
    });
    let stderr = '';
    child.stdout.resume();
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
      const report = stderr.split('\n').find((line) => line.startsWith('{"loaded":'));
      if (report !== undefined && stderr.endsWith('\n')) {
        resolve(ReportSchema.parse(JSON.parse(report)).loaded);
      }
    });
    child.on('exit', (code) => {
      reject(new Error(`stendar-mcp-stdio exited ${String(code)} with no tool list\n${stderr}`));
    });
    child.stdin.write(
      request(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'start-test-client', version: '0.0.0' },
      }) +
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` +
        request(2, 'tools/list', {}),
    );
  });

const packageOf = (file: string): string | undefined =>
  /\/node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*\/node_modules\/)/u.exec(file)?.[1];

it('answers with its tools after loading less than 100 kB of its own code, because Codex starts a conversation without a server that takes over a second', async () => {
  const loaded = await codeLoadedBeforeTheToolList();

  const own = loaded.filter(
    ({ file }) => packageOf(file) === undefined && file !== builtToolListing,
  );
  const packages = new Set(loaded.flatMap(({ file }) => packageOf(file) ?? []));
  expect(own.map(({ file }) => file)).toContain(builtStdioEntry);
  expect(own.reduce((sum, { bytes }) => sum + bytes, 0) / 1024).toBeLessThan(
    OWN_CODE_LIMIT_KILOBYTES,
  );
  expect(loaded.map(({ file }) => file)).toContain(builtToolListing);
  expect([...packages].toSorted()).toEqual([
    '@modelcontextprotocol/core',
    '@modelcontextprotocol/server',
    'effect',
    'zod',
  ]);
}, 60_000);
