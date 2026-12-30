import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from './isolated-home.js';

const builtToolListing = join(
  realpathSync(new URL('../interfaces/cli/node_modules/@stendar/mcp', import.meta.url)),
  'dist/tool-listing.json',
);
const reporter = fileURLToPath(new URL('fixtures/report-loaded-code.ts', import.meta.url));

interface LoadedFile {
  readonly file: string;
  readonly bytes: number;
}

const reportedFiles = (stderr: string): readonly LoadedFile[] =>
  [...stderr.matchAll(/^loaded (\d+) (.+)$/gmu)].map(([, bytes = '', file = '']) => ({
    file,
    bytes: Number(bytes),
  }));

const request = (id: number, method: string, params: unknown) =>
  `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;

const codeLoadedBeforeTheToolList = (program: string, environment: NodeJS.ProcessEnv) =>
  new Promise<readonly LoadedFile[]>((resolve, reject) => {
    const home = mkdtempSync(join(tmpdir(), 'stendar-mcp-start-'));
    const child = spawn(process.execPath, ['--import', reporter, program], {
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, HOME: home, ...environment },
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
      if (stderr.includes('\nloaded all\n')) resolve(reportedFiles(stderr));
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

export const loadedBeforeTheToolList = async (
  program: string,
  environment: NodeJS.ProcessEnv = {},
) => {
  const loaded = await codeLoadedBeforeTheToolList(program, environment);
  const own = loaded.filter(
    ({ file }) => packageOf(file) === undefined && file !== builtToolListing,
  );
  return {
    ownKilobytes: own.reduce((sum, { bytes }) => sum + bytes, 0) / 1024,
    packages: [...new Set(loaded.flatMap(({ file }) => packageOf(file) ?? []))].toSorted(),
    filesWithNoCode: loaded.flatMap(({ file, bytes }) => (bytes === 0 ? [file] : [])),
    programAndList: [realpathSync(program), builtToolListing].filter((expected) =>
      loaded.some(({ file }) => file === expected),
    ),
  };
};
