import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';
import { isMap, isSeq, parseDocument } from 'yaml';
import { isolatedChildEnvironment } from './isolated-home.ts';

const checkout = fileURLToPath(new URL('../', import.meta.url));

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
  answer = (response, _request, release) => response.end(release),
}: {
  readonly program: Buffer;
  readonly served?: Buffer;
  readonly archiveSha256?: string;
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
  server.on('connect', (_request, socket) => {
    requests += 1;
    socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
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
  const sha256 = archiveSha256 ?? digestOf(archive);
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const curl = execFileSync('bash', ['-c', 'command -v curl'], { encoding: 'utf8' }).trim();
  writeFileSync(
    join(bin, 'curl'),
    `#!/usr/bin/env bash\nexec '${curl}' "\${@/#https:\\/\\/github.com\\/*/http://127.0.0.1:${address.port}/}"\n`,
    { mode: 0o755 },
  );
  const pauses = join(directory, 'pauses');
  writeFileSync(join(bin, 'sleep'), `#!/bin/sh\necho "$1" >> '${pauses}'\n`, { mode: 0o755 });
  return {
    archive,
    sha256,
    pauses: () => readFileSync(pauses, 'utf8').trim().split('\n').map(Number),
    path: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    address: `localhost:${address.port}`,
    requests: () => requests,
    useIn: (repository: string) => {
      const security = join(repository, 'scripts', 'security');
      for (const directory of ['.githooks', 'scripts/security']) {
        cpSync(join(checkout, directory), join(repository, directory), { recursive: true });
      }
      writeFileSync(
        join(security, 'gitleaks-artifact.ts'),
        `console.log(process.argv[2] === '--version' ? 'fixture-version' : ${JSON.stringify(`gitleaks.tar.gz\n${sha256}`)});\n`,
      );
    },
  };
}

export function gitleaksInstallStep() {
  const workflow = parseDocument(readFileSync(join(checkout, '.github/workflows/ci.yml'), 'utf8'));
  const steps = workflow.getIn(['jobs', 'secret-scan', 'steps'], true);
  if (!isSeq(steps)) throw new Error('Secret scan must have workflow steps');
  const install = steps.items.find(
    (step) => isMap(step) && step.get('name') === 'Install pinned gitleaks',
  );
  if (!isMap(install)) throw new Error('Secret scan must install the pinned gitleaks');
  const script = install.get('run');
  if (typeof script !== 'string') throw new Error('Pinned gitleaks installation must be a script');
  return script;
}

export const recordingProgram = Buffer.from(
  '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GITLEAKS_TEST_INVOCATIONS"\nprintf "fixture-version\\n"\n',
);

export type GitleaksRelease = Partial<Parameters<typeof gitleaksRelease>[0]>;

export async function gitleaksCheckout(input: GitleaksRelease) {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-gitleaks-download-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const repository = join(directory, 'repository');
  const publishedPath = join(directory, 'github-path');
  const invocations = join(directory, 'invocations');
  const release = await gitleaksRelease({ program: recordingProgram, ...input });
  mkdirSync(repository);
  release.useIn(repository);
  writeFileSync(publishedPath, '');
  execFileSync('git', ['init', '--quiet'], { cwd: repository });
  const bash = (script: string) =>
    run('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
      cwd: repository,
      env: {
        ...isolatedChildEnvironment(),
        PATH: release.path,
        GITHUB_PATH: publishedPath,
        RUNNER_TEMP: directory,
        GITLEAKS_TEST_INVOCATIONS: invocations,
      },
    });
  const tools = join(repository, '.git', 'tools');
  const unpacked = join(directory, 'gitleaks');
  return {
    bash,
    release,
    repository,
    unpacked,
    archive: join(tools, 'gitleaks', 'gitleaks.tar.gz'),
    published: () => readFileSync(publishedPath, 'utf8'),
    invocations: () => (existsSync(invocations) ? readFileSync(invocations, 'utf8') : ''),
    saved: () =>
      existsSync(tools)
        ? readdirSync(tools, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => join(entry.parentPath, entry.name))
        : [],
  };
}
