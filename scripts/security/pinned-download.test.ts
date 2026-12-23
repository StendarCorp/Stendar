import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { noProxies, releaseHost } from '../../tests/release-host.ts';
import { type DownloadLimits, downloadPinned, savePinned } from './pinned-download.ts';

const release = 'the pinned release';
const sha256 = createHash('sha256').update(release).digest('hex');
const limits: DownloadLimits = {
  attempts: 2,
  stallSeconds: 1,
  totalSeconds: 10,
  setupSeconds: 20,
};

type Answer = (response: ServerResponse) => void;

const status =
  (code: number): Answer =>
  (response) => {
    response.writeHead(code).end('no release here');
  };

const giveRelease: Answer = (response) => {
  response.end(release);
};

const dropConnection: Answer = (response) => {
  response.destroy();
};

const giveReleaseSlowly: Answer = (response) => {
  const left = [...release];
  const sending = setInterval(() => {
    response.write(left.shift());
    if (left.length > 0) return;
    clearInterval(sending);
    response.end();
  }, 100);
};

const sendForever: Answer = (response) => {
  response.write('x', (closed) => {
    if (!closed) setImmediate(sendForever, response);
  });
};

async function serve(...answers: readonly [Answer, ...Answer[]]) {
  let requests = 0;
  const server = createServer((_request, response) => {
    const answer = answers[Math.min(requests, answers.length - 1)];
    requests += 1;
    answer?.(response);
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
  return {
    url: `http://127.0.0.1:${address.port}/release`,
    requests: () => requests,
  };
}

describe('pinned download', () => {
  it.each<[string, Answer]>([
    ['HTTP 504', status(504)],
    ['HTTP 429', status(429)],
    ['HTTP 408', status(408)],
    ['no answer at all', () => {}],
    [
      'a transfer that stops partway',
      (response) => {
        response.writeHead(200, { 'content-length': release.length }).write(release.slice(0, 5));
      },
    ],
    ['a dropped connection', dropConnection],
    [
      'a transfer cut partway',
      (response) => {
        response.writeHead(200, { 'content-length': release.length });
        response.write(release.slice(0, 5), () => dropConnection(response));
      },
    ],
  ])('gets the whole release on the second attempt after %s', async (_name, first) => {
    const server = await serve(first, giveRelease);

    const received = await downloadPinned({ url: server.url, sha256 }, limits);

    expect(received.toString()).toBe(release);
    expect(server.requests()).toBe(2);
  });

  it.each([403, 404])('stops after one request when the server answers HTTP %i', async (code) => {
    const server = await serve(status(code), giveRelease);

    await expect(downloadPinned({ url: server.url, sha256 }, limits)).rejects.toThrow(
      `${server.url} was not downloaded: the server answered HTTP ${code}`,
    );
    expect(server.requests()).toBe(1);
  });

  it('gives up after the last attempt and says what went wrong', async () => {
    const server = await serve(status(503));

    await expect(downloadPinned({ url: server.url, sha256 }, limits)).rejects.toThrow(
      `${server.url} was not downloaded: the server answered HTTP 503`,
    );
    expect(server.requests()).toBe(limits.attempts);
  });

  it('accepts a slow transfer that keeps sending for longer than the stall limit', async () => {
    const server = await serve(giveReleaseSlowly);

    const received = await downloadPinned({ url: server.url, sha256 }, limits);

    expect(received.toString()).toBe(release);
    expect(server.requests()).toBe(1);
  });

  it('ends a transfer that never stalls and never finishes at the total limit', async () => {
    const server = await serve(sendForever);

    await expect(
      downloadPinned({ url: server.url, sha256 }, { ...limits, totalSeconds: 1 }),
    ).rejects.toThrow(`${server.url} was not downloaded: it did not finish within 1 seconds`);
    expect(server.requests()).toBe(1);
  });

  it('refuses a release with another checksum without asking for it again', async () => {
    const server = await serve(giveRelease);

    await expect(
      downloadPinned({ url: server.url, sha256: '0'.repeat(64) }, limits),
    ).rejects.toThrow(`its SHA-256 is ${sha256}, not the pinned ${'0'.repeat(64)}`);
    expect(server.requests()).toBe(1);
  });

  const savedTo = async (
    url: string,
    { expected = sha256, settings = {} }: { expected?: string; settings?: NodeJS.ProcessEnv } = {},
  ) => {
    const directory = mkdtempSync(join(tmpdir(), 'stendar-pinned-download-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const destination = join(directory, 'release');
    const env = { ...isolatedChildEnvironment(), PATH: process.env.PATH, ...settings };
    return { destination, saving: savePinned({ url, sha256: expected }, destination, env) };
  };

  it('saves the release once it matches', async () => {
    const server = await serve(giveRelease);
    const { destination, saving } = await savedTo(server.url);

    await saving;

    expect(readFileSync(destination, 'utf8')).toBe(release);
  });

  it('saves nothing when the release does not match, and says why', async () => {
    const server = await serve(giveRelease);
    const { destination, saving } = await savedTo(server.url, { expected: '0'.repeat(64) });

    await expect(saving).rejects.toThrow(`not the pinned ${'0'.repeat(64)}`);
    expect(existsSync(destination)).toBe(false);
  });

  it('ends at once after a refusal whose body never ends', async () => {
    const server = await serve((response) => {
      response.writeHead(404).write('no release here');
    });
    const { saving } = await savedTo(server.url);

    await expect(saving).rejects.toThrow('the server answered HTTP 404');
  });

  describe('with the network settings of the computer', () => {
    const url = 'https://release.invalid/release';

    const savedWith = async (settings: NodeJS.ProcessEnv, from = url) => {
      const { destination, saving } = await savedTo(from, {
        settings: { ...noProxies, ...settings },
      });
      return { saving, saved: () => readFileSync(destination, 'utf8') };
    };

    it.each([
      ['https_proxy', 'http://'],
      ['HTTPS_PROXY', 'http://'],
      ['HTTPS_PROXY', ''],
      ['https_proxy', 'user:word@'],
      ['all_proxy', 'http://'],
      ['ALL_PROXY', ''],
    ])('goes through the HTTP proxy that %s=%shost:port names', async (name, prefix) => {
      const host = await releaseHost('release.invalid', release);
      const proxy = await host.httpProxy();
      const { saved, saving } = await savedWith({
        CURL_CA_BUNDLE: host.certificate,
        [name]: `${prefix}${proxy.address}`,
      });

      await saving;

      expect(saved()).toBe(release);
      expect(proxy.asked).toEqual(['release.invalid:443']);
    });

    it.each(['socks5', 'socks5h'])('goes through a %s proxy', async (scheme) => {
      const host = await releaseHost('release.invalid', release);
      const proxy = await host.socksProxy();
      const { saved, saving } = await savedWith({
        CURL_CA_BUNDLE: host.certificate,
        ALL_PROXY: `${scheme}://${proxy.address}`,
      });

      await saving;

      expect(saved()).toBe(release);
      expect(proxy.asked).toEqual(['release.invalid:443']);
    });

    it('stays off the proxy for a host that NO_PROXY names', async () => {
      const host = await releaseHost('release.invalid', release);
      const proxy = await host.httpProxy();
      const { saved, saving } = await savedWith(
        { CURL_CA_BUNDLE: host.certificate, ALL_PROXY: proxy.address, NO_PROXY: 'localhost' },
        host.localUrl,
      );

      await saving;

      expect(saved()).toBe(release);
      expect(proxy.asked).toEqual([]);
    });

    it.each([
      [
        'no server can be reached',
        'http://127.0.0.1:2/release',
        'connect ECONNREFUSED 127.0.0.1:2',
      ],
      ['the certificate is not trusted', undefined, 'unable to verify the first certificate'],
    ])('says which settings to use instead of .curlrc when %s', async (_name, from, reason) => {
      const host = await releaseHost('release.invalid', release);
      const { saving } = await savedWith({}, from ?? host.localUrl);

      await expect(saving).rejects.toThrow(reason);
      await expect(saving).rejects.toThrow(
        /\. If this computer needs a proxy or its own certificates, set https_proxy or CURL_CA_BUNDLE, because \.curlrc is not read here$/u,
      );
    });

    it('names a proxy setting it cannot use in one line, without its value', async () => {
      const { saving } = await savedWith({ HTTPS_PROXY: 'socks4://user:word@127.0.0.1:9' });

      await expect(saving).rejects.toThrow(
        /^HTTPS_PROXY names a proxy that cannot be used here\. Set it to an http:\/\/, https:\/\/ or socks5:\/\/ address$/u,
      );
    });

    it('tries again after a proxy that is overloaded', async () => {
      const host = await releaseHost('release.invalid', release);
      const proxy = await host.httpProxy([503]);
      const { saved, saving } = await savedWith({
        CURL_CA_BUNDLE: host.certificate,
        HTTPS_PROXY: proxy.address,
      });

      await saving;

      expect(saved()).toBe(release);
      expect(proxy.asked).toHaveLength(2);
    });

    it('stops at a proxy that refuses, and says that the proxy did', async () => {
      const host = await releaseHost('release.invalid', release);
      const proxy = await host.httpProxy([407]);
      const { saving } = await savedWith({ HTTPS_PROXY: proxy.address });

      await expect(saving).rejects.toThrow('the proxy answered HTTP 407');
      expect(proxy.asked).toHaveLength(1);
    });

    it.each(['CURL_CA_BUNDLE', 'SSL_CERT_FILE'])(
      'trusts the certificates that %s names, and no others',
      async (name) => {
        const host = await releaseHost('release.invalid', release);
        const refused = await savedWith({ [name]: '' }, host.localUrl);
        const trusted = await savedWith({ [name]: host.certificate }, host.localUrl);

        await expect(refused.saving).rejects.toThrow('unable to verify the first certificate');
        await trusted.saving;

        expect(trusted.saved()).toBe(release);
      },
    );
  });
});
