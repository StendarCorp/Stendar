import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type GitleaksRelease,
  gitleaksCheckout,
  gitleaksInstallStep,
  recordingProgram,
} from '../gitleaks-fixture.ts';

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

  it('installs the verified scanner through the hook after one HTTP 504 response', async () => {
    const checkout = await gitleaksCheckout({ answer: answerAfter(1, gatewayTimeout) });

    const result = await checkout.bash('source .githooks/pre-commit; install_gitleaks');

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.release.requests()).toBe(2);
    expect(checkout.installed()).toHaveLength(1);
  });

  it('installs the verified scanner after a host that fails for longer than four quick attempts', async () => {
    const checkout = await gitleaksCheckout({ answer: answerAfter(4, gatewayTimeout) });

    const result = await checkout.bash('source .githooks/pre-commit; install_gitleaks');

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.release.requests()).toBe(5);
  }, 60_000);

  it('gives up inside its time limit when the host never recovers, and leaves nothing behind', async () => {
    const checkout = await gitleaksCheckout({
      answer: answerAfter(Number.POSITIVE_INFINITY, gatewayTimeout),
    });

    const result = await checkout.bash(
      `bash scripts/security/download.sh http://${checkout.release.address}/ received 5 || ls received*`,
    );

    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('The requested URL returned error: 504');
    expect(checkout.release.requests()).toBeGreaterThan(1);
  });

  it('never puts a half-received scanner in place, also while another install runs', async () => {
    const half = Promise.withResolvers<ServerResponse>();
    const checkout = await gitleaksCheckout({
      answer: (response, request, release) => {
        if (request > 1) {
          response.end(release);
          return;
        }
        response.writeHead(200, { 'content-length': release.length });
        response.write(release.subarray(0, release.length / 2), () => half.resolve(response));
      },
    });
    const install = 'source .githooks/pre-commit; install_gitleaks';
    const { stdout: scanner } = await checkout.bash(
      'source .githooks/pre-commit; resolve_gitleaks_install_target; printf "%s" "${GITLEAKS_BIN}"',
    );

    const interrupted = checkout.bash(install);
    const response = await half.promise;
    expect(existsSync(scanner)).toBe(false);
    const other = await checkout.bash(install);
    expect(other.status, other.stderr).toBe(0);
    expect(readFileSync(scanner)).toEqual(recordingProgram);
    response.destroy();

    expect((await interrupted).status).toBe(0);
    expect(checkout.installed()).toEqual([scanner]);
    expect(readFileSync(scanner)).toEqual(recordingProgram);
    expect(checkout.invocations()).toBe('');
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
      'the server answers HTTP 404',
      {
        answer: (response) => {
          response.writeHead(404).end();
        },
      },
      1,
      'The requested URL returned error: 404',
    ],
    [
      'the archive has another checksum',
      { archiveSha256: '0'.repeat(64) },
      1,
      'gitleaks.tar.gz: FAILED',
    ],
    ['the archive cannot be unpacked', { served: Buffer.from('invalid archive') }, 1, 'tar:'],
    [
      'the program in the archive has another checksum',
      { programSha256: '0'.repeat(64) },
      1,
      '/gitleaks: FAILED',
    ],
  ])('refuses to run or publish the scanner when %s', async (_name, input, requests, reason) => {
    const checkout = await gitleaksCheckout(input);

    const result = await checkout.bash(gitleaksInstallStep().script);

    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain(reason);
    expect(result.stderr).toContain(
      'gitleaks pre-commit: gitleaks fixture-version could not be installed, so nothing was scanned',
    );
    expect(checkout.release.requests()).toBe(requests);
    expect(checkout.published()).toBe('');
    expect(checkout.invocations()).toBe('');
    expect(checkout.installed()).toEqual([]);
  });

  it('goes through the proxy that the computer names, as every curl command does', async () => {
    const checkout = await gitleaksCheckout({});
    const proxied = `export http_proxy=${checkout.release.address} no_proxy= NO_PROXY= NODE_USE_ENV_PROXY=`;

    const result = await checkout.bash(`${proxied}\n${gitleaksInstallStep().script}`);

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.installed()).toHaveLength(1);
  });

  it.each([
    'http://user:synthetic@proxy.invalid:port',
    'http://user:synth@etic@proxy.invalid:port',
    'user:synthetic@proxy.invalid:99999',
    'other://user:synthetic@proxy.invalid:9',
  ])('says why the setting %s cannot be used without repeating its sign-in', async (setting) => {
    const checkout = await gitleaksCheckout({});

    const result = await checkout.bash(
      `https_proxy=${setting} bash scripts/security/download.sh https://192.0.2.1/ received 1`,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Unsupported proxy .*'<REDACTED>@proxy\.invalid:/u);
    expect(result.stderr).not.toMatch(/user|synth/u);
  });

  it.each<[string, (response: ServerResponse) => void]>([
    [
      'drops the connection',
      (response) => {
        response.destroy();
      },
    ],
    [
      'stops partway',
      (response) => {
        response.writeHead(200, { 'content-length': 1000 });
        response.write('part', () => {
          response.destroy();
        });
      },
    ],
  ])('installs the verified scanner after a server that once %s', async (_name, fail) => {
    const checkout = await gitleaksCheckout({ answer: answerAfter(1, fail) });

    const result = await checkout.bash(gitleaksInstallStep().script);

    expect(result.status, result.stderr).toBe(0);
    expect(checkout.release.requests()).toBe(2);
  });

  it.each([true, false])(
    'stops an oversized download at the byte limit after one request (size announced: %s)',
    async (announced) => {
      let sent = 0;
      const block = Buffer.alloc(1_048_576);
      const checkout = await gitleaksCheckout({
        answer: (response) => {
          if (announced) response.setHeader('content-length', 1_073_741_824);
          const send = (failure?: Error | null) => {
            if (failure || !response.writable || response.socket?.destroyed !== false) return;
            sent += block.length;
            response.write(block, send);
          };
          send();
        },
      });

      const result = await checkout.bash(
        'source .githooks/pre-commit; install_gitleaks || find .git/tools -type f',
      );

      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('it is larger than 67108864 bytes');
      expect(checkout.release.requests()).toBe(1);
      expect(sent).toBeLessThan(80_000_000);
    },
  );

  it('ends every download at its time limit', async () => {
    const checkout = await gitleaksCheckout({ answer: () => {} });
    const url = `http://${checkout.release.address}/`;

    const result = await checkout.bash(`bash scripts/security/download.sh ${url} received 1`);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('timed out');
    expect(checkout.release.requests()).toBe(1);
  });

  it('stops at a failed checksum when the caller handles the failure itself', async () => {
    const checkout = await gitleaksCheckout({ archiveSha256: '0'.repeat(64) });

    const result = await checkout.bash(
      'source .githooks/pre-commit; install_gitleaks || echo refused',
    );

    expect(result.stdout).toMatch(/FAILED\nrefused\n$/u);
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
