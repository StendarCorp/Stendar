import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { isMap, isSeq, parseDocument } from 'yaml';
import { isolatedChildEnvironment } from '../isolated-home.js';

function installScript(): string {
  const workflow = parseDocument(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const steps = workflow.getIn(['jobs', 'secret-scan', 'steps'], true);
  if (!isSeq(steps)) throw new Error('Secret scan must have workflow steps');
  const install = steps.items.find(
    (step) => isMap(step) && step.get('name') === 'Install pinned gitleaks',
  );
  const script = isMap(install) ? install.get('run') : undefined;
  if (typeof script !== 'string') throw new Error('Pinned gitleaks installation must be a script');
  return script;
}

async function runInstallation(input: {
  readonly failures: number;
  readonly body?: Buffer;
  readonly checksum?: string;
}) {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-gitleaks-download-'));
  const publishedPath = join(directory, 'github-path');
  const invocations = join(directory, 'invocations');
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(requests <= input.failures ? 504 : 200);
    response.end(requests <= input.failures ? 'Gateway timeout' : body);
  });
  let requests = 0;
  let body: Buffer;
  try {
    writeFileSync(
      join(directory, 'gitleaks'),
      '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GITLEAKS_TEST_INVOCATIONS"\nprintf "fixture-version\\n"\n',
    );
    const archive = spawnSync('tar', ['-czf', '-', 'gitleaks'], { cwd: directory });
    if (archive.status !== 0) throw new Error(archive.stderr.toString());
    body = input.body ?? archive.stdout;
    writeFileSync(publishedPath, '');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP fixture address');
    const execution = spawn(
      'bash',
      ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', installScript()],
      {
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          RUNNER_TEMP: directory,
          GITLEAKS_VERSION: 'fixture-version',
          GITLEAKS_URL: `http://127.0.0.1:${address.port}/gitleaks.tar.gz`,
          GITLEAKS_SHA256: input.checksum ?? createHash('sha256').update(body).digest('hex'),
          GITHUB_PATH: publishedPath,
          GITLEAKS_TEST_INVOCATIONS: invocations,
        },
        timeout: 25000,
      },
    );
    let stdout = '';
    let stderr = '';
    execution.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    execution.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const status = await new Promise<number | null>((resolve, reject) => {
      execution.once('error', reject);
      execution.once('close', resolve);
    });
    return {
      status,
      stdout,
      stderr,
      requests,
      publishedPath: readFileSync(publishedPath, 'utf8'),
      invocations: existsSync(invocations) ? readFileSync(invocations, 'utf8') : '',
      installDirectory: join(directory, 'gitleaks-fixture-version'),
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error && !('code' in error && error.code === 'ERR_SERVER_NOT_RUNNING')) reject(error);
        else resolve();
      });
    });
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('CI pinned gitleaks acquisition', () => {
  it('installs and publishes the verified scanner after two transient HTTP 504 responses', async () => {
    const result = await runInstallation({ failures: 2 });

    expect(result.status, result.stderr).toBe(0);
    expect(result.requests).toBe(3);
    expect(result.stdout).toContain('gitleaks.tar.gz: OK');
    expect(result.invocations).toBe('version\n');
    expect(result.publishedPath).toBe(`${result.installDirectory}\n`);
  });

  it('fails closed after the initial HTTP 504 and three exhausted retries', async () => {
    const result = await runInstallation({ failures: Number.POSITIVE_INFINITY });

    expect(result.status, result.stderr).toBe(22);
    expect(result.requests).toBe(4);
    expect(result.publishedPath).toBe('');
    expect(result.invocations).toBe('');
  });

  it('rejects a checksum mismatch without invoking or publishing the scanner', async () => {
    const result = await runInstallation({ failures: 0, checksum: '0'.repeat(64) });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.status).not.toBeNull();
    expect(result.requests).toBe(1);
    expect(result.publishedPath).toBe('');
    expect(result.invocations).toBe('');
  });

  it('rejects a checksum-valid invalid archive without invoking or publishing the scanner', async () => {
    const result = await runInstallation({ failures: 0, body: Buffer.from('invalid archive') });

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.status).not.toBeNull();
    expect(result.requests).toBe(1);
    expect(result.stdout).toContain('gitleaks.tar.gz: OK');
    expect(result.publishedPath).toBe('');
    expect(result.invocations).toBe('');
  });
});
