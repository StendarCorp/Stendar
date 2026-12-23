import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type GitleaksRelease,
  gitleaksCheckout,
  gitleaksInstallStep,
  recordingProgram,
} from '../gitleaks-fixture.ts';
import { matching } from '../matchers.ts';

const answerAfter =
  (
    failures: number,
    fail: (response: ServerResponse) => void,
  ): NonNullable<GitleaksRelease['answer']> =>
  (response, request, release) => {
    if (request <= failures) fail(response);
    else response.end(release);
  };

const gatewayTimeout = (response: ServerResponse) => {
  response.writeHead(504).end('Gateway timeout');
};

describe('CI pinned gitleaks acquisition', () => {
  it('installs and publishes the verified scanner after two transient HTTP 504 responses', async () => {
    const checkout = await gitleaksCheckout({ answer: answerAfter(2, gatewayTimeout) });

    const result = await checkout.bash(gitleaksInstallStep().script);

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.release.requests()).toBe(3);
    expect(checkout.invocations()).toBe('version\n');
    const installed = checkout.installed();
    expect(installed).toHaveLength(1);
    expect(`${checkout.published().trim()}/gitleaks`).toBe(installed[0]);
  });

  it('installs the verified scanner after one response that never comes', async () => {
    const checkout = await gitleaksCheckout({ answer: answerAfter(1, () => {}) });

    const result = await checkout.bash(gitleaksInstallStep().script);

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.release.requests()).toBe(2);
    expect(checkout.installed()).toHaveLength(1);
  });

  it.each<[string, GitleaksRelease, number, string]>([
    [
      'every attempt gets HTTP 504',
      { answer: answerAfter(Number.POSITIVE_INFINITY, gatewayTimeout) },
      4,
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
    const checkout = await gitleaksCheckout(input);

    const result = await checkout.bash(gitleaksInstallStep().script);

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

  it('installs the verified scanner through a proxy named without a scheme', async () => {
    const checkout = await gitleaksCheckout({});
    const proxied = `export http_proxy=${checkout.release.address} no_proxy= NO_PROXY=`;

    const result = await checkout.bash(`${proxied}\n${gitleaksInstallStep().script}`);

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.installed()).toHaveLength(1);
  });

  it('says in plain words that it cannot use a proxy setting', async () => {
    const checkout = await gitleaksCheckout({});

    const result = await checkout.bash(
      'export http_proxy=socks4://localhost:9; source .githooks/pre-commit; install_gitleaks',
    );

    expect(result.status).toBe(1);
    expect(result.stderr.trimEnd().split('\n')).toEqual([
      matching.stringMatching(
        / was not downloaded: http_proxy names a proxy that cannot be used here\. /u,
      ),
      'gitleaks pre-commit: gitleaks fixture-version could not be installed, so nothing was scanned',
    ]);
    expect(checkout.release.requests()).toBe(0);
  });

  it('stops at a failed checksum when the caller handles the failure itself', async () => {
    const checkout = await gitleaksCheckout({ archiveSha256: '0'.repeat(64) });

    const result = await checkout.bash(
      'source .githooks/pre-commit; install_gitleaks || echo refused',
    );

    expect(result.stdout).toBe('refused\n');
    expect(checkout.installed()).toEqual([]);
  });

  it('replaces a cached scanner that is not the pinned one without running it', async () => {
    const checkout = await gitleaksCheckout({});
    const located = await checkout.bash(
      'source .githooks/pre-commit; resolve_gitleaks_install_target; printf "%s" "${GITLEAKS_BIN}"',
    );
    const cached = located.stdout;
    mkdirSync(dirname(cached), { recursive: true });
    writeFileSync(cached, Buffer.concat([recordingProgram, Buffer.from('exit 0\n')]), {
      mode: 0o755,
    });

    const result = await checkout.bash('source .githooks/pre-commit; install_gitleaks');

    expect(checkout.invocations()).toBe('');
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(cached)).toEqual(recordingProgram);
  });

  it('reuses the cached pinned scanner without another request', async () => {
    const checkout = await gitleaksCheckout({});
    const install = 'source .githooks/pre-commit; install_gitleaks';

    expect((await checkout.bash(install)).status).toBe(0);
    expect((await checkout.bash(install)).status).toBe(0);

    expect(checkout.release.requests()).toBe(1);
  });
});
