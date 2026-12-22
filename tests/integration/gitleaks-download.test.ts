import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isMap, isSeq, parseDocument } from 'yaml';
import { gitleaksRelease, run } from '../../scripts/security/gitleaks-release-fixture.js';
import { downloadLimits } from '../../scripts/security/pinned-download.js';
import { installPinnedGitleaks } from '../../scripts/security/pinned-gitleaks.js';
import { isolatedChildEnvironment } from '../isolated-home.js';

function installStep() {
  const workflow = parseDocument(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const steps = workflow.getIn(['jobs', 'secret-scan', 'steps'], true);
  if (!isSeq(steps)) throw new Error('Secret scan must have workflow steps');
  const install = steps.items.find(
    (step) => isMap(step) && step.get('name') === 'Install pinned gitleaks',
  );
  if (!isMap(install)) throw new Error('Secret scan must install the pinned gitleaks');
  const script = install.get('run');
  if (typeof script !== 'string') throw new Error('Pinned gitleaks installation must be a script');
  return { script, minutes: Number(install.get('timeout-minutes')) };
}

const program = Buffer.from(
  '#!/bin/sh\nprintf "%s\\n" "$*" >> "$GITLEAKS_TEST_INVOCATIONS"\nprintf "fixture-version\\n"\n',
);

type Release = Omit<Parameters<typeof gitleaksRelease>[0], 'program'>;

async function checkoutWith(input: Release) {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-gitleaks-download-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const repository = join(directory, 'repository');
  const publishedPath = join(directory, 'github-path');
  const invocations = join(directory, 'invocations');
  const release = await gitleaksRelease({ program, ...input });
  mkdirSync(repository);
  release.useIn(repository);
  writeFileSync(publishedPath, '');
  execFileSync('git', ['init', '--quiet'], { cwd: repository });
  const bash = (script: string) =>
    run('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
      cwd: repository,
      env: {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH,
        GITHUB_PATH: publishedPath,
        GITLEAKS_TEST_INVOCATIONS: invocations,
      },
    });
  const tools = join(repository, '.git', 'tools');
  return {
    bash,
    release,
    repository,
    published: () => readFileSync(publishedPath, 'utf8'),
    invocations: () => (existsSync(invocations) ? readFileSync(invocations, 'utf8') : ''),
    installed: () =>
      existsSync(tools)
        ? readdirSync(tools, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => join(entry.parentPath, entry.name))
        : [],
  };
}

const answerAfter =
  (failures: number, fail: (response: ServerResponse) => void): NonNullable<Release['answer']> =>
  (response, request, release) => {
    if (request <= failures) fail(response);
    else response.end(release);
  };

const gatewayTimeout = (response: ServerResponse) => {
  response.writeHead(504).end('Gateway timeout');
};

describe('CI pinned gitleaks acquisition', () => {
  it('installs and publishes the verified scanner after two transient HTTP 504 responses', async () => {
    const checkout = await checkoutWith({ answer: answerAfter(2, gatewayTimeout) });

    const result = await checkout.bash(installStep().script);

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.release.requests()).toBe(3);
    expect(checkout.invocations()).toBe('version\n');
    const installed = checkout.installed();
    expect(installed).toHaveLength(1);
    expect(`${checkout.published().trim()}/gitleaks`).toBe(installed[0]);
  });

  it('installs the verified scanner after one response that never comes', async () => {
    const checkout = await checkoutWith({ answer: answerAfter(1, () => {}) });

    const result = await checkout.bash(installStep().script);

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.release.requests()).toBe(2);
    expect(checkout.installed()).toHaveLength(1);
  });

  it.each<[string, Release, number, string]>([
    [
      'every attempt gets HTTP 504',
      { answer: answerAfter(Number.POSITIVE_INFINITY, gatewayTimeout) },
      downloadLimits.attempts,
      'the server answered HTTP 504',
    ],
    [
      'the archive has another checksum',
      { archiveSha256: '0'.repeat(64) },
      1,
      `not the pinned ${'0'.repeat(64)}`,
    ],
    ['the archive cannot be unpacked', { served: Buffer.from('invalid archive') }, 1, 'tar:'],
    [
      'the program in the archive has another checksum',
      { programSha256: '0'.repeat(64) },
      1,
      'the program in gitleaks.tar.gz does not match its pinned SHA-256',
    ],
  ])('refuses to run or publish the scanner when %s', async (_name, input, requests, reason) => {
    const checkout = await checkoutWith(input);

    const result = await checkout.bash(installStep().script);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
    expect(result.stderr).toContain(
      'gitleaks pre-commit: gitleaks fixture-version could not be installed, so nothing was scanned',
    );
    expect(checkout.release.requests()).toBe(requests);
    expect(checkout.published()).toBe('');
    expect(checkout.invocations()).toBe('');
    expect(checkout.installed()).toEqual([]);
  });

  it('stops at a failed checksum when the caller handles the failure itself', async () => {
    const checkout = await checkoutWith({ archiveSha256: '0'.repeat(64) });

    const result = await checkout.bash(
      'source .githooks/pre-commit; install_gitleaks || echo refused',
    );

    expect(result.stdout).toBe('refused\n');
    expect(checkout.installed()).toEqual([]);
  });

  it('replaces a cached scanner that is not the pinned one without running it', async () => {
    const checkout = await checkoutWith({});
    const install = 'source .githooks/pre-commit; install_gitleaks';
    expect((await checkout.bash(install)).status).toBe(0);
    const [cached] = checkout.installed();
    if (cached === undefined) throw new Error('Expected an installed scanner');
    writeFileSync(cached, Buffer.concat([program, Buffer.from('exit 0\n')]));
    chmodSync(cached, 0o755);

    const result = await checkout.bash(install);

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(cached)).toEqual(program);
    expect(checkout.release.requests()).toBe(2);
    expect(checkout.invocations()).toBe('');
  });

  it('reuses the cached pinned scanner without another request', async () => {
    const checkout = await checkoutWith({});
    const install = 'source .githooks/pre-commit; install_gitleaks';

    expect((await checkout.bash(install)).status).toBe(0);
    expect((await checkout.bash(install)).status).toBe(0);

    expect(checkout.release.requests()).toBe(1);
  });
});

describe('the time a pinned tool may take', () => {
  it('ends an endless download before the test setup and the CI step run out of time', async () => {
    const endless = await checkoutWith({
      answer: function sendForever(response) {
        response.write('x', (closed) => {
          if (!closed) setImmediate(sendForever, response);
        });
      },
    });
    const spare = downloadLimits.setupSeconds - downloadLimits.totalSeconds;
    const limits = { ...downloadLimits, totalSeconds: 1, setupSeconds: 1 + spare };
    endless.release.useIn(endless.repository, limits);

    await expect(
      installPinnedGitleaks({
        repository: endless.repository,
        setupSeconds: limits.setupSeconds,
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      }),
    ).rejects.toThrow('it did not finish within 1 seconds');
    expect(installStep().minutes * 60).toBeGreaterThanOrEqual(downloadLimits.setupSeconds);
  });
});
