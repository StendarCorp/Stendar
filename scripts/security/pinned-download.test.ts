import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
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
  return { url: `http://127.0.0.1:${address.port}/release`, requests: () => requests };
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

  const savedTo = async (expected: string) => {
    const server = await serve(giveRelease);
    const directory = mkdtempSync(join(tmpdir(), 'stendar-pinned-download-'));
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const destination = join(directory, 'release');
    const env = { ...isolatedChildEnvironment(), PATH: process.env.PATH };
    return {
      destination,
      saving: savePinned({ url: server.url, sha256: expected }, destination, env),
    };
  };

  it('saves the release once it matches', async () => {
    const { destination, saving } = await savedTo(sha256);

    await saving;

    expect(readFileSync(destination, 'utf8')).toBe(release);
  });

  it('saves nothing when the release does not match, and says why', async () => {
    const { destination, saving } = await savedTo('0'.repeat(64));

    await expect(saving).rejects.toThrow(`not the pinned ${'0'.repeat(64)}`);
    expect(existsSync(destination)).toBe(false);
  });
});
