import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import type { DownloadLimits } from './pinned-download.ts';

const checkout = fileURLToPath(new URL('../../', import.meta.url));

const digestOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

export const run = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> =>
  new Promise((resolve) => {
    const child = execFile(command, args, { ...options, timeout: 110_000 }, (_error, out, err) => {
      resolve({ status: child.exitCode, stdout: out, stderr: err });
    });
  });

export async function gitleaksRelease({
  program,
  served,
  archiveSha256,
  programSha256,
  answer = (response, _request, release) => response.end(release),
}: {
  readonly program: Buffer;
  readonly served?: Buffer;
  readonly archiveSha256?: string;
  readonly programSha256?: string;
  readonly answer?: (response: ServerResponse, request: number, release: Buffer) => void;
}) {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-gitleaks-release-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'gitleaks'), program, { mode: 0o755 });
  execFileSync('tar', ['-czf', 'gitleaks.tar.gz', 'gitleaks'], { cwd: directory });
  const archive = served ?? readFileSync(join(directory, 'gitleaks.tar.gz'));
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    answer(response, requests, archive);
  });
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP fixture address');
  const pinned = [
    'gitleaks.tar.gz',
    archiveSha256 ?? digestOf(archive),
    `http://127.0.0.1:${address.port}/gitleaks.tar.gz`,
    programSha256 ?? digestOf(program),
  ].join('\n');
  return {
    requests: () => requests,
    useIn: (repository: string, limits?: DownloadLimits) => {
      const security = join(repository, 'scripts', 'security');
      mkdirSync(join(repository, '.githooks'), { recursive: true });
      mkdirSync(security, { recursive: true });
      for (const file of [
        '.githooks/pre-commit',
        'scripts/security/pinned-download.ts',
        'scripts/security/download-limits.json',
      ]) {
        copyFileSync(join(checkout, file), join(repository, file));
      }
      if (limits !== undefined) {
        writeFileSync(join(security, 'download-limits.json'), JSON.stringify(limits));
      }
      writeFileSync(
        join(security, 'gitleaks-artifact.ts'),
        `console.log(process.argv[2] === '--version' ? 'fixture-version' : ${JSON.stringify(pinned)});\n`,
      );
    },
  };
}
