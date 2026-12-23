import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import {
  constants,
  createSecureServer as createHttp2Server,
  type ServerHttp2Stream,
} from 'node:http2';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { hostIdentity, listening, noProxies, releaseHost } from '../../tests/release-host.ts';
import { type DownloadLimits, downloadPinned, savePinned } from './pinned-download.ts';

const release = 'the pinned release';
const sha256 = createHash('sha256').update(release).digest('hex');
const limits: DownloadLimits = {
  attempts: 2,
  stallSeconds: 1,
  totalSeconds: 10,
  setupSeconds: 20,
};

interface ReleaseResponse {
  readonly stream?: ServerHttp2Stream;
  writeHead(status: number, headers?: Readonly<Record<string, number>>): ReleaseResponse;
  write(part: string, written?: (failure?: Error | null) => void): boolean;
  end(rest: string): unknown;
  destroy?(): unknown;
}

type Answer = (response: ReleaseResponse) => void;

const status =
  (code: number): Answer =>
  (response) => {
    response.writeHead(code).end('no release here');
  };

const giveRelease: Answer = (response) => {
  response.end(release);
};

const dropConnection: Answer = (response) => {
  if (response.stream) response.stream.session?.destroy();
  else response.destroy?.();
};

const resetStream: Answer = (response) => {
  response.stream?.close(constants.NGHTTP2_INTERNAL_ERROR);
};

const after =
  (ending: Answer): Answer =>
  (response) => {
    response.writeHead(200, { 'content-length': release.length });
    response.write(release.slice(0, 5), () => ending(response));
  };

const giveReleaseSlowly: Answer = (response) => {
  const left = [...release];
  const sending = setInterval(() => {
    response.write(String(left.shift()));
    if (left.length > 0) return;
    clearInterval(sending);
    response.end('');
  }, 100);
};

const sendForever: Answer = (response) => {
  response.write('x', (closed) => {
    if (!closed) setImmediate(sendForever, response);
  });
};

type Protocol = 'HTTP/1.1' | 'HTTP/2';

async function serve(protocol: Protocol, ...answers: readonly [Answer, ...Answer[]]) {
  const { certificate, tls } = await hostIdentity('localhost');
  const connections: TLSSocket[] = [];
  const spoken = new Set<string>();
  let requests = 0;
  const answer = (request: { readonly httpVersion: string }, response: ReleaseResponse) => {
    spoken.add(`HTTP/${request.httpVersion.replace(/\.0$/u, '')}`);
    requests += 1;
    answers[Math.min(connections.length, answers.length) - 1]?.(response);
  };
  const server =
    protocol === 'HTTP/2' ? createHttp2Server(tls, answer) : createSecureServer(tls, answer);
  server.on('secureConnection', (connection: TLSSocket) => {
    connections.push(connection);
  });
  onTestFinished(() => {
    for (const connection of connections) connection.destroy();
  });
  const url = `https://localhost:${await listening(server)}/release`;
  const env = {
    ...isolatedChildEnvironment(),
    PATH: process.env.PATH,
    CURL_CA_BUNDLE: certificate,
  };
  return {
    url,
    download: (changed: { sha256?: string; limits?: Partial<DownloadLimits> } = {}) =>
      downloadPinned(
        { url, sha256: changed.sha256 ?? sha256 },
        { limits: { ...limits, ...changed.limits }, env },
      ),
    seen: () => ({ requests, connections: connections.length, spoken: [...spoken] }),
  };
}

describe('pinned download', () => {
  describe.each<Protocol>(['HTTP/1.1', 'HTTP/2'])('over %s', (protocol) => {
    const once = { requests: 1, connections: 1, spoken: [protocol] };
    const twice = { requests: 2, connections: 2, spoken: [protocol] };

    it.each<[string, Answer]>([
      ['HTTP 504', status(504)],
      ['HTTP 429', status(429)],
      ['HTTP 408', status(408)],
      ['no answer at all', () => {}],
      ['a transfer that stops partway', after(() => {})],
      ['a dropped connection', dropConnection],
      ['a transfer cut partway', after(dropConnection)],
      ...(protocol === 'HTTP/2'
        ? ([
            ['a stream reset before the answer', resetStream],
            ['a stream reset partway', after(resetStream)],
          ] satisfies [string, Answer][])
        : []),
    ])('gets the whole release on a connection of its own after %s', async (_name, first) => {
      const server = await serve(protocol, first, giveRelease);

      const received = await server.download();

      expect(received.toString()).toBe(release);
      expect(server.seen()).toEqual(twice);
    });

    it.each([403, 404])('stops after one request when the server answers HTTP %i', async (code) => {
      const server = await serve(protocol, status(code), giveRelease);

      await expect(server.download()).rejects.toThrow(
        `${server.url} was not downloaded: the server answered HTTP ${code}`,
      );
      expect(server.seen()).toEqual(once);
    });

    it('ends at once after a refusal whose body never ends', async () => {
      const server = await serve(protocol, (response) => {
        response.writeHead(404);
        sendForever(response);
      });

      await expect(
        server.download({ limits: { stallSeconds: 60, totalSeconds: 60 } }),
      ).rejects.toThrow('the server answered HTTP 404');
    });

    it('gives up after the last attempt and says what went wrong', async () => {
      const server = await serve(protocol, status(503));

      await expect(server.download()).rejects.toThrow(
        `${server.url} was not downloaded: the server answered HTTP 503`,
      );
      expect(server.seen()).toEqual(twice);
    });

    it('accepts a slow transfer that keeps sending for longer than the stall limit', async () => {
      const server = await serve(protocol, giveReleaseSlowly);

      const received = await server.download();

      expect(received.toString()).toBe(release);
      expect(server.seen()).toEqual(once);
    });

    it('ends a transfer that never stalls and never finishes at the total limit', async () => {
      const server = await serve(protocol, sendForever);

      await expect(server.download({ limits: { totalSeconds: 2 } })).rejects.toThrow(
        `${server.url} was not downloaded: it did not finish within 2 seconds`,
      );
      expect(server.seen()).toEqual(once);
    });

    it('refuses a release with another checksum without asking for it again', async () => {
      const server = await serve(protocol, giveRelease);

      await expect(server.download({ sha256: '0'.repeat(64) })).rejects.toThrow(
        `its SHA-256 is ${sha256}, not the pinned ${'0'.repeat(64)}`,
      );
      expect(server.seen()).toEqual(once);
    });
  });

  describe('saving', () => {
    const saved = async (expected: string) => {
      const directory = mkdtempSync(join(tmpdir(), 'stendar-pinned-download-'));
      onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
      const host = await releaseHost('localhost', release);
      const destination = join(directory, 'release');
      const env = {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH,
        CURL_CA_BUNDLE: host.certificate,
      };
      const saving = savePinned({ url: host.localUrl, sha256: expected }, destination, env);
      return { destination, saving };
    };

    it('writes the release once it matches', async () => {
      const { destination, saving } = await saved(sha256);

      await saving;

      expect(readFileSync(destination, 'utf8')).toBe(release);
    });

    it('writes nothing when the release does not match, and says why', async () => {
      const { destination, saving } = await saved('0'.repeat(64));

      await expect(saving).rejects.toThrow(`not the pinned ${'0'.repeat(64)}`);
      expect(existsSync(destination)).toBe(false);
    });
  });

  describe('with the network settings of the computer', () => {
    const url = 'https://release.invalid/release';

    const downloadWith = async (settings: NodeJS.ProcessEnv, from = url) => {
      const env = {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH,
        ...noProxies,
        ...settings,
      };
      return String(await downloadPinned({ url: from, sha256 }, { limits, env }));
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
      const received = await downloadWith({
        CURL_CA_BUNDLE: host.certificate,
        [name]: `${prefix}${proxy.address}`,
      });

      expect(received).toBe(release);
      expect(proxy.asked).toEqual(['release.invalid:443']);
    });

    it.each(['socks5', 'socks5h'])('goes through a %s proxy', async (scheme) => {
      const host = await releaseHost('release.invalid', release);
      const proxy = await host.socksProxy();
      const received = await downloadWith({
        CURL_CA_BUNDLE: host.certificate,
        ALL_PROXY: `${scheme}://${proxy.address}`,
      });

      expect(received).toBe(release);
      expect(proxy.asked).toEqual(['release.invalid:443']);
    });

    it('stays off the proxy for a host that NO_PROXY names', async () => {
      const host = await releaseHost('release.invalid', release);
      const proxy = await host.httpProxy();
      const received = await downloadWith(
        { CURL_CA_BUNDLE: host.certificate, ALL_PROXY: proxy.address, NO_PROXY: 'localhost' },
        host.localUrl,
      );

      expect(received).toBe(release);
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
      const downloading = downloadWith({}, from ?? host.localUrl);

      await expect(downloading).rejects.toThrow(reason);
      await expect(downloading).rejects.toThrow(
        /\. If this computer needs a proxy or its own certificates, set https_proxy or CURL_CA_BUNDLE, because \.curlrc is not read here$/u,
      );
    });

    it.each([
      ['a protocol', 'socks4://user:word@127.0.0.1:9'],
      ['a path', 'http://user:word@127.0.0.1:9/path'],
      ['a login', 'http://user:word%zz@127.0.0.1:9'],
      ['a port', 'user:word@127.0.0.1:99999'],
    ])(
      'names a setting with %s it cannot use in one line, without its value',
      async (_part, value) => {
        await expect(downloadWith({ HTTPS_PROXY: value })).rejects.toThrow(
          /^https:\/\/release\.invalid\/release was not downloaded: HTTPS_PROXY names a proxy that cannot be used here\. Set it to an http:\/\/, https:\/\/ or socks5:\/\/ address with only a host, a port and an optional login$/u,
        );
      },
    );

    it('tries again after a proxy that is overloaded', async () => {
      const host = await releaseHost('release.invalid', release);
      const proxy = await host.httpProxy([503]);
      const received = await downloadWith({
        CURL_CA_BUNDLE: host.certificate,
        HTTPS_PROXY: proxy.address,
      });

      expect(received).toBe(release);
      expect(proxy.asked).toHaveLength(2);
    });

    it('stops at a proxy that refuses, and says that the proxy did', async () => {
      const host = await releaseHost('release.invalid', release);
      const proxy = await host.httpProxy([407]);
      await expect(downloadWith({ HTTPS_PROXY: proxy.address })).rejects.toThrow(
        'the proxy answered HTTP 407',
      );
      expect(proxy.asked).toHaveLength(1);
    });

    it.each(['CURL_CA_BUNDLE', 'SSL_CERT_FILE'])(
      'trusts the certificates that %s names, and no others',
      async (name) => {
        const host = await releaseHost('release.invalid', release);

        await expect(downloadWith({ [name]: '' }, host.localUrl)).rejects.toThrow(
          'unable to verify the first certificate',
        );
        expect(await downloadWith({ [name]: host.certificate }, host.localUrl)).toBe(release);
      },
    );
  });
});
